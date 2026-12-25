//! oh-my-pi (`omp`) plugin.
//!
//! Terminal channel: `omp` TUI, system prompt via `--append-system-prompt <file>`
//! (inline delivery, 12s fallback ready signal). Rich Chat (json) channel: omp
//! speaks ACP natively (`omp acp`), so no adapter binary is needed.
//!
//! Both channels pin omp's session store to a per-vst-session directory
//! (`--session-dir <cwd>/.vibe-station/omp-sessions/<sessionId>`). omp mints its
//! own session ids (no "create with this id" flag, unlike pi), so a private store
//! is how the daemon finds *this* session's id (`capture_chat_id`) and how a
//! json↔terminal toggle resumes the same conversation (`--resume <id>`).
//!
//! Two-identity strategy: `identical` — the ACP `session/new` id is assumed to be
//! omp's own session id (the `<ts>_<id>.jsonl` suffix), so this plugin implements
//! neither `capture_native_chat_id` nor `supports_json_to_terminal_resume`.
//!
//! Artifact capture: `extract_file_effects` is NOT overridden — the ACP write shapes of this
//! harness are UNMEASURED (no fixture under `tests/fixtures/acp_writes/`), so the
//! generic default stays until one is recorded.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Once, OnceLock};

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_proc::sq;
use vst_types::{
    rest::modes::AccountSwitchSupport, AccountHandover, AccountIdentity, AccountLinkMeta,
    AskSupport, Channel, ChatIds, HandoverArgs, NormalizedEvent, NormalizedEventKind,
    NormalizedEventProvider, PaneSnapshot, PermissionLevel, ResolvedAccount, SharedEntries,
    TerminalReadiness,
};

use crate::acp_connection::AcpLaunchSpec;
use crate::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use crate::chat_fork::{ForkError, ForkRequest, ForkSupport};
use crate::claude::format_skill_directive;
use crate::cli_version::Version;
use crate::plugin::{
    base_event, AcpLaunch, AgentPlugin, AsyncResult, CaptureArgs, ComposePromptInput,
    ComposePromptResult, LaunchConfig, ListModelsResult, PromptDelivery, ReadySignal, RestoreArgs,
    SkillInvocation, TurnContext, TurnInput,
};

/// oh-my-pi plugin.
pub struct OmpPlugin;

/// Create a fresh `omp` plugin instance.
pub fn create_omp_plugin() -> OmpPlugin {
    OmpPlugin
}

/// First omp whose ACP server routes `write` and in-place `edit` (not just
/// `bash`) through `session/request_permission`. Verified live: 18.20.0 and
/// 19.6.1 auto-deny them with no request; 19.7.0, 19.7.1, 19.8.0 and 19.8.2
/// ask. Terminal Ask has no such floor (the TUI gates every tool).
const JSON_ASK_MIN: Version = Version::new(19, 7, 0);

/// Rich Chat Ask for an omp whose probe answered `probed` (`None` = the probe
/// has not finished yet; `Some(None)` = it ran but found no usable version).
/// Fails closed: a false "Ask" is worse than "not supported". "Not finished" is
/// `Pending`, not "can't ask": launches that must Ask are refused until it ends.
fn json_ask_support(probed: Option<Option<Version>>) -> AskSupport {
    match probed {
        Some(Some(v)) if v >= JSON_ASK_MIN => AskSupport::Supported,
        Some(Some(_)) => AskSupport::Unsupported {
            reason: "Rich Chat Ask needs omp 19.7.0 or newer; older versions deny file edits without asking. Update omp and restart vibe-station, or use Terminal.",
        },
        Some(None) => AskSupport::Unsupported {
            reason: "Couldn't read the omp version, so Rich Chat Ask is off. Check that omp is on PATH, then restart vibe-station, or use Terminal.",
        },
        None => AskSupport::Pending {
            reason: "Still checking the omp version. Try again in a few seconds, or use Terminal.",
        },
    }
}

/// The installed omp's version, probed at most once per process: the answer
/// stays fixed for the process's lifetime (live sessions read it through the
/// same plugin), and installing or updating omp takes effect on the next start. Looks for `omp` on the same
/// PATH launches use, not the daemon's raw one.
static VERSION: OnceLock<Option<Version>> = OnceLock::new();

fn probe_version() -> Option<Version> {
    let bin = crate::registry::resolve_binary("omp", &crate::context::effective_path())?;
    crate::cli_version::detect_blocking(&bin)
}

/// Start the version probe on its own thread (once) and return immediately.
/// `omp --version` is bounded to 3 s but is still a subprocess, so nothing on
/// an async worker may wait for it: [`OmpPlugin::ask_support`] only reads
/// [`VERSION`] and treats "not finished" as a retry-able
/// [`AskSupport::Pending`], which is never stored anywhere. Only the probe's final answer is kept.
fn start_version_probe() {
    static STARTED: Once = Once::new();
    STARTED.call_once(|| {
        let spawned = std::thread::Builder::new()
            .name("omp-version-probe".into())
            .spawn(|| {
                VERSION.get_or_init(|| crate::cli_version::probe_or(probe_version, None));
            });
        if spawned.is_err() {
            // No thread: record "unknown" (fails closed) rather than leaving
            // `ask_support` answering "still checking" forever.
            let _ = VERSION.set(None);
        }
    });
}

/// Per-launch policy overlay for Ask (`--config`). omp honours a per-tool
/// `tools.approval: {<tool>: allow}` from the user's config OR the repo's
/// `.omp/config.yml` in EVERY approval mode, which silently turns Ask off. The
/// overlay (our own file, never the user's config) sets the built-in shell and
/// file tools back to `prompt`. MCP and custom tools have no wildcard key and
/// keep whatever policy the user gave them.
const ASK_POLICY_OVERLAY: &str = "tools:\n  approval:\n    bash: prompt\n    write: prompt\n    edit: prompt\n    eval: prompt\n    ast_edit: prompt\n    task: prompt\n    browser: prompt\n    computer: prompt\n";

/// Where [`ASK_POLICY_OVERLAY`] lives, relative to the vst home (outside any
/// repo, so a checkout can't swap it for a symlink).
const ASK_POLICY_REL: &str = "omp/ask-policy.yml";

