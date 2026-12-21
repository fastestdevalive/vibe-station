//! `muse` (Muse Code) plugin.
//!
//! Terminal channel: the `muse` TUI, launched bare (interactive) with
//! `--model <id>` when a mode sets one. There is no short `-m` flag — root
//! help lists only `--model <MODEL>` — and no `--session-id` / pre-mint
//! flag, so the daemon cannot assign the native chat id up front (contrast
//! pi's `--session-id`, cursor's `create-chat`).
//!
//! Delivery is post-launch paste (R3): neither the task nor the system prompt
//! rides argv. muse exposes no `--system-prompt` / `--append-system-prompt`
//! flag and Decision 10 forbids writing `~/.config/muse/*`, so the system
//! prompt is prepended to the pasted input instead of a config file.
//!
//! Ready signal: fallback delay only, mirroring `pi.rs`. No sentinel is
//! claimed — no TUI glyph has been verified against captured panes, and a
//! guessed sentinel that matches help text or a dialog would fake readiness.
//!
//! Auth is a subscription file the `muse` launcher itself opens
//! (`~/.config/muse/auth.json`, overridable via `MUSE_AUTH_PATH` /
//! `XDG_CONFIG_HOME`); the plugin never reads credential files or keychains
//! and injects no API key env (Decision 2). `get_environment` is empty.
//!
//! Rich Chat (json) channel: `muse acp` speaks ACP v1 over stdio natively
//! (omp precedent — no adapter crate, Decision 14). The live fixture
//! (plan Phase 5.1) proved initialize → session/new → prompt → end_turn,
//! a tool turn fully unattended under the default `allowAll` mode, and
//! fresh-process `session/load` replaying the full history. `default_channel`
//! stays `Tmux` (agy precedent, Decision 15): new modes default to the
//! proven terminal path and the toggle offers Rich Chat once the fixture
//! passes. Two-identity strategy: `identical` — the ACP `session/new` id
//! IS the native resume id (Decision 16 fixture verdict), so this plugin
//! implements `acp_session_id_is_native` only, and `first_turn_session_init`
//! stores the ACP id in `agent_chat_id`. History import runs over
//! `session.jsonl` (`muse_import.rs`, Decision 18).
//!
//! Chat identity: muse mints its own UUIDs, stored globally at
//! `~/.local/share/muse/sessions/<yyyy>/<mm>/<dd>/<uuid>/session.jsonl` —
//! never in a per-vst-session directory — and offers no hook, log file, or
//! name flag to learn them. So `capture_chat_id` / `refresh_chat_id_on_toggle`
//! only ever re-validate the ALREADY-STORED `agent_chat_id` (cursor
//! precedent: never a cwd-keyed "newest chat" guess — a wrong guess would
//! `resume` a sibling session). A stored id is reported only when its session
//! file shows a user turn (`top_level_turn.run_origin` /
//! `runtime.user_intent.*`); `get_restore_command` returns
//! `["muse", "resume", <id>]` only then, else `None` (R1: fresh sessions
//! launch fresh). No model flag on resume: the resumed session keeps its own
//! model (whether `resume` honors `--model` is unverified).
//!
//! Accounts: System login only (Decision 7) — `supports_accounts()` is false
//! with a reason, so no `account_env`, no API-key env, no `merge_account_env`
//! path. No workspace hooks are installed: the plugin writes nothing into the
//! workspace (never `~/.config/muse`, never a `.claude/vibe-recorder.sh`
//! shared recorder — Decision 11), so there is nothing to gitignore either.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::{Channel, NormalizedEventKind, NormalizedEventProvider};

use crate::acp_connection::AcpLaunchSpec;
use crate::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use crate::claude::format_skill_directive;
use crate::plugin::{
    base_event, AgentPlugin, AsyncResult, CaptureArgs, ComposePromptInput, ComposePromptResult,
    LaunchConfig, ListModelsResult, PromptDelivery, ReadySignal, RestoreArgs, SkillInvocation,
    TurnContext, TurnInput,
};

/// `muse` (Muse Code) CLI plugin.
pub struct MusePlugin;

/// Create a fresh `muse` plugin instance.
pub fn create_muse_plugin() -> MusePlugin {
    MusePlugin
}

