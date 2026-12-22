#![forbid(unsafe_code)]

//! Daemon startup sequence — extracted from the standalone `vst-daemon` binary's
//! `main()` so it's callable from `vst-cli`'s merged `vst` binary too
//! (`vst daemon run`). See the
//! `cli-daemon-unification` feature plan for why this merge exists.
//!
//! Startup sequence (mirrors the original `daemon/src/main.ts` port):
//! 1. Acquire `~/.vibe-station/.daemon.lock` (PID-checked).
//! 2. Best-effort: setup vst environment, install harness skill dirs, patch shell configs.
//! 3. `store.migrate_manifests()` — one-time JSON → SQLite migration (idempotent).
//! 4. `recover_not_started_sessions` + `sweep_direct_pty_sessions_on_boot`.
//! 5. Determine port (`VST_PORT` env var or find free port starting from 7421).
//! 6. Read existing `config.json` for `browserEpoch`.
//! 7. Generate fresh `daemonToken` (ring CSPRNG, never persisted).
//! 8. Build `AuthState`, mint `cliToken` + `tauriToken`.
//! 9. Write `config.json` (mode 0o600).
//! 10. Start lifecycle + PR pollers.
//! 11. Register SIGINT/SIGTERM handlers.
//! 12. Bind, then spawn the post-bind background tasks (user skill catalog
//!     init, cloudflared sweep + restore-on-boot, Tailscale port-drift check)
//!     and serve.

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result};
use tokio::signal::unix::{signal, SignalKind};

use vst_agents::skill_resolution;
use vst_git::paths::Paths;
use vst_git::recover::{recover_not_started_sessions, sweep_direct_pty_sessions_on_boot};
use vst_git::DirectPtyRegistry;
use vst_lifecycle::cloudflared;
use vst_lifecycle::lifecycle::LifecyclePollerHandle;
use vst_lifecycle::schedule_poller::SchedulePollerHandle;
use vst_lifecycle::tailscale_serve;
use vst_proc::tmux::Tmux;
use vst_routes::auth::{mint_token, AuthState};
use vst_routes::settings::effective_skill_paths;
use vst_store::StoreHandle;
use vst_types::domain::TokenScope;
use vst_types::events::Broadcaster;

use crate::env_setup::{install_harness_skill_dirs, patch_shell_configs, setup_vst_environment};
use crate::lock::release_lock;
use crate::port::{find_free_port, DEFAULT_PORT};
use crate::server::{build_state, router_from_state, BuildServerOptions};
use crate::stale::wiring::DaemonStaleDemoter;
use crate::stale::StaleSweeperHandle;
use crate::update::{self, restart};

/// Options controlling how the daemon boots.
#[derive(Clone, Copy, Debug, Default)]
pub struct DaemonOptions {}

/// Initialize the global tracing subscriber. Safe to call more than once
/// (uses `try_init`, never panics on a second call) — every entry point that
/// can reach `run_daemon` calls this first, since `vst-cli`'s own `main()`
/// does not otherwise set up a subscriber at all.
pub fn init_tracing() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();
}

/// Resolve whether `no_auth` mode is enabled.
///
/// Compile-time gated behind the `insecure-no-auth` cargo feature (P4).
/// If `VST_NO_AUTH` is set on a binary built without the feature, a warning
/// is logged and the variable is ignored (authentication remains enabled).
///
/// The two variants are selected with `#[cfg]`, NOT `cfg!()`: `cfg!` keeps both
/// branches (and both string literals) in every binary, so the CI/packaging
/// `strings` guard for [`INSECURE_NO_AUTH_MARKER`] could never tell a
/// feature-on binary from a release one.
#[cfg(feature = "insecure-no-auth")]
pub fn resolve_no_auth() -> bool {
    let requested = matches!(
        std::env::var("VST_NO_AUTH").as_deref(),
        Ok("1") | Ok("true")
    );
    if requested {
        tracing::warn!("{INSECURE_NO_AUTH_MARKER}");
    }
    requested
}

#[cfg(not(feature = "insecure-no-auth"))]
pub fn resolve_no_auth() -> bool {
    if matches!(
        std::env::var("VST_NO_AUTH").as_deref(),
        Ok("1") | Ok("true")
    ) {
        tracing::warn!(
            "⚠  VST_NO_AUTH is set, but this binary was built without the \
             `insecure-no-auth` feature. Authentication remains ENABLED."
        );
    }
    false
}

/// Marker text present in a binary ONLY when `insecure-no-auth` is compiled in.
/// `scripts/prep-sidecar.sh` and `.github/workflows/release.yml` grep release
/// binaries for this exact string and fail if found — do not reword it without
/// updating both.
#[cfg(feature = "insecure-no-auth")]
pub const INSECURE_NO_AUTH_MARKER: &str =
    "INSECURE: VST_NO_AUTH=1 is active — authentication is DISABLED (insecure-no-auth feature)";

