//! Antigravity CLI plugin (`agy`).
//!
//! Artifact capture: `extract_file_effects` is NOT overridden — the ACP write shapes of this
//! harness are UNMEASURED (spike C3 had no usable model/binary/adapter), so the
//! generic default stays until a fixture under `tests/fixtures/acp_writes/` is recorded.
//!
//! Terminal launch: `agy --dangerously-skip-permissions --log-file <path>` in
//! Auto-approve, or `agy --settings '{"agentMode":"","toolPermission":"strict"}'
//! --log-file <path>` in Ask; task prompt delivered inline via `-i`. The chat id
//! is captured by tailing a PER-SESSION `--log-file` for "Created/Streaming
//! conversation <id>" lines (restore commands also pass `--log-file`, so a
//! tty->json toggle always reads a fresh log).
//!
//! Rich Chat (json channel) speaks ACP to agy's own server, `agy acp` (stdio,
//! agy >= 1.6.1; see `version_floor`). The ACP `sessionId` IS agy's
//! conversation id, so the two-session-identity strategy is `identical`
//! (omp-shaped): this plugin implements `acp_session_id_is_native` and neither
//! `capture_native_chat_id` nor `supports_channel_resume`.
//!
//! Native `agy acp` facts this plugin relies on (probed live on 1.6.1):
//! - the vst L1 prompt rides `session/new` `_meta.antigravity.systemPrompt.append`
//!   (persisted with the conversation, so `session/load` keeps it);
//! - `session/set_config_option` `model` accepts agy's display names
//!   (`Gemini Helium (Medium)`, what vst saves) as well as ids, and sets the
//!   thinking level with it; an unknown name is refused with `-32602`, and the
//!   session stays on agy's own default model;
//! - Auto-approve is `agy acp --dangerously-skip-permissions`;
//! - Ask in Rich Chat is `Supported` WITH A CAVEAT (`ask_caveat`): `default`
//!   mode asks before shell commands only (Allow runs, Deny blocks), workspace
//!   file writes/edits are never gated, and a saved allow rule can still
//!   pre-approve a command. The top-level `--settings` (before `acp`) is
//!   accepted but did not make writes ask; it costs nothing, so Ask sends it.
//!   `--dangerously-skip-permissions` beats `default` mode (verified: no
//!   prompts), so a live switch cannot leave Auto: the permission switch stays
//!   `Respawn`. Terminal Ask uses `--settings` and gates everything.
//!
//! History importer: `agy`'s conversation store is an internal protobuf,
//! so [`crate::agy_import::AGY_HISTORY_IMPORTER`] delegates to `agy acp`
//! `session/load` and normalizes the replayed `session/update`s.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use tokio::fs;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::ChatIds;
use vst_types::{
    rest::modes::AccountSwitchSupport, AskSupport, Channel, NormalizedEvent, NormalizedEventKind,
    NormalizedEventProvider, PaneSnapshot, PermissionLevel, TerminalReadiness,
};

use crate::acp_connection::AcpLaunchSpec;
use crate::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use crate::chat_fork::{ForkError, ForkRequest, ForkSupport};
use crate::home::home_dir;
use crate::native_chat_id::{
    agy_conversation_modified, agy_conversation_presence, first_resumable, resume_order,
};
use crate::plugin::{
    base_event, AcpLaunch, AgentPlugin, AsyncResult, CaptureArgs, ComposePromptInput,
    ComposePromptResult, LaunchConfig, ListModelsResult, PromptDelivery, ReadySignal, RestoreArgs,
    TurnContext, TurnInput,
};