/// UUID shape: 8-4-4-4-12 hex. Cheap structural check, no regex crate.
const UUID_PART_LENS: [usize; 5] = [8, 4, 4, 4, 12];

/// Muse session ids are UUIDs minted by the CLI itself.
fn is_muse_session_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('-').collect();
    parts.len() == 5
        && parts
            .iter()
            .zip(UUID_PART_LENS)
            .all(|(p, n)| p.len() == n && p.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Muse's global session store root: `<home>/.local/share/muse/sessions`.
/// The launcher documents no data-dir override (only `MUSE_AUTH_PATH` /
/// `XDG_CONFIG_HOME` for auth), so no env var is honored here — inventing one
/// would point the lookup at a store the CLI never writes.
pub(crate) fn muse_sessions_root(account_dir: Option<&Path>) -> PathBuf {
    // System login only (Decision 7): `account_dir` is always `None` in
    // practice. Honor it anyway so a future accounts path reads the right
    // store instead of silently reading the System one (Decision 6 pattern).
    if let Some(dir) = account_dir {
        return dir.join("sessions");
    }
    crate::home::home_dir()
        .join(".local")
        .join("share")
        .join("muse")
        .join("sessions")
}

/// Find `<root>/<yyyy>/<mm>/<dd>/<uuid>/session.jsonl` without knowing the
/// date partitions: bounded 4-deep walk (mirrors `pi.rs`'s depth-bounded
/// search, no symlink following).
pub(crate) fn find_muse_session_file(root: &Path, uuid: &str) -> Option<PathBuf> {
    let mut stack: Vec<(PathBuf, u8)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if depth < 4 {
                    // Prune obviously-unrelated branches early: only date
                    // parts (digits) or the uuid itself are descended into.
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name == uuid || name.bytes().all(|b| b.is_ascii_digit()) {
                        stack.push((path, depth + 1));
                    }
                }
            } else if ft.is_file()
                && depth == 4
                && entry.file_name().to_string_lossy() == "session.jsonl"
                && path
                    .parent()
                    .and_then(|p| p.file_name())
                    .is_some_and(|n| n == uuid)
            {
                return Some(path);
            }
        }
    }
    None
}

/// Payload types proving a human turned the session (not just spawned it:
/// muse writes `session.started` / intake records at startup, like pi's
/// header-only file). Parsed tolerantly line by line — unparseable lines are
/// skipped, never fatal (unstable vendor surface).
fn line_shows_user_turn(line: &str) -> bool {
    const MARKERS: [&str; 3] = [
        "top_level_turn.run_origin",
        "runtime.user_intent.accepted",
        "runtime.user_intent.materialized",
    ];
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    v.get("payload_type")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|t| MARKERS.contains(&t))
}

/// Whether `session.jsonl` at `path` holds at least one user turn. Streams
/// line by line and stops at the first marker (mirrors `omp.rs`).
fn file_has_user_turn(path: &Path) -> bool {
    use std::io::{BufRead, BufReader};
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    BufReader::new(file)
        .split(b'\n')
        .map_while(Result::ok)
        .any(|line| {
            let Ok(s) = std::str::from_utf8(&line) else {
                return false;
            };
            line_shows_user_turn(s)
        })
}

/// The stored id, validated against the on-disk store: `Some(id)` only when
/// `id` is muse-shaped AND its session file shows a user turn. Never discovers
/// an id — with no per-session store, hook, or pre-mint flag, any "newest in
/// cwd" pick could be a sibling session (cursor precedent).
fn validated_stored_id(root: &Path, stored: Option<&str>) -> Option<String> {
    let id = stored.filter(|s| !s.is_empty() && is_muse_session_id(s))?;
    let file = find_muse_session_file(root, id)?;
    file_has_user_turn(&file).then(|| id.to_string())
}

/// Tolerant parse of `muse exec --list-models` stdout: one model id per line
/// (the "local session messaging" notice goes to stderr). Only `muse-`-prefixed
/// single-token lines are ids — every id in the observed fixture
/// (`muse-wonder-1.0`, `muse-ember-1.0`, `muse-spark-1.3`, `muse-spark-1.2`)
/// shares the prefix, and anything else (a notice line, a future table)
/// degrades to an error instead of a fake model id (fail-closed: an empty
/// parse is an error, never `[]` models presented).
pub(crate) fn parse_muse_list_models(stdout: &str) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    stdout
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.bytes().any(|b| b.is_ascii_whitespace()))
        .filter(|l| l.starts_with("muse-"))
        .filter(|l| seen.insert((*l).to_string()))
        .map(str::to_string)
        .collect()
}