/// Materialize [`ASK_POLICY_OVERLAY`] (atomically, see
/// `vst_files::write_atomic_under_vst_home`). Not cached: the write is a no-op
/// when the file is current, and a failure must be retried, not remembered.
fn ask_policy_overlay() -> std::io::Result<PathBuf> {
    crate::vst_files::write_atomic_under_vst_home(ASK_POLICY_REL, ASK_POLICY_OVERLAY)
}

/// Per-session omp session store, `<cwd>/.vibe-station/omp-sessions/<sessionId>`
/// (inside `.vibe-station/`, gitignored by `setup_workspace_hooks`).
pub(crate) fn session_dir(cwd: &Path, session_id: &str) -> PathBuf {
    cwd.join(".vibe-station")
        .join("omp-sessions")
        .join(session_id)
}

/// omp's default session store, `<home>/.omp/agent/sessions` (or
/// `$PI_CODING_AGENT_DIR/sessions`; pattern: `pi.rs`'s `pi_sessions_root`).
///
/// `account_dir: Some(..)` is a session's own account folder (Decision 6) and
/// wins over both: the daemon env would read the wrong account's store.
fn omp_default_sessions_root(account_dir: Option<&Path>) -> PathBuf {
    if let Some(dir) = account_dir {
        return dir.join("sessions");
    }
    match std::env::var_os("PI_CODING_AGENT_DIR")
        .filter(|_| !crate::home::is_overridden())
        .filter(|v| !v.is_empty())
    {
        Some(dir) => PathBuf::from(dir).join("sessions"),
        None => crate::home::home_dir()
            .join(".omp")
            .join("agent")
            .join("sessions"),
    }
}

/// Find the conversation file for `chat_id` inside `dir` — the `*_<chat_id>.jsonl`
/// whose name suffix matches. omp names files `<timestamp>_<sessionId>.jsonl`, so
/// the id is matched by suffix, not by exact name.
fn find_conversation_in(dir: &Path, chat_id: &str) -> Option<PathBuf> {
    let suffix = format!("_{chat_id}.jsonl");
    let entries = std::fs::read_dir(dir).ok()?;
    entries.flatten().map(|e| e.path()).find(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(&suffix))
    })
}

/// The on-disk conversation for `chat_id`, wherever omp put it (Decision 6):
/// the per-vst private store first (omp writes here), then the default store's
/// `vst-links/` (a contended-writer sibling can land there as a REAL file, not
/// just the symlink the resume path creates). None when neither exists.
///
/// `account_dir: Some(..)` is the session's account folder; `None` = System.
pub(crate) fn conversation_file(
    cwd: &Path,
    session_id: &str,
    chat_id: &str,
    account_dir: Option<&Path>,
) -> Option<PathBuf> {
    find_conversation_in(&session_dir(cwd, session_id), chat_id).or_else(|| {
        find_conversation_in(
            &omp_default_sessions_root(account_dir).join("vst-links"),
            chat_id,
        )
    })
}

/// Make session `chat_id` loadable by `omp acp`. `session/new` honours
/// `--session-dir` but `session/load` only scans omp's DEFAULT store (verified on
/// 18.12.6: "ACP session not found"), so without this a reconnect — including the
/// json→tty→json toggle — silently starts a fresh conversation. A file symlink
/// under `<default store>/vst-links/` is enough for the lookup, and omp keeps
/// appending through it, so the private store stays the single copy. Best effort:
/// failure only costs the resume (the session layer falls back to `session/new`).
fn link_into_default_store(
    cwd: &Path,
    session_id: &str,
    chat_id: &str,
    account_dir: Option<&Path>,
) {
    // Only the private store matters here: omp appends through the link, so the
    // default store's `vst-links` entry, if present, is the symlink back to the
    // private file (linking it to itself would be a self-reference).
    let Some(file) = find_conversation_in(&session_dir(cwd, session_id), chat_id) else {
        return;
    };
    let links = omp_default_sessions_root(account_dir).join("vst-links");
    let Some(name) = file.file_name() else {
        return;
    };
    let link = links.join(name);
    if std::fs::create_dir_all(&links).is_err() {
        return;
    }
    prune_dangling_links(&links);
    // Replace a stale link (the project may have moved). A REAL file here is a
    // conversation omp itself wrote (contended-writer sibling): never delete it.
    if let Ok(meta) = link.symlink_metadata() {
        if !meta.file_type().is_symlink() || std::fs::read_link(&link).is_ok_and(|t| t == file) {
            return;
        }
        let _ = std::fs::remove_file(&link);
    }
    let _ = std::os::unix::fs::symlink(&file, &link);
}

/// The per-session system prompt the daemon writes for every session
/// (`<session data dir>/system-prompt.md`) — the file `omp acp` is launched with.
fn shared_system_prompt_path(
    home: &vst_types::HomeId,
    worktree_id: Option<&str>,
    session_id: &str,
) -> PathBuf {
    crate::paths::Paths::default().home_system_prompt_path(home, worktree_id, session_id)
}

/// Drop `vst-links` symlinks whose target is gone (worktree deleted), so the dir in
/// the user's omp store stays bounded. Real files and live links are left alone.
fn prune_dangling_links(links: &Path) {
    let Ok(entries) = std::fs::read_dir(links) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let dangling = path
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_symlink())
            && std::fs::metadata(&path).is_err();
        if dangling {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// Terminal-channel system-prompt file. omp rebuilds its system prompt on every
/// run, so a resume must pass the same file again or the vst instructions are lost.
fn system_prompt_path(cwd: &Path, session_id: &str) -> PathBuf {
    cwd.join(".vibe-station")
        .join("omp-system-prompt")
        .join(session_id)
}

/// The omp conversation in `dir` that has at least one user turn, as
/// its session id. omp writes a header (and a title slot) at startup, so a
/// file's existence alone is not proof a conversation began (cf.
/// `docs/CLI-LAUNCH-PITFALLS.md`). The newest such file wins.
///
/// Newest is judged by the filename's `<timestamp>_` prefix (lexical ISO
/// compare), NOT mtime: on a second writer omp appends `session_exit` to the
/// OLD file, so its mtime is newer than the conversation that replaced it.
/// mtime only breaks ties between identical timestamps (Decision 6).
fn started_conversation(dir: &Path) -> Option<String> {
    let mut best: Option<(String, std::time::SystemTime, String)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".jsonl") else {
            continue;
        };
        // `<timestamp>_<sessionId>`; ids are UUIDs, so split on the first `_`.
        let Some((ts, id)) = stem.split_once('_') else {
            continue;
        };
        if id.is_empty() || !file_has_user_turn(&entry.path()) {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        let newer = best.as_ref().map_or(true, |(t, m, _)| {
            t.as_str() < ts || (t.as_str() == ts && mtime > *m)
        });
        if newer {
            best = Some((ts.to_string(), mtime, id.to_string()));
        }
    }
    best.map(|(_, _, id)| id)
}