/// Env var that opts the daemon into listening on all interfaces.
pub const ALLOW_NETWORK_ENV: &str = "VST_ALLOW_NETWORK";

/// Pick the listen address. Loopback by default — tunnels and `tailscale serve`
/// dial 127.0.0.1, so only direct LAN/Tailscale-IP access (the "local QR" flow)
/// needs more. That is opt-in via `VST_ALLOW_NETWORK=1` or `"allowNetworkAccess":
/// true` in `config.json`. `VST_NO_AUTH_BIND_ALL` (Docker sandbox) is honored
/// only in no-auth builds, as before.
pub fn resolve_bind_host(no_auth: bool, config: &serde_json::Value) -> &'static str {
    let env_on = |name: &str| matches!(std::env::var(name).as_deref(), Ok("1") | Ok("true"));
    let allow = env_on(ALLOW_NETWORK_ENV)
        || config
            .get("allowNetworkAccess")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        || (no_auth && env_on("VST_NO_AUTH_BIND_ALL"));
    if allow {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    }
}

// ─── config.json I/O ─────────────────────────────────────────────────────────

/// Read `config.json` as a raw JSON object. Returns an empty object on any
/// error (missing file, parse failure) so callers can always `.get("key")`.
async fn read_raw_config(config_path: &PathBuf) -> serde_json::Value {
    match tokio::fs::read_to_string(config_path).await {
        Ok(s) => serde_json::from_str(&s).unwrap_or_else(|_| serde_json::json!({})),
        Err(_) => serde_json::json!({}),
    }
}

/// Write `config.json` (mode 0o600) — preserves existing user-facing fields.
///
/// `daemonToken` is **never** written to disk — only the pre-minted
/// `cliToken`/`tauriToken` and the `browserEpoch` are persisted.
async fn write_config(
    config_path: &PathBuf,
    port: u16,
    cli_token: &str,
    browser_epoch: i64,
    tauri_token: &str,
    existing: &serde_json::Value,
) -> Result<()> {
    use std::io::Write;

    if let Some(parent) = config_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .context("create ~/.vibe-station")?;
    }

    // Merge over existing to preserve user settings (defaultProjectsDir, etc.).
    let mut cfg = existing.clone();
    if let Some(obj) = cfg.as_object_mut() {
        obj.insert("port".into(), serde_json::json!(port));
        obj.insert("pid".into(), serde_json::json!(std::process::id()));
        obj.insert("startedAt".into(), serde_json::json!(chrono_now_iso()));
        obj.insert("cliToken".into(), serde_json::json!(cli_token));
        obj.insert("tauriToken".into(), serde_json::json!(tauri_token));
        obj.insert("browserEpoch".into(), serde_json::json!(browser_epoch));
    } else {
        // existing was not a JSON object — shouldn't happen (read_raw_config always
        // returns an object), but rebuild defensively.
        cfg = serde_json::json!({
            "port": port,
            "pid": std::process::id(),
            "startedAt": chrono_now_iso(),
            "cliToken": cli_token,
            "tauriToken": tauri_token,
            "browserEpoch": browser_epoch,
        });
    }
    // Never write daemonToken.

    let out = serde_json::to_string_pretty(&cfg).context("serialize config")?;

    // Write atomically via temp file + rename.
    let tmp_path = config_path.with_extension("json.tmp");
    tokio::task::spawn_blocking({
        let out = out.clone();
        let tmp = tmp_path.clone();
        let dest = config_path.clone();
        move || -> Result<()> {
            {
                let mut f = std::fs::File::create(&tmp).context("create config tmp")?;
                f.write_all(out.as_bytes()).context("write config tmp")?;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
                    .context("chmod config tmp")?;
            }
            std::fs::rename(&tmp, &dest).context("rename config")?;
            // Ensure correct perms even if file pre-existed.
            std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600))
                .context("chmod config")?;
            Ok(())
        }
    })
    .await
    .context("spawn_blocking write_config")??;

    Ok(())
}