/// Launch spec for the Rich Chat agent: `muse acp` (ACP v1 over stdio — no
/// adapter crate, Decision 14, omp precedent `omp.rs`). `--model` rides at
/// process start when set (a model change rebuilds the connection); no
/// settings/config flags ever ride argv (Decisions 8/10). The only env is
/// `MUSE_NO_AUTO_UPDATE=1`: it keeps update notices off the JSON-RPC stdout
/// (fixture hygiene); the subscription file is opened by the `muse`
/// launcher itself — no credential/API-key var is ever injected (D2).
///
/// Effort has no ACP flag: it rides `-c reasoning_effort="<tier>"` (host-level
/// setting; fixture-proven — unknown keys refuse the run, this key runs).
/// Contributor mode rides `--contributor-mode` natively on this command too
/// (D19/D21). Unset emits neither flag — the CLI default applies.
pub fn muse_acp_spec(cwd: &Path, model: Option<&str>) -> AcpLaunchSpec {
    muse_acp_spec_full(cwd, model, None, None)
}

/// Full ACP spec: `muse_acp_spec` plus the node-creation effort/contributor
/// fields (D19/D21). Flags are emitted only when the field is set — never
/// defaulted.
pub fn muse_acp_spec_full(
    cwd: &Path,
    model: Option<&str>,
    effort: Option<&str>,
    contributor_mode: Option<&str>,
) -> AcpLaunchSpec {
    let mut args = vec!["acp".to_string()];
    if let Some(model) = model.filter(|m| !m.is_empty()) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(tier) = effort.filter(|t| !t.is_empty()) {
        args.push("-c".to_string());
        args.push(format!("reasoning_effort=\"{tier}\""));
    }
    if let Some(mode) = contributor_mode.filter(|m| !m.is_empty()) {
        args.push("--contributor-mode".to_string());
        args.push(mode.to_string());
    }
    AcpLaunchSpec {
        command: "muse".to_string(),
        args,
        cwd: cwd.to_path_buf(),
        env: std::collections::HashMap::from([(
            "MUSE_NO_AUTO_UPDATE".to_string(),
            "1".to_string(),
        )]),
        initialize_timeout_ms: None,
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    }
}

impl AgentPlugin for MusePlugin {
    fn name(&self) -> &str {
        "muse"
    }

    fn default_channel(&self) -> Channel {
        Channel::Tmux
    }