/// Parse `agy models`' stdout into the flat list of selectable model
/// strings `list_models()` returns.
///
/// Output shape (real example, verified against an authenticated `agy`):
/// ```text
/// Fetching available models...
/// gemini-3.1-pro-high	Gemini 3.1 Pro (High)
/// gemini-3.1-pro-low	Gemini 3.1 Pro (Low)
/// claude-sonnet-4-6	Claude Sonnet 4.6 (Thinking)
/// ```
/// One model per line, `<id>\t<display-name>`. The leading "Fetching..."
/// status line has no tab and is naturally dropped by requiring a
/// `split_once('\t')` to succeed — no special-casing it as a "header".
///
/// Returns the **display-name** column, not the id — `agy` accepts the
/// display name directly as `--model "<name>"` (verified), and every
/// existing caller (the stale `AGY_MODELS` const this replaces, the
/// mode-picker UI, `session/setConfigOption`) already expects that format.
/// Each line — including every Low/Medium/High reasoning-effort variant —
/// becomes its own flat entry; this deliberately does NOT group/expand
/// variants, matching how every other plugin already bakes its own variant
/// concept into flat strings (e.g. claude's `"sonnet[1m]"` vs `"sonnet"`).
pub fn parse_agy_models_output(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .map(|(_id, display_name)| display_name.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Default poll constants for chat-id capture.
pub const CHAT_ID_POLL_TIMEOUT_MS: u64 = 30_000;
pub const CHAT_ID_POLL_INTERVAL_MS: u64 = 500;

/// `~/.vibe-station/agy-logs/<sessionId>.log`
pub fn agy_log_path(session_id: &str) -> PathBuf {
    home_dir()
        .join(".vibe-station")
        .join("agy-logs")
        .join(format!("{session_id}.log"))
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Last match of `<marker><36-char-uuid>` in `content` (prefer the last
/// "Streaming" line; fall back to the last "Created" line).
fn last_conversation_id(content: &str, marker: &str) -> Option<String> {
    let mut last: Option<String> = None;
    let mut idx = 0;
    while let Some(pos) = content[idx..].find(marker) {
        let start = idx + pos + marker.len();
        if start + 36 <= content.len() {
            let candidate = &content[start..start + 36];
            if is_uuid(candidate) {
                last = Some(candidate.to_string());
            }
        }
        idx = start + 1;
    }
    last
}

/// Read the LAST conversation id from an agy `--log-file` (`parseLastConversationIdFromLog`).
pub async fn parse_last_conversation_id_from_log(log_path: &Path) -> Option<String> {
    let content = fs::read_to_string(log_path).await.ok()?;
    last_conversation_id(&content, "Streaming conversation ")
        .or_else(|| last_conversation_id(&content, "Created conversation "))
}

/// Poll the session's `--log-file` until a conversation id appears, or the
/// timeout elapses (→ `None`) — `pollLogForConversationId`.
pub async fn poll_log_for_conversation_id(
    log_path: &Path,
    timeout_ms: Option<u64>,
    interval_ms: Option<u64>,
) -> Option<String> {
    let timeout_ms = timeout_ms.unwrap_or(CHAT_ID_POLL_TIMEOUT_MS);
    let interval_ms = interval_ms.unwrap_or(CHAT_ID_POLL_INTERVAL_MS);
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        if let Some(id) = parse_last_conversation_id_from_log(log_path).await {
            return Some(id);
        }
        if std::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(std::time::Duration::from_millis(interval_ms)).await;
    }
}

/// Per-launch JSON settings overlay for Ask mode (agy Terminal and Rich Chat `agy acp`).
///
/// Pins `agentMode` to Default (`""`, overriding agy 1.6+'s Auto default and
/// any saved `agentMode: "auto"`) and `toolPermission` to `"strict"` (which
/// takes precedence over Auto/accept-edits and permissive saved modes without
/// overwriting the user's `settings.json` or clearing `permissions.deny`).
pub(crate) const AGY_ASK_SETTINGS: &str = r#"{"agentMode":"","toolPermission":"strict"}"#;

fn permission_args(permission: PermissionLevel) -> &'static [&'static str] {
    match permission {
        PermissionLevel::AutoApprove => &["--dangerously-skip-permissions"],
        PermissionLevel::Ask => &["--settings", AGY_ASK_SETTINGS],
    }
}

/// Agy plugin (stateless singleton).
pub struct AgyPlugin;

/// Create a fresh agy plugin instance (`createAgyPlugin`).
pub fn create_agy_plugin() -> AgyPlugin {
    AgyPlugin
}

impl AgentPlugin for AgyPlugin {
    fn name(&self) -> &str {
        "agy"
    }

    fn version_floor(&self) -> Option<crate::plugin::VersionFloor> {
        Some(crate::plugin::VersionFloor {
            version: crate::cli_version::Version::new(1, 6, 1),
            why: "Rich Chat needs `agy acp` session/load to honour the session cwd (1.6.1); Terminal Ask needs the per-launch settings flags (1.6.0)",
        })
    }

    /// Empty = agy's own default (a flag-less `agy` / a model-less `agy acp`
    /// session), which can never go stale the way a literal model name did.
    fn default_model(&self) -> &str {
        ""
    }

    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "agy"
    }

    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }

    fn get_launch_command(&self, cfg: &LaunchConfig) -> Vec<String> {
        let mut argv = vec!["agy".to_string()];
        argv.extend(
            permission_args(cfg.permission)
                .iter()
                .map(|s| (*s).to_string()),
        );
        if let Some(model) = &cfg.model {
            argv.push("--model".to_string());
            argv.push(model.clone());
        }
        if let Some(id) = &cfg.session.agent_chat_id {
            argv.push("--conversation".to_string());
            argv.push(id.clone());
        }
        let log_path = agy_log_path(&cfg.session.id);
        if let Some(parent) = log_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        argv.push("--log-file".to_string());
        argv.push(log_path.to_string_lossy().into_owned());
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
        if let Some(task) = &input.task_prompt {
            let combined = match &input.system_prompt {
                s if !s.is_empty() => {
                    format!("{s}\n\n{}\n{task}", crate::agy_import::USER_TASK_MARKER)
                }
                _ => task.clone(),
            };
            let combined_file = PathBuf::from(&input.system_prompt_file)
                .parent()
                .map(|p| p.join("combined_prompt.txt"))
                .unwrap_or_else(|| PathBuf::from("combined_prompt.txt"));
            let _ = std::fs::write(&combined_file, combined);
            let mut shell_line = match input.launch_cfg.permission {
                PermissionLevel::AutoApprove => "agy --dangerously-skip-permissions".to_string(),
                PermissionLevel::Ask => format!("agy --settings {}", sq(AGY_ASK_SETTINGS)),
            };
            if let Some(model) = &input.launch_cfg.model {
                shell_line.push_str(&format!(" --model {}", sq(model)));
            }
            if let Some(id) = &input.launch_cfg.session.agent_chat_id {
                shell_line.push_str(&format!(" --conversation {}", sq(id)));
            }
            let log_path = agy_log_path(&input.session_id);
            if let Some(parent) = log_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            shell_line.push_str(&format!(" --log-file {}", sq(&log_path.to_string_lossy())));
            shell_line.push_str(&format!(
                " -i \"$(cat {})\"",
                sq(&combined_file.to_string_lossy())
            ));
            return ComposePromptResult {
                use_shell: true,
                shell_line: Some(shell_line),
                ..Default::default()
            };
        }
        ComposePromptResult::default()
    }

    fn default_channel(&self) -> Channel {
        Channel::Tmux
    }

    fn capture_chat_id(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        let path = agy_log_path(&args.session.id);
        Box::pin(async move { poll_log_for_conversation_id(&path, None, None).await })
    }

    fn refresh_chat_id_on_toggle(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        let path = agy_log_path(&args.session.id);
        Box::pin(async move { parse_last_conversation_id_from_log(&path).await })
    }

    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        // Mirrors opencode.rs's list_models(): shell out to the CLI's own
        // "list models" command instead of a hardcoded, inevitably-stale
        // const (that's exactly what this replaced — `AGY_MODELS` still
        // listed "Gemini 3.5 Flash", which current `agy models` no longer
        // returns at all).
        Box::pin(async move {
            match tokio::time::timeout(
                std::time::Duration::from_secs(15),
                // `resolve_agy_binary()`, not a bare "agy" — every other agy
                // spawn path (get_launch_command, get_restore_command,
                // compose_launch_prompt) honors AGY_BIN, a documented
                // dev-sandbox override (docker-compose.dev.yml); a bare PATH
                // lookup here would fail with a misleading "check that the
                // CLI is installed" error whenever AGY_BIN points somewhere
                // not on PATH.
                tokio::process::Command::new(resolve_agy_binary())
                    .arg("models")
                    .output(),
            )
            .await
            {
                Ok(Ok(output)) if output.status.success() => {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    let models = parse_agy_models_output(&stdout);
                    ListModelsResult {
                        models,
                        error: None,
                    }
                }
                Ok(Ok(output)) => {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    eprintln!(
                        "[cli-models] agy fetch failed: status={} stderr={}",
                        output.status,
                        stderr.trim()
                    );
                    ListModelsResult {
                        models: vec![],
                        error: Some(
                            "Failed to fetch models from CLI. Check that the CLI is installed and authenticated."
                                .to_string(),
                        ),
                    }
                }
                Ok(Err(err)) => {
                    eprintln!("[cli-models] agy fetch failed to spawn: {err}");
                    ListModelsResult {
                        models: vec![],
                        error: Some(
                            "Failed to fetch models from CLI. Check that the CLI is installed and authenticated."
                                .to_string(),
                        ),
                    }
                }
                Err(_timeout) => {
                    eprintln!("[cli-models] agy fetch timed out after 15s");
                    ListModelsResult {
                        models: vec![],
                        error: Some(
                            "Failed to fetch models from CLI. Check that the CLI is installed and authenticated."
                                .to_string(),
                        ),
                    }
                }
            }
        })
    }

    fn native_history_importer(
        &self,
    ) -> Option<&'static dyn crate::native_history_importer::NativeHistoryImporter> {
        Some(&crate::agy_import::AGY_HISTORY_IMPORTER)
    }

    fn supports_json(&self) -> bool {
        true
    }

    /// agy's ACP `sessionId` is its conversation id (the `identical` strategy),
    /// so a stale stored `acp_session_id` may be dropped after a tty->json
    /// toggle refreshes `agent_chat_id`.
    fn acp_session_id_is_native(&self) -> bool {
        true
    }

    fn supports_acp(&self) -> bool {
        true
    }

    fn get_limits(&self) -> AsyncResult<vst_types::LimitsResult> {
        // Same as before accounts: the probe under the daemon's own login.
        self.get_limits_with_env(BTreeMap::new())
    }

    fn get_limits_with_env(
        &self,
        env: BTreeMap<String, String>,
    ) -> AsyncResult<vst_types::LimitsResult> {
        Box::pin(crate::agy_limits::probe_agy_limits(env))
    }

    // ---- accounts: agy is the one harness that ships WITHOUT them (V9) ----
    // `account_env` must never shadow `HOME`: that would hide `~/.ssh`,
    // `~/.gitconfig` and the toolchains from the agent. The default (empty) is
    // the whole answer, so `supports_accounts` stays false.

    fn accounts_unsupported_reason(&self) -> Option<&'static str> {
        crate::agy_accounts::accounts_unsupported_reason()
    }

    fn account_switch_support(&self) -> AccountSwitchSupport {
        AccountSwitchSupport::None
    }

    /// Resumes THIS session's own conversation: the stored chat id or the last
    /// id its per-session `--log-file` recorded (follows a new conversation
    /// started inside the pane), in the shared `resume_order` (stored first,
    /// unless the logged conversation is newer), whichever agy still has on
    /// disk. Neither ⇒ a fresh launch.
    ///
    /// Never the cwd-keyed `last_conversations.json` "latest": it is shared by
    /// every agy session in the worktree (a sibling's conversation) and only
    /// written on a graceful `/quit`.
    fn get_restore_command(&self, args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        let known = args.session.agent_chat_id.clone();
        let model = args.model.map(|m| m.to_string());
        let session_id = args.session.id.clone();
        let permission = args.permission;
        let log_path = agy_log_path(&args.session.id);
        Box::pin(async move {
            let recorded = parse_last_conversation_id_from_log(&log_path).await;
            // The shared `resume_order` (see there): Rich Chat moves the stored
            // id (agy's ACP id is native), so the log of an earlier terminal run
            // can be stale; a new conversation inside the pane only reaches the
            // log. Newer conversation wins when both exist.
            let mut mtimes = Vec::new();
            for id in [known.as_deref(), recorded.as_deref()]
                .into_iter()
                .flatten()
            {
                mtimes.push((id.to_string(), agy_conversation_modified(id).await));
            }
            let order = resume_order(known.as_deref(), recorded.as_deref(), |id| {
                mtimes.iter().find(|(m, _)| m == id).and_then(|(_, t)| *t)
            });
            let resolution =
                first_resumable(
                    order,
                    |id| async move { agy_conversation_presence(&id).await },
                )
                .await;
            resolution.log_fresh_launch("agy", &session_id);
            let id = resolution.id?;
            let mut argv = vec!["agy".to_string(), "--conversation".to_string(), id];
            argv.extend(permission_args(permission).iter().map(|s| (*s).to_string()));
            if let Some(model) = model {
                argv.push("--model".to_string());
                argv.push(model);
            }
            if let Some(parent) = log_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            argv.push("--log-file".to_string());
            argv.push(log_path.to_string_lossy().into_owned());
            Some(argv)
        })
    }

    fn ask_support(&self, channel: Channel) -> AskSupport {
        match channel {
            Channel::Tmux => AskSupport::Supported,
            Channel::Json => AskSupport::Supported,
            Channel::Pty => AskSupport::Unsupported {
                reason: "agy in a plain PTY can't ask for approval.",
            },
        }
    }

    fn ask_caveat(&self, channel: Channel) -> Option<&'static str> {
        (channel == Channel::Json).then_some(AGY_RICH_CHAT_ASK_CAVEAT)
    }

    fn terminal_readiness(&self, pane: &PaneSnapshot) -> TerminalReadiness {
        agy_terminal_readiness(pane)
    }

    /// `session/new` / `session/load` `_meta`: the vst L1 prompt as agy's
    /// `systemPrompt.append`. Read per establish round; no file or an empty one
    /// sends no `_meta`.
    fn acp_session_meta(
        &self,
        _model: &str,
        system_prompt_file: &Path,
    ) -> AsyncResult<Option<serde_json::Value>> {
        let file = system_prompt_file.to_path_buf();
        Box::pin(async move {
            let sys = fs::read_to_string(&file).await.ok()?;
            agy_system_prompt_meta(&sys)
        })
    }

    /// The saved model (agy display name, or an id) goes through the native
    /// `model` config option, which also sets the thinking level.
    fn acp_initial_config_option(&self, model: &str) -> Option<(String, String)> {
        (!model.is_empty()).then(|| ("model".to_string(), model.to_string()))
    }

    /// An unknown model name is refused every time (`-32602`): never respawn
    /// to retry it.
    fn acp_model_refusal_is_final(&self) -> bool {
        true
    }

    fn acp_launch(&self, ctx: &TurnContext) -> Option<AcpLaunch> {
        Some(agy_launch(ctx))
    }

    fn fork_support(&self) -> ForkSupport {
        ForkSupport::AtTurn
    }

    fn fork_chat(&self, req: ForkRequest) -> AsyncResult<Result<ChatIds, ForkError>> {
        Box::pin(crate::chat_fork::acp_air::fork(req))
    }

    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let params = RunTurnAcpParams {
            provider: NormalizedEventProvider::Agy,
            launch: agy_launch(&ctx),
            // `identical`: the ACP session id is agy's conversation id.
            first_turn_session_init: Some(Arc::new(|ctx, acp_id| {
                let mut ev = base_event(
                    &ctx.session.id,
                    NormalizedEventProvider::Agy,
                    NormalizedEventKind::SessionInit,
                );
                ev.agent_chat_id = Some(acp_id.to_string());
                ev
            })),
            // The system prompt is not part of the prompt text: it rides
            // `session/new` `_meta` (see `acp_session_meta`).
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

fn agy_launch(ctx: &TurnContext) -> AcpLaunch {
    AcpLaunch {
        spec: agy_acp_launch_spec(&ctx.cwd, ctx.permission),
        enrich: None,
    }
}

/// Runtime approval detector for `agy`'s TUI (`AgentPlugin::terminal_readiness`).
///
/// Only reports `AwaitingApproval` or `Unknown` (never `Ready`: scheduled
/// terminal delivery is not enabled for `agy`). Active tool approval and
/// workspace-trust prompts always render an `↑/↓ Navigate · …` hint line
/// immediately above the single bottom status line, with the live choice list
/// directly above it (after the last full-width `─` rule, if any). Idle and
/// working panes render the input box (`────` / `>` / `────`) immediately above
/// the status line, so transcript text quoting an approval prompt can never
/// false-trigger it.
fn agy_terminal_readiness(pane: &PaneSnapshot) -> TerminalReadiness {
    let non_empty: Vec<&str> = pane
        .text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if non_empty.len() < 4 {
        return TerminalReadiness::Unknown;
    }
    let hint = non_empty[non_empty.len() - 2];
    if !hint.starts_with("↑/↓ Navigate · ") {
        return TerminalReadiness::Unknown;
    }
    let is_rule = |line: &str| line.chars().count() >= 20 && line.chars().all(|c| c == '─');
    let body_end = non_empty.len() - 2;
    let body_start = non_empty[..body_end]
        .iter()
        .rposition(|l| is_rule(l))
        .map_or(0, |i| i + 1);
    let body = &non_empty[body_start..body_end];

    fn strip_cursor(l: &str) -> &str {
        l.trim_start_matches('>').trim_start()
    }
    let has_yes = body
        .iter()
        .any(|l| strip_cursor(l).starts_with("1. Yes,") || strip_cursor(l).starts_with("1. Allow"));
    let has_no = body
        .iter()
        .any(|l| strip_cursor(l).starts_with("2. No,") || strip_cursor(l).starts_with("2. Deny"));
    if has_yes && has_no {
        return TerminalReadiness::AwaitingApproval;
    }

    if hint == "↑/↓ Navigate · enter Confirm" {
        let has_trust_q = body
            .iter()
            .any(|l| l.contains("Do you trust the contents of this project?"));
        let has_trust_yes = body
            .iter()
            .any(|l| strip_cursor(l) == "Yes, I trust this folder");
        if has_trust_q && has_trust_yes {
            return TerminalReadiness::AwaitingApproval;
        }
    }

    TerminalReadiness::Unknown
}

/// What Rich Chat Ask does NOT cover, shown to the user wherever Ask is chosen.
const AGY_RICH_CHAT_ASK_CAVEAT: &str = "agy asks before shell commands only. File writes and edits run without asking, and commands you already allowed in your agy settings also run without asking.";

/// Resolve the user's own `agy` binary (`AGY_BIN`, default `agy`). Used by
/// `list_models` and the Rich Chat launch.
pub(crate) fn resolve_agy_binary() -> String {
    std::env::var("AGY_BIN").unwrap_or_else(|_| "agy".to_string())
}

/// `_meta` for `session/new` / `session/load`: agy appends this to its own
/// system prompt. `None` for an empty prompt.
pub(crate) fn agy_system_prompt_meta(system_prompt: &str) -> Option<serde_json::Value> {
    (!system_prompt.trim().is_empty()).then(
        || serde_json::json!({ "antigravity": { "systemPrompt": { "append": system_prompt } } }),
    )
}

/// Launch spec for Rich Chat: the user's own `agy acp` over stdio. Auto-approve
/// adds `--dangerously-skip-permissions` (after `acp`); Ask puts the strict
/// `--settings` BEFORE the subcommand (`acp` itself rejects it). The model is
/// set over ACP, not by flag (see `acp_initial_config_option`).
pub(crate) fn agy_acp_launch_spec(cwd: &Path, permission: PermissionLevel) -> AcpLaunchSpec {
    let args: Vec<String> = if permission == PermissionLevel::AutoApprove {
        vec!["acp".into(), "--dangerously-skip-permissions".into()]
    } else {
        vec!["--settings".into(), AGY_ASK_SETTINGS.into(), "acp".into()]
    };
    AcpLaunchSpec {
        command: resolve_agy_binary(),
        args,
        cwd: cwd.to_path_buf(),
        env: HashMap::new(),
        // Never let connect/initialize hang indefinitely.
        initialize_timeout_ms: Some(20_000),
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: Some(12 * 60 * 60 * 1000),
    }
}

/// Shell-quote a string (escapes embedded `'`) — see [`vst_proc::sq`]. A
/// local unescaped `'{s}'` here once broke any task prompt containing an
/// apostrophe (`sh -lc` syntax error → pane dies instantly → `exited`).
use vst_proc::sq;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_channel_is_tmux() {
        assert_eq!(AgyPlugin.default_channel(), Channel::Tmux);
    }

    #[test]
    fn launch_spec_runs_native_acp() {
        let spec = agy_acp_launch_spec(Path::new("/w"), PermissionLevel::AutoApprove);
        assert_eq!(spec.args, vec!["acp", "--dangerously-skip-permissions"]);
        assert!(spec.env.is_empty());
        assert_eq!(spec.cwd, PathBuf::from("/w"));
        assert_eq!(spec.initialize_timeout_ms, Some(20_000));
        assert_eq!(spec.prompt_timeout_ms, None);
        assert_eq!(spec.open_tool_idle_timeout_ms, Some(12 * 60 * 60 * 1000));
    }

    #[test]
    fn launch_spec_omits_skip_flag_in_ask() {
        let spec = agy_acp_launch_spec(Path::new("/w"), PermissionLevel::Ask);
        assert_eq!(
            spec.args,
            vec![
                "--settings",
                r#"{"agentMode":"","toolPermission":"strict"}"#,
                "acp"
            ]
        );
        assert!(!spec.args.iter().any(|a| a.contains("skip-permissions")));
    }

    #[test]
    fn system_prompt_meta_shape() {
        assert_eq!(
            agy_system_prompt_meta("be brief"),
            Some(serde_json::json!({"antigravity":{"systemPrompt":{"append":"be brief"}}}))
        );
        assert_eq!(agy_system_prompt_meta("  \n"), None);
    }

    #[test]
    fn model_goes_through_the_native_config_option() {
        let p = AgyPlugin;
        assert_eq!(
            p.acp_initial_config_option("Gemini Helium (Medium)"),
            Some(("model".to_string(), "Gemini Helium (Medium)".to_string()))
        );
        assert_eq!(p.acp_initial_config_option(""), None);
        assert!(p.acp_model_refusal_is_final());
        assert_eq!(p.default_model(), "");
    }

    #[test]
    fn rich_chat_ask_is_supported_with_a_caveat() {
        assert_eq!(AgyPlugin.ask_support(Channel::Json), AskSupport::Supported);
        assert_eq!(AgyPlugin.ask_support(Channel::Tmux), AskSupport::Supported);
        let caveat = AgyPlugin.ask_caveat(Channel::Json).expect("json caveat");
        assert!(caveat.contains("shell commands only"));
        // Terminal gates everything: no caveat there.
        assert_eq!(AgyPlugin.ask_caveat(Channel::Tmux), None);
        // `default` mode does not beat the skip flag, so no live switch.
        assert_eq!(
            AgyPlugin.permission_switch(),
            crate::plugin::PermissionSwitch::Respawn
        );
    }
}