/// Whether an omp session `.jsonl` holds a user `message` entry. Parsed
/// tolerantly: the role may sit at `/message/role` or `/role`, and non-JSON
/// lines (the fixed-width title slot may be padded) are skipped.
fn file_has_user_turn(path: &Path) -> bool {
    use std::io::{BufRead, BufReader};
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    // Stream line by line: stops at the first user message, never buffers the
    // whole file, and tolerates non-UTF-8 bytes elsewhere in it.
    BufReader::new(file)
        .split(b'\n')
        .map_while(Result::ok)
        .any(|line| {
            let Ok(v) = serde_json::from_slice::<serde_json::Value>(&line) else {
                return false;
            };
            v.get("type").and_then(|t| t.as_str()) == Some("message")
                && v.pointer("/message/role")
                    .or_else(|| v.get("role"))
                    .and_then(|r| r.as_str())
                    == Some("user")
        })
}

/// Flags shared by the TUI and `omp acp` launches: unattended approvals, the
/// per-session store and (when set) the model. `--approval-mode yolo` (not
/// `--yolo`, which is only a docs alias) auto-approves so vst agents run
/// unattended; `--allow-home` lets omp run when `cwd` is `$HOME` (omp refuses
/// to operate on the home directory otherwise).
fn common_args(
    cwd: &Path,
    session_id: &str,
    model: Option<&str>,
    permission: PermissionLevel,
) -> Vec<String> {
    let approval_mode = match permission {
        PermissionLevel::AutoApprove => "yolo",
        PermissionLevel::Ask => "always-ask",
    };
    let mut args = vec![
        "--approval-mode".to_string(),
        approval_mode.to_string(),
        "--allow-home".to_string(),
        "--session-dir".to_string(),
        session_dir(cwd, session_id).to_string_lossy().into_owned(),
    ];
    if permission == PermissionLevel::Ask {
        // Ask never launches without the overlay: `ask_support` is false when
        // it can't be written, so reaching here with a failed write is a race;
        // still pass the intended path rather than dropping `--config`.
        let overlay = ask_policy_overlay().unwrap_or_else(|_| {
            crate::paths::Paths::default()
                .vst_home()
                .join(ASK_POLICY_REL)
        });
        args.push("--config".to_string());
        args.push(overlay.to_string_lossy().into_owned());
    }
    if let Some(model) = model.filter(|m| !m.is_empty()) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    args
}

impl AgentPlugin for OmpPlugin {
    fn name(&self) -> &str {
        "omp"
    }

    fn version_floor(&self) -> Option<crate::plugin::VersionFloor> {
        Some(crate::plugin::VersionFloor {
            version: JSON_ASK_MIN,
            why: "Rich Chat Ask needs omp to forward write and edit approvals over ACP",
        })
    }

    fn default_channel(&self) -> Channel {
        Channel::Json
    }

    /// Empty = no explicit model: omp is multi-provider, so it uses whatever the
    /// user configured. A hardcoded id could name a provider they don't have.
    fn default_model(&self) -> &str {
        ""
    }