    /// Empty = no explicit model: muse is subscription-backed, so whatever the
    /// login defaults to applies. A hardcoded id could name a model the
    /// account cannot serve (mirrors claude/omp/pi).
    fn default_model(&self) -> &str {
        ""
    }

    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "muse"
    }

    fn prompt_delivery(&self) -> PromptDelivery {
        // R3: the task is pasted post-launch, never on argv. There is no
        // verified system-prompt flag, so the system prompt rides the paste
        // too (see `compose_launch_prompt`) — never `~/.config/muse/*`
        // (Decision 10).
        PromptDelivery::PostLaunch
    }

    /// Bare `muse` runs the interactive TUI; `--model` is a root option so it
    /// applies to the TUI too. `--model` / `--reasoning-effort` /
    /// `--contributor-mode` ride argv only when the node set them (never via
    /// `thread_local!` staging, Decision 8): approval/sandbox flags
    /// (`--yolo`, `--disable-approval`, …) must never be defaulted. Unset
    /// omits every flag — the CLI default applies.
    fn get_launch_command(&self, cfg: &LaunchConfig) -> Vec<String> {
        let mut argv = vec!["muse".to_string()];
        if let Some(model) = cfg.model.as_deref().filter(|m| !m.is_empty()) {
            argv.push("--model".to_string());
            argv.push(model.to_string());
        }
        if let Some(tier) = cfg.effort.as_deref().filter(|t| !t.is_empty()) {
            argv.push("--reasoning-effort".to_string());
            argv.push(tier.to_string());
        }
        if let Some(mode) = cfg.contributor_mode.as_deref().filter(|m| !m.is_empty()) {
            argv.push("--contributor-mode".to_string());
            argv.push(mode.to_string());
        }
        argv
    }

    /// Empty: subscription file auth is opened by the `muse` launcher itself —
    /// never read here, never injected as env (Decision 2). In particular no
    /// API-key variable (a tmux child would leak it into argv).
    fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    /// No verified TUI sentinel (mirrors `pi.rs`): a guessed glyph that also
    /// appears in help text or approval dialogs would fake readiness, so the
    /// spawn waits out the fallback delay instead.
    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: None,
            fallback_ms: 12_000,
        }
    }

    /// Post-launch paste: system prompt (muse has no verified flag or config
    /// surface for it) + task + verification needle. `None` when there is
    /// nothing to say — the spawn path skips `capture_chat_id` then, since a
    /// prompt-less session creates no native conversation.
    fn compose_launch_prompt(&self, input: ComposePromptInput) -> ComposePromptResult {
        let mut parts: Vec<String> = Vec::new();
        if !input.system_prompt.is_empty() {
            parts.push(input.system_prompt.clone());
        }
        if let Some(task) = &input.task_prompt {
            parts.push(task.clone());
        }
        if !parts.is_empty() {
            parts.push(format!(
                "<!-- {} -->",
                crate::plugin::prompt_verification_needle(&input.session_id)
            ));
        }
        ComposePromptResult {
            post_launch_input: if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n\n"))
            },
            post_launch_submit: true,
            ..Default::default()
        }
    }

    /// Live list from `muse exec --list-models` (one id per stdout line; the
    /// launcher notice goes to stderr). No static fallback: any failure (not
    /// on PATH, hung, empty) comes back as `error`. Bounded by a timeout so a
    /// hung CLI cannot wedge the catalog's per-CLI slot (mirrors `pi.rs`).
    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        Box::pin(async {
            // `MUSE_NO_AUTO_UPDATE=1` keeps the launcher's update notice off
            // stdout (same hygiene as the ACP spec and the doctor probe; the
            // notice would otherwise risk polluting the model list).
            let run = tokio::process::Command::new("muse")
                .arg("exec")
                .arg("--list-models")
                .stdin(std::process::Stdio::null())
                .env("MUSE_NO_AUTO_UPDATE", "1")
                .kill_on_drop(true)
                .output();
            let fail = |msg: String| ListModelsResult {
                models: vec![],
                error: Some(msg),
            };
            match tokio::time::timeout(std::time::Duration::from_secs(20), run).await {
                Err(_) => fail("`muse exec --list-models` timed out after 20s.".to_string()),
                Ok(Err(e)) => fail(format!(
                    "Couldn't run `muse exec --list-models`: {e}. Check that muse is installed and on the daemon's PATH."
                )),
                Ok(Ok(out)) if !out.status.success() => fail(format!(
                    "`muse exec --list-models` failed ({}). Check that muse is installed and you are logged in (`muse login`).",
                    String::from_utf8_lossy(&out.stderr).trim()
                )),
                Ok(Ok(out)) => {
                    let models = parse_muse_list_models(&String::from_utf8_lossy(&out.stdout));
                    if models.is_empty() {
                        fail("`muse exec --list-models` returned no models. Check that muse is installed and you are logged in (`muse login`).".to_string())
                    } else {
                        ListModelsResult { models, error: None }
                    }
                }
            }
        })
    }

    /// Stored id only, validated against the on-disk store (see module docs).
    /// Only reported once a user turn exists, so a session that never started
    /// a conversation records no id for a resume that would replay nothing.
    fn capture_chat_id(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        let root = muse_sessions_root(args.account_dir.as_deref());
        let stored = args.session.agent_chat_id.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || validated_stored_id(&root, stored.as_deref()))
                .await
                .ok()
                .flatten()
        })
    }

    /// tty→json toggle: re-validate the stored id. The terminal cannot have
    /// moved to a new id behind our back — every `muse resume` needs the id we
    /// already hold — so a re-read (not a discovery scan) is the correct
    /// self-heal. Same body as `capture_chat_id`.
    fn refresh_chat_id_on_toggle(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        self.capture_chat_id(args)
    }

    /// Whether the stored id corresponds to a real muse conversation (a
    /// session file with ≥1 user turn), consulted by `resume_spawn`'s replay
    /// gate. Account-independent in practice (System login only): the store
    /// root already accounts for `account_dir`.
    fn chat_established(&self, args: RestoreArgs<'_>) -> AsyncResult<bool> {
        let root = muse_sessions_root(args.account_dir.as_deref());
        let stored = args.session.agent_chat_id.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                validated_stored_id(&root, stored.as_deref()).is_some()
            })
            .await
            .unwrap_or(false)
        })
    }

    /// Resume the established conversation, else `None` for a fresh launch
    /// (R1). Fresh sessions — no stored id, or an id with no user turn yet —
    /// must re-launch bare so the initial prompt is delivered again.
    fn get_restore_command(&self, args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        let root = muse_sessions_root(args.account_dir.as_deref());
        let stored = args.session.agent_chat_id.clone();
        Box::pin(async move {
            let id =
                tokio::task::spawn_blocking(move || validated_stored_id(&root, stored.as_deref()))
                    .await
                    .ok()
                    .flatten()?;
            Some(vec!["muse".to_string(), "resume".to_string(), id])
        })
    }

    // ---- Rich Chat (Phase 5, fixture-gated by D15) ----
    //
    // The 5.1 live fixture proved initialize → session/new → prompt →
    // end_turn, a tool turn fully unattended under `allowAll`, and
    // fresh-process `session/load` replaying history — so `supports_json`
    // flips to true (D15). `default_channel()` stays `Tmux` (agy
    // precedent): new modes keep the proven terminal path; the toggle
    // offers Rich Chat. Tray/steering stay at their defaults (D17).

    fn supports_json(&self) -> bool {
        true
    }

    fn supports_acp(&self) -> bool {
        true
    }

    /// `identical`: the ACP `session/new` id is muse's own resume id (the
    /// fixture found the ACP id as the on-disk session dir, the indexed
    /// session-store id, and the stream id). `capture_native_chat_id` is
    /// deliberately NOT implemented (D16 omp/agy precedent); only this.
    fn acp_session_id_is_native(&self) -> bool {
        true
    }

    fn native_history_importer(
        &self,
    ) -> Option<&'static dyn crate::native_history_importer::NativeHistoryImporter> {
        Some(crate::muse_import::muse_history_importer())
    }

    fn format_skill_directive(
        &self,
        message: &str,
        skill_invocations: Option<&[SkillInvocation]>,
    ) -> String {
        format_skill_directive(message, skill_invocations)
    }

    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<vst_types::NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let params = RunTurnAcpParams {
            provider: NormalizedEventProvider::Muse,
            build_spec: Box::new(|ctx| {
                muse_acp_spec_full(
                    &ctx.cwd,
                    ctx.model.as_deref(),
                    ctx.effort.as_deref(),
                    ctx.contributor_mode.as_deref(),
                )
            }),
            enrich: None,
            // `identical`: the ACP session id is muse's resume id (D16).
            first_turn_session_init: Some(Arc::new(|ctx, acp_id| {
                let mut ev = base_event(
                    &ctx.session.id,
                    NormalizedEventProvider::Muse,
                    NormalizedEventKind::SessionInit,
                );
                ev.agent_chat_id = Some(acp_id.to_string());
                ev
            })),
            // muse exposes no system-prompt flag (Decision 10), so the
            // system prompt is prepended to the message on the first turn
            // (agy precedent).
            build_prompt_blocks: Box::new(|_ctx, input, system| {
                let message = match system {
                    Some(sys) if !sys.is_empty() && input.is_first_turn => {
                        format!("{sys}\n\n{}", input.message)
                    }
                    _ => input.message.clone(),
                };
                vec![ContentBlock::Text(TextContent::new(message))]
            }),
            emit_refusal_error: false,
            stuck_turn_idle_ms: None,
            stuck_turn_cancel_grace_ms: None,
        };
        tokio::spawn(run_turn_acp(tx, input, ctx, cancel, params));
        rx
    }

    /// Subscription plan usage via `muse usage --json` (Decision 13, R13/R14).
    /// Probe-backed like the other harnesses; failures fold into the result
    /// status (never fake windows).
    fn get_limits(&self) -> AsyncResult<vst_types::LimitsResult> {
        Box::pin(crate::muse_limits::probe_muse_limits())
    }

    // ---- accounts: System login only (Decision 7) ----
    //
    // `supports_accounts()` keeps its default `false`; every other
    // account method keeps its default too, except the reason below (the
    // accounts-consistency test requires one).

    fn accounts_unsupported_reason(&self) -> Option<&'static str> {
        Some("Muse Code runs under the System login only; named accounts are not supported for this CLI.")
    }

    // The plugin trait's account defaults (`account_env`,
    // `account_api_key_env`, `account_login_command`, …) are intentionally NOT
    // overridden: there is no per-account env to merge and no API-key variable
    // to deliver (Decision 2 — file auth only).
    //
    // `terminal_delivery` / `terminal_readiness` keep their defaults (`None` /
    // `Unknown`): no readiness fixture proves the TUI prompt state yet, and an
    // unproven CLI is never pasted into (Decision 6).
    //
    // `setup_workspace_hooks` keeps its default no-op: the plugin writes no
    // muse-owned files into the workspace and never touches `~/.config/muse`
    // (Decision 10) or a shared `.claude` recorder (Decision 11).
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_models_parses_plain_ids_and_skips_noise() {
        let out = "muse-wonder-1.0\nmuse-ember-1.0\n\nmuse-spark-1.3\nmuse-spark-1.2\n";
        assert_eq!(
            parse_muse_list_models(out),
            vec![
                "muse-wonder-1.0",
                "muse-ember-1.0",
                "muse-spark-1.3",
                "muse-spark-1.2",
            ]
        );
    }

    #[test]
    fn list_models_skips_whitespace_lines_and_dedupes() {
        // A future table header / wrapped notice on stdout must not become a
        // model id; repeats collapse to one entry.
        let out = "MODEL ID\nmuse-ember-1.0\nmuse-ember-1.0\n  \n";
        assert_eq!(parse_muse_list_models(out), vec!["muse-ember-1.0"]);
    }

    #[test]
    fn list_models_rejects_single_token_noise() {
        // Fail closed: noise never becomes a model id.
        assert!(parse_muse_list_models("login-required\n").is_empty());
        assert!(parse_muse_list_models("not-a-model\n").is_empty());
        assert!(parse_muse_list_models("MUSE-ember-1.0\n").is_empty());
    }

    #[test]
    fn muse_acp_spec_is_bare_acp_with_model_only_when_set() {
        // 5.T1: args == ["acp"] (+ --model when set), command == "muse",
        // cwd passthrough; spawn env is exactly MUSE_NO_AUTO_UPDATE=1 (no
        // credential/API-key vars, D2); no settings/config flags on argv.
        let bare = muse_acp_spec(Path::new("/tmp"), None);
        assert_eq!(bare.command, "muse");
        assert_eq!(bare.args, vec!["acp".to_string()]);
        assert_eq!(bare.cwd, Path::new("/tmp"));
        assert_eq!(
            bare.env,
            std::collections::HashMap::from([("MUSE_NO_AUTO_UPDATE".to_string(), "1".to_string())])
        );

        let with = muse_acp_spec(Path::new("/w"), Some("muse-ember-1.0"));
        assert_eq!(with.command, "muse");
        assert_eq!(
            with.args,
            vec![
                "acp".to_string(),
                "--model".to_string(),
                "muse-ember-1.0".to_string()
            ]
        );
        assert_eq!(with.cwd, Path::new("/w"));

        let empty = muse_acp_spec(Path::new("/w"), Some(""));
        assert_eq!(empty.args, vec!["acp".to_string()]);
    }

    #[test]
    fn muse_acp_spec_full_emits_exact_effort_contributor_flags() {
        // 6.T1: set fields produce exact argv; unset omits every flag (D19/D21).
        let full = muse_acp_spec_full(
            Path::new("/w"),
            Some("muse-ember-1.0"),
            Some("high"),
            Some("on"),
        );
        assert_eq!(full.command, "muse");
        assert_eq!(
            full.args,
            vec![
                "acp".to_string(),
                "--model".to_string(),
                "muse-ember-1.0".to_string(),
                "-c".to_string(),
                "reasoning_effort=\"high\"".to_string(),
                "--contributor-mode".to_string(),
                "on".to_string()
            ]
        );
        // Effort alone (no contributor).
        let eff = muse_acp_spec_full(Path::new("/w"), None, Some("ultra"), None);
        assert_eq!(
            eff.args,
            vec![
                "acp".to_string(),
                "-c".to_string(),
                "reasoning_effort=\"ultra\"".to_string()
            ]
        );
        // Contributor alone.
        let con = muse_acp_spec_full(Path::new("/w"), None, None, Some("off"));
        assert_eq!(
            con.args,
            vec![
                "acp".to_string(),
                "--contributor-mode".to_string(),
                "off".to_string()
            ]
        );
        // Unset: bare acp only — never a daemon default.
        let unset = muse_acp_spec_full(Path::new("/w"), None, None, None);
        assert_eq!(unset.args, vec!["acp".to_string()]);
        assert_eq!(
            unset.env,
            std::collections::HashMap::from([("MUSE_NO_AUTO_UPDATE".to_string(), "1".to_string())])
        );
    }

    #[test]
    fn session_id_shape_accepts_uuid_rejects_junk() {
        assert!(is_muse_session_id("01a250e8-7311-75e2-819a-2d79935b6663"));
        assert!(!is_muse_session_id(""));
        assert!(!is_muse_session_id("last"));
        assert!(!is_muse_session_id("01a250e8-7311-75e2-819a-2d79935b666"));
        assert!(!is_muse_session_id("01a250e8_7311_75e2_819a_2d79935b6663"));
        assert!(!is_muse_session_id("zzzzz250-7311-75e2-819a-2d79935b6663"));
    }

    #[test]
    fn user_turn_markers_require_payload_type() {
        assert!(line_shows_user_turn(
            r#"{"payload_type":"top_level_turn.run_origin"}"#
        ));
        assert!(line_shows_user_turn(
            r#"{"payload_type":"runtime.user_intent.accepted"}"#
        ));
        assert!(line_shows_user_turn(
            r#"{"payload_type":"runtime.user_intent.materialized"}"#
        ));
        // Startup-only records are not turns …
        assert!(!line_shows_user_turn(
            r#"{"payload_type":"session.started"}"#
        ));
        assert!(!line_shows_user_turn(
            r#"{"payload_type":"runtime.session.metadata"}"#
        ));
        // … nor are unparseable lines or lines without the field.
        assert!(!line_shows_user_turn("not json"));
        assert!(!line_shows_user_turn(r#"{"other":1}"#));
        // The token inside user text is not a marker.
        assert!(!line_shows_user_turn(
            r#"{"payload_type":"runtime.session","text":"top_level_turn.run_origin"}"#
        ));
    }

    fn tmp() -> PathBuf {
        std::env::temp_dir().join(format!(
            "vst-muse-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        ))
    }

    #[test]
    fn validated_id_requires_started_conversation_file() {
        let uuid = "01a250e8-7311-75e2-819a-2d79935b6663";
        let root = tmp();
        let dir = root.join("2026").join("12").join("07").join(uuid);
        std::fs::create_dir_all(&dir).unwrap();

        // No file yet → None (nothing to resume).
        assert_eq!(validated_stored_id(&root, Some(uuid)), None);

        // Startup-only file → still None.
        std::fs::write(
            dir.join("session.jsonl"),
            "{\"payload_type\":\"session.started\"}\n",
        )
        .unwrap();
        assert_eq!(validated_stored_id(&root, Some(uuid)), None);

        // First user turn → the id.
        std::fs::write(
            dir.join("session.jsonl"),
            "{\"payload_type\":\"session.started\"}\n{\"payload_type\":\"top_level_turn.run_origin\"}\n",
        )
        .unwrap();
        assert_eq!(
            validated_stored_id(&root, Some(uuid)),
            Some(uuid.to_string())
        );

        // Non-uuid stored values never resolve (no guessing, no crash).
        assert_eq!(validated_stored_id(&root, Some("last")), None);
        assert_eq!(validated_stored_id(&root, None), None);
        assert_eq!(validated_stored_id(&root, Some("")), None);

        std::fs::remove_dir_all(&root).unwrap();
    }
}