fn chrono_now_iso() -> String {
    // Use SystemTime without chrono dep.
    use std::time::SystemTime;
    let dur = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    // RFC 3339 / ISO 8601 basic formatting (UTC).
    let (y, mo, d, h, mi, s) = epoch_to_ymd_hms(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

fn epoch_to_ymd_hms(secs: u64) -> (u32, u32, u32, u32, u32, u32) {
    let s = secs % 60;
    let mins = secs / 60;
    let mi = mins % 60;
    let hours = mins / 60;
    let h = hours % 24;
    let days = hours / 24 + 719_468; // shift to civil epoch
    let era = days / 146_097;
    let doe = days % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    (y as u32, mo as u32, d as u32, h as u32, mi as u32, s as u32)
}

// ─── Token generation ────────────────────────────────────────────────────────

/// Generate a fresh 32-byte random hex string using the `ring` CSPRNG.
fn gen_daemon_token() -> Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 32];
    rng.fill(&mut bytes)
        .map_err(|_| anyhow::anyhow!("ring: failed to generate random bytes"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

// ─── Post-bind background tasks ───────────────────────────────────────────────

/// Handles to best-effort boot work spawned *after* the listener binds
/// (cloudflared sweep/restore, tailscale drift check, skill catalog init). Shutdown takes the
/// list and aborts it before killing cloudflared, so an in-flight restore
/// can't spawn a tunnel after cleanup ran; once taken, `spawn` is a no-op, so
/// a signal that lands between "shutdown task registered" and "bind" can't be
/// followed by a late task either.
#[derive(Clone)]
struct BackgroundBoot(Arc<std::sync::Mutex<Option<Vec<tokio::task::JoinHandle<()>>>>>);

impl BackgroundBoot {
    fn new() -> Self {
        Self(Arc::new(std::sync::Mutex::new(Some(Vec::new()))))
    }

    fn spawn(&self, fut: impl std::future::Future<Output = ()> + Send + 'static) {
        let mut guard = self.0.lock().unwrap();
        if let Some(handles) = guard.as_mut() {
            handles.push(tokio::spawn(fut));
        }
    }

    /// Abort everything, wait until the tasks have actually dropped (so
    /// locks and spawn guards are released before cleanup proceeds), and
    /// refuse further spawns.
    async fn abort_all(&self) {
        let handles = self.0.lock().unwrap().take();
        for h in handles.into_iter().flatten() {
            h.abort();
            let _ = h.await;
        }
    }
}

/// Cloudflared sweep + restore (one task, one tunnel-lock hold — see
/// `cloudflared::restore_on_boot`).
async fn cloudflared_boot_task(
    guard: cloudflared::BootRestoreGuard,
    port: u16,
    store: StoreHandle,
) {
    cloudflared::restore_on_boot(guard, cloudflared::tunnel_port(port), &store).await;
}

/// Initialize the user skill catalog from persisted settings so it is
/// populated on a fresh install without opening Skills settings first.
/// Re-reads `config.json` here (not the boot snapshot) and only applies it if
/// no `PATCH /settings` has already set the paths, so it can't clobber a newer
/// config.
async fn skill_catalog_boot_task(config_path: PathBuf, vst_home: PathBuf) {
    let config = read_raw_config(&config_path).await;
    let custom: Vec<String> = config
        .get("skillPaths")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    // Same effective-path computation `PATCH /settings` uses.
    skill_resolution::init_skill_paths_if_unset(&effective_skill_paths(&custom, &vst_home)).await;
}

/// Log a warning if a tailscale serve rule exists but targets a different
/// port. Does NOT auto-fix — the UI surfaces the same condition as `port_mismatch`.
async fn tailscale_drift_check_task(port: u16) {
    match tailscale_serve::get_status(port).await {
        Ok(vst_lifecycle::tailscale_serve::TailscaleStatus::PortMismatch { expected, actual }) => {
            tracing::warn!(
                "[vst] Tailscale serve rule points at port {expected}, \
                 but this daemon is on {actual}. \
                 Enable will repair it, or set VST_PORT={expected} to match."
            );
        }
        Ok(_) => {}
        Err(e) => {
            tracing::warn!("[vst] Tailscale serve status unavailable at boot (non-fatal): {e}");
        }
    }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/// Run the daemon to completion (i.e. until a shutdown signal is received).
/// Callable from both the standalone `vst-daemon` binary and the merged `vst`
/// binary's `daemon run` subcommand.
pub async fn run_daemon(_opts: DaemonOptions) -> Result<()> {
    tracing::info!(
        "[vst] starting daemon (version={})",
        crate::version::current()
    );

    // macOS rejects soft limits above OPEN_MAX (10240) when the hard limit is infinite.
    const NOFILE_TARGET: u64 = 10_240;
    match vst_proc::raise_nofile_limit(NOFILE_TARGET) {
        Ok((old, new)) if old == new => tracing::info!("[vst] fd limit {old} (unchanged)"),
        Ok((old, new)) => tracing::info!("[vst] fd limit {old} -> {new}"),
        Err(e) => tracing::warn!("[vst] could not raise fd limit (continuing): {e}"),
    }

    // ── Paths ────────────────────────────────────────────────────────────────
    let paths = Paths::default_home();
    let vst_home = paths.vst_home().clone();
    let config_path = vst_home.join("config.json");

    // Captured before anything can replace the binary: on Linux a replaced
    // exe reads `(deleted)` from `current_exe()` afterwards.
    let boot_exe = std::env::current_exe().unwrap_or_default();
    // Argv the restart `exec`s the successor with (see the end of this fn).
    let boot_args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    let boot_id = gen_daemon_token().context("generate boot id")?;

    // ── Lock ─────────────────────────────────────────────────────────────────
    // Single-daemon invariant: acquireLock() → this also covers vibe-station.db
    // since it lives in the same directory. No additional DB locking needed.
    // The returned File MUST stay alive for the daemon's entire lifetime —
    // dropping it releases the flock immediately (see lock.rs).
    // Read AND remove the handoff env before anything is spawned, so it never
    // leaks to tmux/agents or the watcher env.
    // `restart` also carries the handoff (auth, port) when this boot is a restart.
    let (restart, lock_file) = restart::take_boot_restart(&vst_home).await?;

    // Start plugins' version probes now (non-blocking) so the first `ask_support`
    // never waits on one.
    vst_agents::registry::warm_up_plugins();

    // ── Best-effort environment setup ─────────────────────────────────────────
    // Write ~/.vibe-station/bin/vst shim, SKILL.md, shell configs.
    // Non-fatal: failures are logged, never abort startup.
    if let Err(e) = async {
        setup_vst_environment(&vst_home).await;
        install_harness_skill_dirs(&vst_home).await;
        patch_shell_configs(&vst_home).await;
        Ok::<_, anyhow::Error>(())
    }
    .await
    {
        tracing::error!("[vst] setupVstEnvironment failed (non-fatal): {e}");
    }

    // ── Warm the effective PATH cache ────────────────────────────────────────
    // Runs the one-time interactive-shell capture off the hot path so no spawn
    // pays the ~5s worst case. Non-fatal: `effective_path()` always falls back
    // to the daemon PATH. `spawn_blocking` so the blocking capture never stalls
    // the async runtime. The same closure then adopts it as the daemon's own
    // PATH (GUI launches inherit launchd's bare PATH, which hid Homebrew's
    // tmux/gh) — nothing else is scheduled yet at this point of boot.
    let warm_handle = tokio::task::spawn_blocking(crate::env_setup::adopt_effective_path);
    let _ = warm_handle.await;
    tracing::debug!("[vst] effective PATH cached");

    // ── Manifest migration ───────────────────────────────────────────────────
    // One-time JSON → SQLite migration (idempotent after first successful boot).
    let db_path = update::paths::db(&vst_home);
    let store = StoreHandle::open(&db_path).context("open vibe-station.db")?;
    let projects_dir = vst_home.join("projects");
    let migration = store.migrate_manifests(&projects_dir).await;
    if let Err(e) = &migration {
        tracing::warn!("[vst] manifest migration failed (non-fatal): {e}");
    }
    // Sweep artifact rows of deleted worktrees/projects; skipped (with a warn)
    // unless the migration above succeeded on THIS boot.
    crate::artifact_boot::purge_orphan_artifacts_after_migration(&store, &migration).await;
    // Draft text has no FK either (a project save re-inserts sessions), so rows
    // of deleted sessions/worktrees are swept under the same gate.
    crate::draft_text::boot::sweep_after_migration(&store, &migration).await;

    // Snapshot each existing session's mode icon so deleting a mode can't
    // change it (idempotent; new sessions are stamped at creation).
    for failure in vst_routes::modes::backfill_session_mode_icons(&store).await {
        tracing::warn!("[vst] mode-icon backfill failed (non-fatal): {failure}");
    }

    // Move pins stranded on hidden superseded (reset) rows to the live head.
    for failure in vst_routes::sessions::repair_superseded_pins(&store).await {
        tracing::warn!("[vst] superseded-pin repair failed (non-fatal): {failure}");
    }

    // ── Boot recovery ─────────────────────────────────────────────────────────
    let tmux = Tmux::new();
    let direct_pty = DirectPtyRegistry::new();
    // Dev-sandbox-only switch (VST_DEV_KEEP_WORKING); read once here, warns when active.
    vst_git::dev_switch::init();
    recover_not_started_sessions(&store, &tmux, &direct_pty, &paths).await;
    sweep_direct_pty_sessions_on_boot(&store, &paths).await;

    // ── Port ─────────────────────────────────────────────────────────────────
    let port = match restart.port {
        Some(p) => p,
        None => find_free_port(DEFAULT_PORT).context("find free port")?,
    };

    // ── Auth state ────────────────────────────────────────────────────────────
    let existing_config = read_raw_config(&config_path).await;
    let browser_epoch = existing_config
        .get("browserEpoch")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    let auth_state = if let Some(auth) = restart.auth.clone() {
        AuthState::from_handoff(auth)
            .keep_saved_sessions(&vst_home)
            .await
    } else {
        // Fresh daemonToken in memory on startup — NEVER persisted.
        let daemon_token = gen_daemon_token().context("generate daemon token")?;
        AuthState::new(daemon_token, browser_epoch).load_saved_sessions(&vst_home)
    };

    // `daemon_token` is the HMAC signing key for every token: never log or print
    // it. A plain browser signs in through the continue flow instead
    // (`POST /api/auth/continue/mint` with the `cliToken`, then `/continue?code=`).

    // Pre-mint CLI + Tauri tokens and write to config.json.
    let cli_token = mint_token(TokenScope::Cli, &auth_state, None);
    let tauri_token = mint_token(TokenScope::Tauri, &auth_state, None);

    write_config(
        &config_path,
        port,
        &cli_token,
        browser_epoch,
        &tauri_token,
        &existing_config,
    )
    .await
    .context("write config.json")?;

    let no_auth = resolve_no_auth();
    if no_auth {
        tracing::warn!(
            "⚠  VST_NO_AUTH set — authentication is DISABLED. \
             Do not expose this daemon to untrusted networks."
        );
    } else {
        tracing::info!("CLI token written to {}", config_path.display());
    }

    // ── Build Axum router ─────────────────────────────────────────────────────
    let broadcaster = Broadcaster::new(256);
    let update_service =
        crate::update::UpdateService::new(crate::update::UpdateConfig::with_defaults(
            vst_home.clone(),
            crate::version::current().to_string(),
            boot_exe.clone(),
            boot_id.clone(),
            Some(broadcaster.clone()),
        ));
    let json_registry = Arc::new(vst_agents::json_agent_registry::JsonAgentRegistry::<
        vst_agents::json_agent_session::JsonAgentSession,
    >::new());
    // Session activity (`lastActivityAt`/`lastLine`): one throttled writer,
    // fed by Rich Chat sessions (via the registry) and the terminal poller.
    let activity = vst_activity::ActivityTracker::new(store.clone(), broadcaster.clone());
    json_registry.set_activity_sink(activity.clone());

    // `persistEpoch` callback: re-writes config.json when the browser epoch
    // bumps (e.g. POST /auth/logout/all). It RE-READS the file at call time
    // (not the boot snapshot) so an epoch bump can never revert a concurrent
    // `allowNetworkAccess` toggle or a `PATCH /settings` write (Risks #2/#4).
    let persist_epoch_config_path = config_path.clone();
    let persist_epoch_cli_token = cli_token.clone();
    let persist_epoch_tauri_token = tauri_token.clone();
    let persist_epoch_fn: vst_routes::auth::PersistEpochFn = Arc::new(move |new_epoch| {
        let config_path = persist_epoch_config_path.clone();
        let cli_token = persist_epoch_cli_token.clone();
        let tauri_token = persist_epoch_tauri_token.clone();
        Box::pin(async move {
            let existing = read_raw_config(&config_path).await;
            write_config(
                &config_path,
                port,
                &cli_token,
                new_epoch,
                &tauri_token,
                &existing,
            )
            .await
            .map_err(|e| e.to_string())
        })
    });

    let dist_path: Option<PathBuf> = std::env::var("VST_DIST_PATH")
        .ok()
        .map(PathBuf::from)
        .or_else(|| {
            // Resolve relative to the current executable (prod layout: dist/ sibling to vst-daemon).
            std::env::current_exe().ok().and_then(|exe| {
                let candidate = exe.parent()?.join("dist");
                if candidate.is_dir() {
                    Some(candidate)
                } else {
                    None
                }
            })
        });

    // Triggered by POST /api/daemon/stop (server.rs, via AppState) as an
    // alternative to a SIGINT/SIGTERM signal — routes through the SAME
    // select! below (see "Graceful shutdown") so a stop-via-API gets
    // identical cleanup (poller abort, cloudflared kill, lock release), not
    // just "the HTTP server stops serving". Created before build_app so it
    // can be threaded into AppState via BuildServerOptions.
    let stop_requested = Arc::new(tokio::sync::Notify::new());
    let stop_requested_for_signal_task = stop_requested.clone();

    let bind_host = resolve_bind_host(no_auth, &existing_config);
    let initial = bind_host == "0.0.0.0";
    // Live network control: swaps the listener (over `swap_tx`) and persists
    // `allowNetworkAccess`. `swap_rx` is consumed by the supervisor below.
    let (swap_tx, swap_rx) = tokio::sync::mpsc::channel(4);
    let network = crate::network::NetworkControl::new(initial, swap_tx, config_path.clone());
    // The accounts registry is built before the limits scheduler (its probes
    // are per account) and installed on the state BEFORE any request is served.
    let accounts = crate::accounts_wiring::build_accounts_handle(&store, &broadcaster);
    let limits = crate::limits_wiring::build_limits_handle(&store, &broadcaster, &accounts).await;
    let mut state = build_state(BuildServerOptions {
        network,
        port,
        auth_state: Some(auth_state.clone()),
        no_auth,
        stop_requested,
        dist_path,
        persist_epoch: Some(persist_epoch_fn),
        store: store.clone(),
        broadcaster: broadcaster.clone(),
        json_registry: json_registry.clone(),
        tmux: tmux.clone(),
        started_at: Instant::now(),
        version: crate::version::current().to_string(),
        paths: paths.clone(),
        limits: limits.clone(),
        update: update_service.clone(),
    });
    state.install_accounts(accounts.clone());
    // After `install_accounts` (the MCP route copies must carry the registry)
    // and before `router_from_state` (which mounts its internal routes).
    let mcp = crate::mcp::McpHandle::new(crate::mcp::McpDeps::from_state(&state, boot_exe.clone()));
    state.mcp = Some(mcp.clone());
    // Probes the host in the background; the cached identity serves meanwhile.
    state.machine.spawn_detection();
    // Draft text follows session and Vibe deletion (no FK): subscribe before
    // either can happen. `Lagged` is fine — the next boot's gated sweep catches it.
    let draft_text_subscriber = state.draft_text.spawn_deletion_subscriber();
    let dashboard_layout_subscriber = state.dashboard_layout.spawn_prune_subscriber();
    let rollup_subscriber = vst_routes::rollups::RollupRefresher::new(
        store.clone(),
        broadcaster.clone(),
        state.vibe_routes.service.clone(),
        state.space_routes.service.clone(),
    )
    .spawn_subscriber();
    // Drop half-made sign-ins a crash left behind (Risk 14), then start the
    // identity/derivation task (Decision 12) before serving.
    match accounts.sweep_pending_on_boot() {
        Ok(removed) if !removed.is_empty() => {
            tracing::info!(
                "[vst] swept {} pending account sign-in(s) at boot",
                removed.len()
            );
        }
        Ok(_) => {}
        Err(e) => tracing::warn!("[vst] could not sweep pending account sign-ins: {e}"),
    }
    for failure in crate::cli_backfill::backfill_session_clis(&store, &accounts).await {
        tracing::warn!("[vst] session cli backfill failed (non-fatal): {failure}");
    }
    let accounts_task = crate::accounts_wiring::spawn_derivation_task(
        accounts.clone(),
        broadcaster.clone(),
        state.session_routes.clone(),
    );

    // Settle `working(background|subagent-notice)` rows a previous daemon left
    // behind (their in-memory settle state died with it). Before the server
    // accepts connections.
    let swept = vst_agents::json_agent_session::boot_sweep::sweep_stale_background_working(
        &store,
        &broadcaster,
    )
    .await;
    if swept > 0 {
        tracing::info!("[vst] settled {swept} stale background-working session(s) at boot");
    }
    // Artifacts: `build_state` built the owner; install it as the Rich Chat
    // capture sink BEFORE serving (sessions attach it at creation) and start
    // its intake drain + 250 ms event flusher. The orphan purge already ran
    // above, gated on this boot's manifest migration (`artifact_boot`).
    let artifacts = state.artifacts.clone();
    json_registry.set_artifact_sink(Arc::new(artifacts.clone()));
    let artifacts_task = artifacts.start();
    // File checkpoints around Rich Chat turns, installed BEFORE serving. A turn a
    // previous daemon never finished has no after-snapshot.
    if let Err(e) = store.mark_open_as_interrupted().await {
        tracing::warn!("[vst] could not close unfinished checkpoints: {e}");
    }
    json_registry.set_turn_checkpoints(Arc::new(state.checkpoints.clone()));
    // Finish a Revert or Undo a previous daemon did not, before serving.
    state
        .session_routes
        .settle_reverts(&state.checkpoints)
        .await;
    let checkpoints = state.checkpoints.clone();
    tokio::spawn(async move { checkpoints.gc_if_due().await });
    // Projects with neither an icon nor a chosen glyph get the app icon their repo holds.
    let project_routes = state.project_routes.clone();
    tokio::spawn(async move { project_routes.backfill_project_icons().await });
    // Comments: the watch-driven re-anchor loop (push-only; pushes only real
    // changes) and the Terminal outcome events.
    let review_for_boot = state.review.clone();
    let review_task = Arc::new(state.review.clone()).start();

    // Delete exited plain terminals: sweep stale ones now, then follow events.
    let terminal_reaper_handle =
        vst_routes::terminal_reaper::spawn_exited_terminal_reaper(state.session_routes.clone());
    // End agent children idle for 2 h (`VST_AGENT_IDLE_REAP_SECS=0` disables).
    let idle_reaper_handle = vst_agents::json_agent_session::idle_reaper::reap_after_from_env()
        .map(|after| {
            vst_agents::json_agent_session::idle_reaper::spawn_idle_reaper(
                json_registry.clone(),
                after,
            )
        });
    // The single Terminal delivery owner (built in `build_state`, shared with the
    // routes): the schedule poller hands tmux rows to it, boot reports to it.
    let terminal_delivery = state.session_routes.terminal_delivery.clone();
    // The PR poller and diffstat poller live on `AppState` (built in `build_state`,
    // together with the focus-hint list) — grab their handles before the state
    // is consumed by the router.
    let pr_poller = state.pr_poller.clone();
    let diffstat_poller = state.diffstat_poller.clone();
    let devices = state.devices.clone();
    let ws_hub = state.ws_hub.clone();
    let router = router_from_state(state);

    // ── Pollers ───────────────────────────────────────────────────────────────
    let lifecycle_poller = Arc::new(
        LifecyclePollerHandle::new(store.clone(), broadcaster.clone())
            .with_activity(activity.clone()),
    );
    let lifecycle_handle = lifecycle_poller.clone().start();

    // ONE task: broadcaster subscriber + coalescer driver + 45 s tick, so a
    // single abort stops all three.
    let pr_handle = pr_poller.start();
    let diffstat_handle = diffstat_poller.start();
    // Helpers a previous run left go first; emulators stay and are listed again.
    devices.boot_cleanup().await;
    let devices_handle = devices.start_poller(move || ws_hub.connection_count());

    let fire_target = terminal_delivery.clone();
    let schedule_poller = Arc::new(
        SchedulePollerHandle::new(
            store.clone(),
            broadcaster.clone(),
            json_registry.clone(),
            port,
        )
        .with_terminal_fire(Arc::new(move |row| {
            let delivery = fire_target.clone();
            Box::pin(async move { delivery.fire(row).await })
        })),
    );
    // Before the listener serves: re-arm waiting Terminal rows and fail rows a
    // previous daemon left mid-delivery, then tell the delivery owner so its
    // outcome observer hears about each one.
    let recovery = schedule_poller.recover_orphans().await;
    terminal_delivery.report_recovery(recovery).await;
    // Comments, after recovery and before the poller fires.
    crate::comment_boot::settle_comments_at_boot(
        &store,
        &json_registry,
        &review_for_boot,
        &migration,
    )
    .await;
    let schedule_handle = schedule_poller.clone().start();
    let limits_handle = limits.start();

    // Stale "Needs you" sweeper: once now, then every 10 min. It only asks each
    // lifecycle owner to demote; it never writes lifecycle itself. Every write
    // is a store compare-and-set on (state, lastTransitionAt), so a row that
    // moved on in between (including one boot recovery touched) is left alone.
    let stale_sweeper = Arc::new(StaleSweeperHandle::new(
        store.clone(),
        Arc::new(DaemonStaleDemoter::new(
            store.clone(),
            broadcaster.clone(),
            json_registry.clone(),
            lifecycle_poller.clone(),
        )),
    ));
    let stale_handle = stale_sweeper.start();

    // ── Graceful shutdown ─────────────────────────────────────────────────────
    // A `watch` (not a one-shot `Notify`) so every waiter — the supervisor's
    // `axum::serve` graceful-shutdown futures and the `NetworkControl::set`
    // swaps — can observe the flag independently; `notify_one` would wake only
    // one waiter (and `tokio-util` is not a dependency).
    let store_for_shutdown = store.clone();
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let shutdown_tx_for_signal = shutdown_tx.clone();
    let background_boot = BackgroundBoot::new();
    let background_boot_for_shutdown = background_boot.clone();

    let restart_after_shutdown = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let restart_after_shutdown_for_signal = restart_after_shutdown.clone();
    let restart_notify = update_service.restart_signal();
    let restart_nonce_out = Arc::new(tokio::sync::Mutex::new(None::<String>));
    let restart_nonce_out_for_signal = restart_nonce_out.clone();
    let restart_ctx = restart::RestartCtx {
        store: store.clone(),
        auth: auth_state.clone(),
        update: update_service.clone(),
        vst_home: vst_home.clone(),
        boot_exe: boot_exe.clone(),
        boot_id: boot_id.clone(),
        port,
    };

    let mcp_for_shutdown = mcp.clone();

    // Register SIGINT + SIGTERM + the API-triggered stop signal + restart signal.
    // `lock_file` moves into this task — it MUST stay alive until cleanup releases it
    // here, not before.
    tokio::spawn(async move {
        let mut sigint = signal(SignalKind::interrupt()).expect("SIGINT handler");
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        let is_restart = tokio::select! {
            _ = sigint.recv() => {
                tracing::info!("\nReceived SIGINT; shutting down…");
                false
            }
            _ = sigterm.recv() => {
                tracing::info!("\nReceived SIGTERM; shutting down…");
                false
            }
            _ = stop_requested_for_signal_task.notified() => {
                tracing::info!("[vst] Stop requested via API; shutting down…");
                false
            }
            _ = restart_notify.notified() => {
                tracing::info!("[vst] Restart requested via API; draining and restarting…");
                tokio::time::sleep(update::timing::RESTART_FLUSH_DELAY).await;
                true
            }
        };
        // Recordings are saved to Artifacts, so finish them first.
        devices.stop_recordings().await;
        // Write what the artifact intake still holds (bounded), then stop it.
        artifacts.shutdown(std::time::Duration::from_secs(1)).await;
        artifacts_task.abort();
        review_task.abort();
        // Abort pollers and any still-running post-bind boot work.
        lifecycle_handle.abort();
        pr_handle.abort();
        diffstat_handle.abort();
        devices_handle.abort();
        // Streams and helper processes end; emulators and simulators stay.
        devices.shutdown().await;
        schedule_handle.abort();
        draft_text_subscriber.abort();
        dashboard_layout_subscriber.abort();
        rollup_subscriber.abort();
        stale_handle.abort();
        // Jobs mid-wait leave their rows `waiting`; the next boot re-arms them.
        terminal_delivery.shutdown();
        limits_handle.abort();
        terminal_reaper_handle.abort();
        if let Some(handle) = &idle_reaper_handle {
            handle.abort();
        }
        accounts_task.abort();
        background_boot_for_shutdown.abort_all().await;

        if is_restart {
            *restart_nonce_out_for_signal.lock().await =
                restart::prepare_restart(&restart_ctx).await;
        }

        // Kill cloudflared but preserve `enabled` flag so restore_on_boot
        // can re-launch it on next restart (Decision 3 / tunnel-persistence).
        let _ = cloudflared::shutdown_kill(&store_for_shutdown).await;
        // Stop the MCP server's children; its `enabled` flag stays.
        mcp_for_shutdown.service.shutdown().await;
        release_lock(lock_file).await;

        if is_restart {
            restart_after_shutdown_for_signal.store(true, std::sync::atomic::Ordering::SeqCst);
        }

        // Broadcast shutdown to every waiter (the supervisor's serve tasks).
        let _ = shutdown_tx_for_signal.send(true);
    });

    // ── Bind and serve ────────────────────────────────────────────────────────
    if initial && !no_auth {
        tracing::warn!(
            "⚠  Network access is ON — the daemon listens on all interfaces. \
             Anyone on this network who obtains a token can reach it."
        );
    }

    // Bind here (not inside the supervisor) so a port conflict is a startup error
    // with a non-zero exit, and "listening" is only printed once we really are.
    let bind_addr = format!("{bind_host}:{port}");
    let listener = restart::bind_with_restart_retry(&bind_addr, restart.is_restart).await?;

    tracing::info!("vst daemon listening on http://{bind_host}:{port}");
    println!("vst daemon listening on http://{bind_host}:{port}");

    // ── Post-bind background boot work ────────────────────────────────────────
    // None of these gate serving: the orphan sweep forks `pgrep` (tens of ms on
    // a busy box), the tailscale check forks `tailscale`, the skill scan walks
    // the skill dirs. Errors are logged, never fatal.
    // The tunnel lock is taken HERE, before the supervisor starts serving, so
    // an API tunnel-enable can't slip in ahead of the restore and be swept.
    let tunnel_guard = cloudflared::lock_for_boot_restore().await;
    background_boot.spawn(cloudflared_boot_task(tunnel_guard, port, store.clone()));
    background_boot.spawn(tailscale_drift_check_task(port));
    background_boot.spawn(async move { mcp.service.start_on_boot().await });
    background_boot.spawn(update_service.clone().run_background());
    background_boot.spawn(skill_catalog_boot_task(
        config_path.clone(),
        vst_home.clone(),
    ));

    // The listener supervisor owns the accept loop; it swaps `127.0.0.1` ↔
    // `0.0.0.0` on a `NetworkControl::set` and drains on shutdown. Await it to
    // the end, same as the old `axum::serve(...).with_graceful_shutdown(...)`
    // block it replaces — it only returns after the shutdown task above ran.
    let supervisor =
        crate::network::spawn_supervisor_with_listener(router, listener, shutdown_rx, swap_rx);
    if restart.is_restart {
        background_boot.spawn(restart::finish_handoff(vst_home.clone(), port));
    }
    let _ = supervisor.await;

    // Lock release + all other cleanup already happened inside the
    // SIGINT/SIGTERM/stop-requested task above, before it broadcast shutdown —
    // the supervisor only returns after that already ran.
    if restart_after_shutdown.load(std::sync::atomic::Ordering::SeqCst) {
        let nonce = restart_nonce_out.lock().await.clone().unwrap_or_default();
        restart::exec_successor(&boot_exe, &boot_args, &nonce, port);
    }

    Ok(())
}

#[cfg(test)]
mod bind_tests {
    use super::resolve_bind_host;

    #[test]
    fn loopback_by_default_and_opt_in_via_config() {
        // Env-var branches are not exercised here (process-global state).
        assert_eq!(
            resolve_bind_host(false, &serde_json::json!({})),
            "127.0.0.1"
        );
        assert_eq!(
            resolve_bind_host(false, &serde_json::json!({ "allowNetworkAccess": true })),
            "0.0.0.0"
        );
        assert_eq!(
            resolve_bind_host(false, &serde_json::json!({ "allowNetworkAccess": "yes" })),
            "127.0.0.1"
        );
    }
}