    /// Model-aware like opencode's: omp is multi-provider, so a DeepSeek model
    /// (case-insensitive) gets the DeepSeek mark, anything else omp's own.
    fn default_mode_icon(&self, model: Option<&str>) -> &'static str {
        match model {
            Some(m) if m.to_ascii_lowercase().contains("deepseek") => "deepseek",
            _ => "omp",
        }
    }

    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }

    fn setup_workspace_hooks(&self, workspace_path: &str) -> AsyncResult<()> {
        // At `$HOME` there is no repo to host the gitignore entry, and editing
        // the user's home `.gitignore` would be unexpected (the store still
        // lives under `<cwd>/.vibe-station/`; omp handles cwd=$HOME via
        // `--allow-home`). The comparison is literal — a worktree path is
        // never `$HOME` itself.
        if workspace_path == crate::home::home_dir().to_string_lossy() {
            return Box::pin(async {});
        }
        let gitignore = PathBuf::from(workspace_path).join(".gitignore");
        Box::pin(async move {
            crate::codex::ensure_gitignore_entry(gitignore, ".vibe-station/").await;
        })
    }

    fn get_launch_command(&self, cfg: &LaunchConfig) -> Vec<String> {
        let mut argv = vec!["omp".to_string()];
        argv.extend(common_args(
            &cfg.ctx.cwd,
            &cfg.session.id,
            cfg.model.as_deref(),
            cfg.permission,
        ));
        // Re-launch of a session that already has a conversation continues it.
        if let Some(id) = started_conversation(&session_dir(&cfg.ctx.cwd, &cfg.session.id)) {
            argv.push("--resume".to_string());
            argv.push(id);
        }
        argv
    }

    fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: None,
            fallback_ms: 12_000,
        }
    }

    fn compose_launch_prompt(&self, input: ComposePromptInput) -> ComposePromptResult {
        if input.task_prompt.is_none() && input.system_prompt.is_empty() {
            return ComposePromptResult::default();
        }
        let cfg = &input.launch_cfg;
        let dir = PathBuf::from(&input.system_prompt_file)
            .parent()
            .map(PathBuf::from)
            .unwrap_or_default();
        let mut shell_line = "omp".to_string();
        for arg in common_args(
            &cfg.ctx.cwd,
            &cfg.session.id,
            cfg.model.as_deref(),
            cfg.permission,
        ) {
            shell_line.push(' ');
            shell_line.push_str(&sq(&arg));
        }
        // The system prompt rides omp's own flag (it reads the file when the
        // argument is a path), which keeps a large prompt off tmux's ~16 KB limit.
        if !input.system_prompt.is_empty() {
            let file = system_prompt_path(&cfg.ctx.cwd, &cfg.session.id);
            let written = file
                .parent()
                .is_some_and(|d| std::fs::create_dir_all(d).is_ok())
                && std::fs::write(&file, &input.system_prompt).is_ok();
            if written {
                shell_line.push_str(&format!(
                    " --append-system-prompt {}",
                    sq(&file.to_string_lossy())
                ));
            }
        }
        if let Some(task) = &input.task_prompt {
            let file = dir.join("task_prompt.txt");
            let _ = std::fs::write(&file, task);
            shell_line.push_str(&format!(" \"$(cat {})\"", sq(&file.to_string_lossy())));
        }
        ComposePromptResult {
            use_shell: true,
            shell_line: Some(shell_line),
            ..Default::default()
        }
    }

    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        Box::pin(async {
            let run = tokio::process::Command::new("omp")
                .args(["models", "--json"])
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .output();
            let fail = |msg: String| ListModelsResult {
                models: vec![],
                error: Some(msg),
            };
            match tokio::time::timeout(std::time::Duration::from_secs(20), run).await {
                Err(_) => fail("`omp models --json` timed out after 20s.".to_string()),
                Ok(Err(e)) => fail(format!(
                    "Couldn't run `omp models --json`: {e}. Check that omp is installed and on the daemon's PATH."
                )),
                Ok(Ok(out)) if !out.status.success() => fail(format!(
                    "`omp models --json` failed ({}). Check that omp is installed.",
                    String::from_utf8_lossy(&out.stderr).trim()
                )),
                Ok(Ok(out)) => {
                    let models = parse_omp_models(&String::from_utf8_lossy(&out.stdout));
                    if models.is_empty() {
                        fail("`omp models --json` returned no models. Sign in to a provider in omp (`omp login`).".to_string())
                    } else {
                        ListModelsResult {
                            models,
                            error: None,
                        }
                    }
                }
            }
        })
    }

    /// The id of this session's own conversation, read from its private store.
    /// Only reported once a user turn exists, so a session that never started a
    /// conversation doesn't record an id for a resume that would replay nothing.
    fn capture_chat_id(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        let dir = session_dir(Path::new(args.cwd), &args.session.id);
        Box::pin(async move {
            tokio::task::spawn_blocking(move || started_conversation(&dir))
                .await
                .ok()
                .flatten()
        })
    }

    /// tty→json toggle: recompute the newest conversation in the store. omp
    /// mints its own id (no "create with this id" forge), and the terminal
    /// may have moved to a new id on a second writer, so re-scan rather than
    /// trust the stored id. Same body as `capture_chat_id`.
    fn refresh_chat_id_on_toggle(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        self.capture_chat_id(args)
    }

    /// A Terminal launch resumes the newest file in the session's store, so a
    /// given-up fork (always newer) is renamed out of the way.
    fn discard_chat(&self, cwd: &Path, session_id: &str, chat: &ChatIds) {
        let Some(id) = chat.acp_session_id.as_deref() else {
            return;
        };
        let Some(file) = find_conversation_in(&session_dir(cwd, session_id), id) else {
            return;
        };
        if let Err(e) = std::fs::rename(&file, file.with_extension("jsonl.discarded")) {
            tracing::warn!(session_id, error = %e, "omp: discarded chat not renamed");
        }
    }

    /// Whether this session's store holds any started omp conversation (≥1 user turn on disk).
    ///
    /// Account-independent (V10): the conversation lives in
    /// `<cwd>/.vibe-station/omp-sessions/<id>`, so `account_dir` is not needed
    /// here — the account only changes where omp's own default store lives.
    fn chat_established(&self, args: RestoreArgs<'_>) -> AsyncResult<bool> {
        let dir = session_dir(Path::new(args.cwd), &args.session.id);
        Box::pin(async move {
            tokio::task::spawn_blocking(move || started_conversation(&dir).is_some())
                .await
                .unwrap_or(false)
        })
    }

    fn get_restore_command(&self, args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        let cwd = PathBuf::from(args.cwd);
        let session_id = args.session.id.clone();
        let model = args.model.map(str::to_string);
        let permission = args.permission;
        let shared_prompt = shared_system_prompt_path(
            &args.session.home,
            args.session.worktree_id.as_deref(),
            &session_id,
        );
        Box::pin(async move {
            let dir = session_dir(&cwd, &session_id);
            // No user turn ⇒ nothing to resume; the caller re-launches fresh and
            // re-delivers the initial prompt.
            let id = tokio::task::spawn_blocking(move || started_conversation(&dir))
                .await
                .ok()
                .flatten()?;
            let mut argv = vec!["omp".to_string()];
            argv.extend(common_args(&cwd, &session_id, model.as_deref(), permission));
            argv.push("--resume".to_string());
            argv.push(id);
            // omp rebuilds its system prompt on every run, so the resume must pass it
            // again. The shared per-session file is written for EVERY session (it is
            // what `omp acp` gets); the tty-only copy exists only after a fresh
            // terminal launch, so a Rich Chat -> Terminal toggle would otherwise
            // lose the vst instructions.
            let prompt_file = [shared_prompt, system_prompt_path(&cwd, &session_id)]
                .into_iter()
                .find(|p| p.is_file());
            if let Some(prompt_file) = prompt_file {
                argv.push("--append-system-prompt".to_string());
                argv.push(prompt_file.to_string_lossy().into_owned());
            }
            Some(argv)
        })
    }

    fn supports_json(&self) -> bool {
        true
    }

    fn supports_acp(&self) -> bool {
        true
    }

    fn native_history_importer(
        &self,
    ) -> Option<&'static dyn crate::native_history_importer::NativeHistoryImporter> {
        Some(crate::omp_import::omp_history_importer())
    }

    /// `identical`: the ACP `session/new` id is omp's own resume id (the
    /// `<ts>_<id>.jsonl` suffix), so after a tty→json toggle refreshes
    /// `agent_chat_id` the daemon may drop a stale stored `acp_session_id`
    /// (which would otherwise win on reconnect). Decision 5.
    fn acp_session_id_is_native(&self) -> bool {
        true
    }

    // ---- accounts (facts live in `omp_accounts.rs`, V10) ----

    fn supports_accounts(&self) -> bool {
        true
    }

    fn account_env(&self, acct: &ResolvedAccount) -> BTreeMap<String, String> {
        crate::omp_accounts::account_env(acct)
    }

    fn account_api_key_env(&self) -> Option<&'static str> {
        crate::omp_accounts::account_api_key_env()
    }

    fn account_login_command(&self, acct: &ResolvedAccount) -> Option<Vec<String>> {
        crate::omp_accounts::account_login_command(acct)
    }

    fn account_identity_command(&self, acct: &ResolvedAccount) -> Option<Vec<String>> {
        crate::omp_accounts::account_identity_command(acct)
    }

    fn parse_account_identity(&self, stdout: &str, exit_ok: bool) -> AccountIdentity {
        crate::omp_accounts::parse_account_identity(stdout, exit_ok)
    }

    fn account_shared_entries(&self) -> Option<SharedEntries> {
        crate::omp_accounts::account_shared_entries()
    }

    fn account_link_meta(&self) -> AccountLinkMeta {
        crate::omp_accounts::account_link_meta()
    }

    fn account_folder_looks_valid(&self, names: &[String]) -> bool {
        crate::omp_accounts::account_folder_looks_valid(names)
    }

    fn account_sign_in_hint(&self) -> Option<&'static str> {
        crate::omp_accounts::account_sign_in_hint()
    }

    fn account_session_handover(&self, args: &HandoverArgs<'_>) -> AccountHandover {
        crate::omp_accounts::account_session_handover(args)
    }

    fn account_switch_support(&self) -> AccountSwitchSupport {
        AccountSwitchSupport::Native
    }

    /// Mid-turn steering is verified end-to-end for omp (both gates hold:
    /// `_meta.steering.supported` in `initialize`, and our opt-in — the
    /// BANANA probe, `docs/RICH-CHAT-ACP.md` §7 / Decision 3). The injected
    /// user message is persisted and answered by the model, unlike opencode.
    fn supports_mid_turn_steering(&self) -> bool {
        true
    }

    fn format_skill_directive(
        &self,
        message: &str,
        skill_invocations: Option<&[SkillInvocation]>,
    ) -> String {
        format_skill_directive(message, skill_invocations)
    }

    fn ask_support(&self, channel: Channel) -> AskSupport {
        // Both Ask forms depend on the policy overlay; without it a user
        // `tools.approval: allow` would silently turn Ask off.
        if channel != Channel::Pty && ask_policy_overlay().is_err() {
            return AskSupport::Unsupported {
                reason: "Couldn't write omp's Ask policy file under the vibe-station home folder, so Ask is off. Check that folder is writable.",
            };
        }
        match channel {
            Channel::Tmux => AskSupport::Supported,
            Channel::Json => {
                start_version_probe();
                json_ask_support(VERSION.get().copied())
            }
            Channel::Pty => AskSupport::Unsupported {
                reason: "omp in a plain PTY can't ask for approval.",
            },
        }
    }

    fn warm_up(&self) {
        start_version_probe();
    }

    fn terminal_readiness(&self, pane: &PaneSnapshot) -> TerminalReadiness {
        omp_terminal_readiness(pane)
    }

    fn acp_launch(&self, ctx: &TurnContext) -> Option<AcpLaunch> {
        Some(omp_launch(ctx))
    }

    fn fork_support(&self) -> ForkSupport {
        ForkSupport::AtTurn
    }

    fn fork_chat(&self, req: ForkRequest) -> AsyncResult<Result<ChatIds, ForkError>> {
        Box::pin(crate::chat_fork::omp::fork(req))
    }

    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let params = RunTurnAcpParams {
            provider: NormalizedEventProvider::Omp,
            launch: omp_launch(&ctx),
            // `identical`: the ACP session id is omp's resume id.
            first_turn_session_init: Some(Arc::new(|ctx, acp_id| {
                let mut ev = base_event(
                    &ctx.session.id,
                    NormalizedEventProvider::Omp,
                    NormalizedEventKind::SessionInit,
                );
                ev.agent_chat_id = Some(acp_id.to_string());
                ev
            })),
            // The system prompt reaches omp via `--append-system-prompt`, not a block.
            build_prompt_blocks: Box::new(|_ctx, input, _system| {
                vec![ContentBlock::Text(TextContent::new(input.message.clone()))]
            }),
            prompt_meta: None,
            emit_refusal_error: false,
            stuck_turn_idle_ms: None,
            stuck_turn_cancel_grace_ms: None,
        };
        tokio::spawn(run_turn_acp(tx, input, ctx, cancel, params));
        rx
    }
}

fn omp_launch(ctx: &TurnContext) -> AcpLaunch {
    // Reconnect loads `acp_session_id` first, else `agent_chat_id` (see
    // `json_agent_session/connection.rs`); make that id visible to `omp acp`.
    let resume_id = ctx
        .session
        .acp_session_id
        .as_deref()
        .or(ctx.session.agent_chat_id.as_deref());
    if let Some(id) = resume_id.filter(|id| !id.is_empty()) {
        link_into_default_store(&ctx.cwd, &ctx.session.id, id, ctx.account_dir.as_deref());
    }
    // Launch flags are forwarded to `omp acp`. `--approval-mode`
    // selects `yolo` (AutoApprove) or `always-ask` (Ask). The model
    // rides `--model` (read at process start).
    let mut args = vec!["acp".to_string()];
    args.extend(common_args(
        &ctx.cwd,
        &ctx.session.id,
        ctx.model.as_deref(),
        ctx.permission,
    ));
    if ctx.system_prompt_file.is_file() {
        args.push("--append-system-prompt".to_string());
        args.push(ctx.system_prompt_file.to_string_lossy().into_owned());
    }
    AcpLaunch {
        spec: AcpLaunchSpec {
            command: "omp".to_string(),
            args,
            cwd: ctx.cwd.clone(),
            env: Default::default(),
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        enrich: None,
    }
}

/// Runtime approval detector for `omp`'s TUI (`AgentPlugin::terminal_readiness`).
///
/// Only reports `AwaitingApproval` or `Unknown` (never `Ready`: scheduled
/// terminal delivery is not enabled for `omp`). An active approval prompt is a
/// rounded box (`╭─ Allow tool: <name> …╮` … `╰…╯`) sitting directly above
/// omp's 2-line bottom status bar, with a `│`-bordered key-hint row mentioning
/// both `⏎ select` and `⎋ deny`. Searching only the box immediately above the
/// status bar keeps transcript text above from false-triggering. The right
/// corners (`╮`/`╯`) are not required: a pane cut narrower than the box loses them.
fn omp_terminal_readiness(pane: &PaneSnapshot) -> TerminalReadiness {
    let non_empty: Vec<&str> = pane
        .text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if non_empty.len() < 4 {
        return TerminalReadiness::Unknown;
    }
    let tail_start = non_empty.len().saturating_sub(4);
    let Some(rel_close) = non_empty[tail_start..]
        .iter()
        .rposition(|l| l.starts_with("╰─"))
    else {
        return TerminalReadiness::Unknown;
    };
    let close_idx = tail_start + rel_close;
    let Some(open_idx) = non_empty[..close_idx]
        .iter()
        .rposition(|l| l.starts_with("╭─"))
    else {
        return TerminalReadiness::Unknown;
    };
    if !non_empty[open_idx].starts_with("╭─ Allow tool: ") {
        return TerminalReadiness::Unknown;
    }
    let has_footer = non_empty[open_idx + 1..close_idx]
        .iter()
        .any(|l| l.starts_with('│') && l.contains("⏎ select") && l.contains("⎋ deny"));
    if has_footer {
        TerminalReadiness::AwaitingApproval
    } else {
        TerminalReadiness::Unknown
    }
}

/// Parse `omp models --json` into `provider/model` ids. The exact shape isn't
/// documented, so this accepts a bare array or an object wrapping one (under any
/// key), and entries naming the model by `id`/`model`/`slug` with an optional
/// `provider`. An id already containing `/` is kept as is. Dupes are dropped.
pub(crate) fn parse_omp_models(json: &str) -> Vec<String> {
    let Ok(root) = serde_json::from_str::<serde_json::Value>(json.trim()) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    collect_models(&root, None, &mut out);
    out
}

fn collect_models(v: &serde_json::Value, provider: Option<&str>, out: &mut Vec<String>) {
    match v {
        serde_json::Value::Array(items) => {
            for item in items {
                collect_models(item, provider, out);
            }
        }
        serde_json::Value::Object(map) => {
            // Entries that aren't chat models (image/embedding models) are not
            // promptable — skip them outright.
            if let Some(kind) = map.get("kind").and_then(|k| k.as_str()) {
                if kind != "chat" {
                    return;
                }
            }
            let own_provider = map.get("provider").and_then(|p| p.as_str()).or(provider);
            // Prefer `selector` (omp's fully-qualified `provider/id` name, and
            // what `--model` expects) when present; fall back to `id`/`model`/
            // `slug`. A `selector` already carrying `/` is kept as is.
            let id = map
                .get("selector")
                .or_else(|| ["id", "model", "slug"].iter().find_map(|k| map.get(*k)))
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty());
            if let Some(id) = id {
                let full = match own_provider {
                    Some(p) if !id.contains('/') => format!("{p}/{id}"),
                    _ => id.to_string(),
                };
                if !out.contains(&full) {
                    out.push(full);
                }
            } else {
                // Provider-grouped: `{ "anthropic": [...] }` or `{ "models": [...] }`.
                for (k, child) in map {
                    let group = if child.is_array() {
                        Some(k.as_str())
                    } else {
                        None
                    };
                    collect_models(
                        child,
                        group.filter(|g| *g != "models").or(own_provider),
                        out,
                    );
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp() -> PathBuf {
        // A counter, not just the clock: two calls in one test can land on the
        // same clock tick and would share (then double-delete) a directory.
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let p = std::env::temp_dir().join(format!(
            "vst-omp-{}-{}-{}",
            std::process::id(),
            N.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn rich_chat_ask_needs_omp_19_7_0() {
        let unsupported = |v| matches!(json_ask_support(v), AskSupport::Unsupported { .. });
        assert!(unsupported(Some(Some(Version::new(18, 20, 0)))));
        assert!(unsupported(Some(Some(Version::new(19, 6, 1)))));
        assert!(unsupported(Some(None)), "unknown version must fail closed");
        assert!(
            matches!(json_ask_support(None), AskSupport::Pending { .. }),
            "a probe still running is Pending, never a launchable can't-ask"
        );
        for v in [(19, 7, 0), (19, 7, 1), (19, 8, 2), (20, 0, 0)] {
            assert_eq!(
                json_ask_support(Some(Some(Version::new(v.0, v.1, v.2)))),
                AskSupport::Supported,
                "{v:?}"
            );
        }
        // The two reasons name the fix so the UI can show them verbatim.
        let AskSupport::Unsupported { reason } =
            json_ask_support(Some(Some(Version::new(18, 20, 0))))
        else {
            panic!("expected Unsupported");
        };
        assert!(reason.contains("19.7.0") && reason.contains("Update omp"));
    }

    #[test]
    fn ask_launch_carries_the_policy_overlay_and_auto_does_not() {
        let dir = tmp();
        let ask = common_args(&dir, "s1", None, PermissionLevel::Ask);
        let at = ask.iter().position(|a| a == "--config").expect("--config");
        let overlay = PathBuf::from(&ask[at + 1]);
        // The home may be overridden by a concurrent test, so check the shape only.
        assert!(overlay.ends_with("omp/ask-policy.yml"));
        assert!(
            !overlay.starts_with(&dir),
            "overlay must live outside the repo"
        );
        let body = fs::read_to_string(&overlay).unwrap();
        for tool in ["bash", "write", "edit"] {
            assert!(body.contains(&format!("{tool}: prompt")), "{tool}");
        }
        assert!(!body.contains("allow"));
        // Idempotent: a second launch reuses the same file.
        assert_eq!(
            common_args(&dir, "s2", None, PermissionLevel::Ask)[at + 1],
            ask[at + 1]
        );
        let auto = common_args(&dir, "s1", None, PermissionLevel::AutoApprove);
        assert!(!auto.iter().any(|a| a == "--config"));
        assert_eq!(auto[1], "yolo");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn conversation_needs_a_user_turn() {
        let dir = tmp();
        // Title slot + header only: not started.
        fs::write(
            dir.join("1700_abc.jsonl"),
            "{\"type\":\"title\"}\n{\"type\":\"session\",\"id\":\"abc\"}\n",
        )
        .unwrap();
        assert_eq!(started_conversation(&dir), None);
        fs::write(
            dir.join("1700_abc.jsonl"),
            "{\"type\":\"session\",\"id\":\"abc\"}\n{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        assert_eq!(started_conversation(&dir).as_deref(), Some("abc"));
        assert_eq!(started_conversation(&dir.join("missing")), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn link_goes_into_the_account_store() {
        let cwd = tmp();
        let acct = tmp();
        let dir = session_dir(&cwd, "s1");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("1000_abc.jsonl"), "{}\n").unwrap();

        link_into_default_store(&cwd, "s1", "abc", Some(&acct));
        let link = acct
            .join("sessions")
            .join("vst-links")
            .join("1000_abc.jsonl");
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
    }

    #[test]
    fn links_session_file_into_default_store_for_acp_load() {
        let home = tmp();
        let _guard = crate::home::with_home(home.clone());
        let cwd = tmp();
        let dir = session_dir(&cwd, "s1");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("2026-10-22T10-00-00-000Z_abc.jsonl");
        fs::write(&file, "{}\n").unwrap();

        link_into_default_store(&cwd, "s1", "abc", None);
        let link = omp_default_sessions_root(None)
            .join("vst-links")
            .join("2026-10-22T10-00-00-000Z_abc.jsonl");
        assert_eq!(fs::read_link(&link).unwrap(), file);
        // Idempotent, and a different id (no file) is a no-op.
        link_into_default_store(&cwd, "s1", "abc", None);
        link_into_default_store(&cwd, "s1", "missing", None);
        assert_eq!(fs::read_dir(link.parent().unwrap()).unwrap().count(), 1);
        // A dangling link to a moved project is replaced.
        let moved = tmp();
        let moved_dir = session_dir(&moved, "s1");
        fs::create_dir_all(&moved_dir).unwrap();
        let moved_file = moved_dir.join("2026-10-22T10-00-00-000Z_abc.jsonl");
        fs::write(&moved_file, "{}\n").unwrap();
        link_into_default_store(&moved, "s1", "abc", None);
        assert_eq!(fs::read_link(&link).unwrap(), moved_file);
        for d in [home, cwd, moved] {
            fs::remove_dir_all(d).unwrap();
        }
    }

    /// Decision 6: `conversation_file` prefers the private store, then finds a
    /// conversation in the default store's `vst-links/` even when the entry there
    /// is a REAL file (a contended-writer sibling lands there as a copy, not a
    /// symlink).
    #[test]
    fn conversation_file_prefers_private_then_finds_regular_vst_link() {
        let home = tmp();
        let _guard = crate::home::with_home(home.clone());
        let cwd = tmp();
        // Nothing anywhere yet.
        assert_eq!(conversation_file(&cwd, "s1", "abc", None), None);
        // Default-store, real file only -> found in vst-links (the private store
        // has no copy).
        let links = omp_default_sessions_root(None).join("vst-links");
        fs::create_dir_all(&links).unwrap();
        let linked = links.join("2026-10-22T10-00-00-000Z_abc.jsonl");
        fs::write(&linked, "{}\n").unwrap();
        assert_eq!(
            conversation_file(&cwd, "s1", "abc", None).as_deref(),
            Some(linked.as_path())
        );
        // A private-store copy shadows the default-store one.
        let dir = session_dir(&cwd, "s1");
        fs::create_dir_all(&dir).unwrap();
        let private = dir.join("2026-10-22T11-00-00-000Z_abc.jsonl");
        fs::write(&private, "{}\n").unwrap();
        assert_eq!(
            conversation_file(&cwd, "s1", "abc", None).as_deref(),
            Some(private.as_path())
        );
        assert_eq!(conversation_file(&cwd, "s1", "missing", None), None);
        for d in [home, cwd] {
            fs::remove_dir_all(d).unwrap();
        }
    }

    #[test]
    fn link_never_deletes_a_real_file_and_prunes_dangling_links() {
        let home = tmp();
        let _guard = crate::home::with_home(home.clone());
        let cwd = tmp();
        let dir = session_dir(&cwd, "s1");
        fs::create_dir_all(&dir).unwrap();
        let name = "2026-10-22T10-00-00-000Z_abc.jsonl";
        fs::write(dir.join(name), "{}\n").unwrap();
        let links = omp_default_sessions_root(None).join("vst-links");
        fs::create_dir_all(&links).unwrap();
        // A real file omp wrote at the link path is left untouched.
        fs::write(links.join(name), "REAL").unwrap();
        // A dangling link from a deleted worktree is pruned.
        std::os::unix::fs::symlink(cwd.join("gone.jsonl"), links.join("old_x.jsonl")).unwrap();

        link_into_default_store(&cwd, "s1", "abc", None);
        assert_eq!(fs::read_to_string(links.join(name)).unwrap(), "REAL");
        assert!(links.join("old_x.jsonl").symlink_metadata().is_err());
        for d in [home, cwd] {
            fs::remove_dir_all(d).unwrap();
        }
    }

    #[test]
    fn user_turn_scan_survives_invalid_utf8_elsewhere() {
        let dir = tmp();
        let mut bytes = b"{\"type\":\"custom\",\"data\":\"".to_vec();
        bytes.extend_from_slice(&[0xff, 0xfe]);
        bytes.extend_from_slice(b"\"}\n{\"type\":\"message\",\"message\":{\"role\":\"user\"}}\n");
        fs::write(dir.join("1_x.jsonl"), bytes).unwrap();
        assert_eq!(started_conversation(&dir).as_deref(), Some("x"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn default_mode_icon_is_model_aware() {
        let p = OmpPlugin;
        assert_eq!(
            p.default_mode_icon(Some("deepseek-local/DeepSeek-V4.1-Flash-1017")),
            "deepseek"
        );
        assert_eq!(p.default_mode_icon(Some("DEEPSEEK-R1")), "deepseek");
        assert_eq!(p.default_mode_icon(Some("anthropic/claude-opus-4")), "omp");
        assert_eq!(p.default_mode_icon(None), "omp");
    }

    #[test]
    fn assistant_only_is_not_started() {
        let dir = tmp();
        fs::write(
            dir.join("1_x.jsonl"),
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\"}}\n",
        )
        .unwrap();
        assert_eq!(started_conversation(&dir), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn common_args_pin_store_and_model() {
        let args = common_args(
            Path::new("/w"),
            "s1",
            Some("anthropic/claude"),
            PermissionLevel::AutoApprove,
        );
        assert_eq!(
            &args[0..4],
            ["--approval-mode", "yolo", "--allow-home", "--session-dir"]
        );
        assert_eq!(args[4], "/w/.vibe-station/omp-sessions/s1");
        assert_eq!(&args[5..], ["--model", "anthropic/claude"]);
        assert_eq!(
            common_args(
                Path::new("/w"),
                "s1",
                Some(""),
                PermissionLevel::AutoApprove
            )
            .len(),
            5
        );
        let ask_args = common_args(Path::new("/w"), "s1", None, PermissionLevel::Ask);
        assert_eq!(&ask_args[0..2], ["--approval-mode", "always-ask"]);
    }

    #[test]
    fn parses_flat_array_with_provider() {
        let json = r#"[{"provider":"anthropic","id":"claude-opus"},{"provider":"openai","id":"gpt-5"},{"provider":"openai","id":"gpt-5"}]"#;
        assert_eq!(
            parse_omp_models(json),
            vec!["anthropic/claude-opus", "openai/gpt-5"]
        );
    }

    #[test]
    fn parses_provider_grouped_object() {
        let json = r#"{"models":{"anthropic":[{"id":"claude-opus"}],"openai":[{"id":"gpt-5"}]}}"#;
        assert_eq!(
            parse_omp_models(json),
            vec!["anthropic/claude-opus", "openai/gpt-5"]
        );
    }

    #[test]
    fn keeps_slashed_ids_and_ignores_garbage() {
        assert_eq!(
            parse_omp_models(r#"[{"provider":"x","id":"openai/gpt-5"}]"#),
            vec!["openai/gpt-5"]
        );
        assert!(parse_omp_models("not json").is_empty());
        assert!(parse_omp_models("[]").is_empty());
    }

    #[test]
    fn prefers_selector_and_skips_non_chat_kinds() {
        let json = r#"[
            {"provider":"deepseek-local","kind":"chat","id":"deepseek-v4","selector":"deepseek-local/deepseek-v4"},
            {"provider":"openai","kind":"image","id":"gpt-image-1","selector":"openai/gpt-image-1"},
            {"provider":"anthropic","kind":"chat","id":"claude-opus","selector":"anthropic/claude-opus"}
        ]"#;
        assert_eq!(
            parse_omp_models(json),
            vec!["deepseek-local/deepseek-v4", "anthropic/claude-opus"]
        );
    }

    /// Real `omp models --json` output (v18.12.6) — see
    /// `tests/fixtures/omp/models-18.12.6.json`. Chat models surface their
    /// `selector`; the image model (`kind != "chat"`) is dropped.
    #[test]
    fn parses_fixture_models_18_12_6() {
        let json = include_str!("../tests/fixtures/omp/models-18.12.6.json");
        assert_eq!(
            parse_omp_models(json),
            vec![
                "deepseek-local/deepseek-v4-flash-0731",
                "anthropic/claude-opus-4-1"
            ]
        );
    }

    /// M1: a second writer appends `session_exit` to the OLD file, refreshing
    /// its mtime — so `started_conversation` must order by the filename
    /// timestamp, not mtime (Decision 6).
    #[test]
    fn newest_conversation_by_filename_timestamp_not_mtime() {
        let dir = tmp();
        // Write the newer-timestamp file FIRST, then the older one, so the old
        // file's mtime is the newest. `new` must still win its filename prefix.
        let new = dir.join("2000_new.jsonl");
        fs::write(
            &new,
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        let old = dir.join("1000_old.jsonl");
        fs::write(
            &old,
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        // Both have user turns; the older-timestamp file was touched last.
        assert_eq!(started_conversation(&dir).as_deref(), Some("new"));
        fs::remove_dir_all(&dir).unwrap();
    }

    /// `refresh_chat_id_on_toggle` re-scans the store and returns the newest
    /// conversation (the terminal may have moved to a new id).
    #[tokio::test]
    async fn refresh_returns_newest_id() {
        let base = tmp();
        let cwd = base.join("cwd");
        fs::create_dir_all(&cwd).unwrap();
        let store = session_dir(&cwd, "s1");
        fs::create_dir_all(&store).unwrap();
        fs::write(
            store.join("1000_first.jsonl"),
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        let plugin = OmpPlugin;
        let session = vst_types::SessionRecord {
            id: "s1".into(),
            ..make_session()
        };
        let home = vst_types::SessionHome::Project(make_project());
        let capture = || CaptureArgs {
            session: &session,
            home: &home,
            scope_root: cwd.to_str().unwrap(),
            cwd: cwd.to_str().unwrap(),
            worktree: None,
            account_dir: None,
        };
        assert_eq!(
            plugin.capture_chat_id(capture()).await.as_deref(),
            Some("first")
        );
        // The terminal moved to a NEW id (e.g. a second writer); refresh must
        // pick it up rather than trust the stored id.
        fs::write(
            store.join("2000_second.jsonl"),
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();
        assert_eq!(
            plugin.refresh_chat_id_on_toggle(capture()).await.as_deref(),
            Some("second")
        );
        fs::remove_dir_all(&base).unwrap();
    }

    /// After an Undo the fork's file is still the newest in the store; once
    /// discarded, a Terminal launch resumes the chat that was kept.
    #[tokio::test]
    async fn a_discarded_fork_is_not_resumed() {
        let base = tmp();
        let cwd = base.join("cwd");
        let store = session_dir(&cwd, "s1");
        fs::create_dir_all(&store).unwrap();
        let turn = "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n";
        fs::write(store.join("1000_kept.jsonl"), turn).unwrap();
        fs::write(store.join("2000_fork.jsonl"), turn).unwrap();

        OmpPlugin.discard_chat(
            &cwd,
            "s1",
            &ChatIds {
                acp_session_id: Some("fork".into()),
                agent_chat_id: Some("fork".into()),
            },
        );

        assert_eq!(started_conversation(&store).as_deref(), Some("kept"));
        fs::remove_dir_all(&base).unwrap();
    }

    fn make_session() -> vst_types::SessionRecord {
        vst_types::SessionRecord {
            id: String::new(),
            worktree_id: None,
            home: vst_types::HomeId::Project("p1".into()),
            is_main: false,
            sort_order: 0.0,
            r#type: vst_types::SessionType::Agent,
            mode_id: None,
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: String::new(),
            use_tmux: true,
            channel: None,
            lifecycle: vst_types::SessionLifecycle {
                state: vst_types::LifecycleState::Working,
                reason: None,
                last_transition_at: "2026-01-01T00:00:00.000Z".into(),
            },
            transcript_ref: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: None,
            pinned_at: None,
            initial_prompt: None,
            draft_prompt: None,
            draft_config: None,
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            parent_session_id: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }

    fn make_project() -> vst_types::ProjectRecord {
        vst_types::ProjectRecord {
            id: "p1".into(),
            absolute_path: "/repos/p1".into(),
            prefix: "vs".into(),
            is_git: true,
            default_branch: Some("main".into()),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            direct_sessions: vec![],
            direct_session_seq: None,
            worktrees: vec![],
            next_worktree_num: None,
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        }
    }
}
