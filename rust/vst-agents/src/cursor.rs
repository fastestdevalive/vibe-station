//! Cursor agent plugin — ports `agent-plugins/cursor.ts`.
//!
//! Artifact capture: `extract_file_effects` is NOT overridden — the ACP write shapes of this
//! harness are UNMEASURED (spike C3 had no usable model/binary/adapter), so the
//! generic default stays until a fixture under `tests/fixtures/acp_writes/` is recorded.
//!
//! Delivery: inline (system + task prompts baked into the launch command).
//! Ready signal: no sentinel, 8s fallback. `unavailable` two-session-identity
//! strategy: implements `capture_native_chat_id` (stored id only — no bridge) AND
//! `supports_json_to_terminal_resume() -> false`.
//!
//! No history importer: the cursor native store is not yet parsed (deferred
//! harness work) — see `.vibekit/feature-plans/pending/omp-history-import`.

use std::collections::BTreeMap;
use std::path::PathBuf;

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use serde_json::Value;
use tokio::fs;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::{
    rest::modes::AccountSwitchSupport, AccountHandover, AccountIdentity, AccountLinkMeta,
    AskSupport, Channel, HandoverArgs, NormalizedEvent, NormalizedEventKind,
    NormalizedEventProvider, PaneSnapshot, ResolvedAccount, Role, SharedEntries, TerminalReadiness,
    ToolResult, UsageInfo,
};

use crate::acp_connection::AcpLaunchSpec;
use crate::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use crate::native_chat_id::{cursor_chat_presence, first_resumable};
use crate::plugin::{
    base_event, AcpLaunch, AgentPlugin, AsyncResult, CaptureArgs, CaptureNativeChatIdArgs,
    ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult, PromptDelivery,
    ReadySignal, RestoreArgs, TurnContext, TurnInput,
};

/// Shell-quote a string (escapes embedded `'`) — see [`vst_proc::sq`]. A
/// local unescaped `'{s}'` here once broke any task prompt containing an
/// apostrophe (`sh -lc` syntax error → pane dies instantly → `exited`).
use vst_proc::sq;

fn num(v: &Value) -> i64 {
    v.as_i64().unwrap_or(0)
}

/// Map ONE cursor-agent `stream-json` line into zero or more
/// [`NormalizedEvent`]s — `parseCursorStreamLine` in `cursor.ts`. Malformed
/// lines are skipped (tolerated), never fatal.
pub fn parse_cursor_stream_line(line: &str, session_id: &str) -> Vec<NormalizedEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return vec![];
    }
    let parsed: Result<Value, _> = serde_json::from_str(trimmed);
    let msg = match parsed {
        Ok(v) if v.is_object() => v,
        _ => return vec![],
    };
    let event =
        |kind: NormalizedEventKind| base_event(session_id, NormalizedEventProvider::Cursor, kind);

    let Some(type_s) = msg.get("type").and_then(|t| t.as_str()) else {
        return vec![];
    };
    let subtype = msg.get("subtype").and_then(|t| t.as_str());
    let mut events: Vec<NormalizedEvent> = Vec::new();

    if type_s == "system" && subtype == Some("init") {
        let mut ev = event(NormalizedEventKind::SessionInit);
        ev.model = msg
            .get("model")
            .and_then(|m| m.as_str())
            .map(str::to_string);
        ev.agent_chat_id = msg
            .get("session_id")
            .and_then(|m| m.as_str())
            .map(str::to_string);
        events.push(ev);
        return events;
    }

    // Suppress the CLI's user echo.
    if type_s == "user" {
        return vec![];
    }

    if type_s == "assistant" {
        let content = msg
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_array());
        if let Some(blocks) = content {
            for block in blocks {
                let Some(bt) = block.get("type").and_then(|t| t.as_str()) else {
                    continue;
                };
                if bt == "text" {
                    if let Some(text) = block.get("text").and_then(|t| t.as_str()) {
                        let mut ev = event(NormalizedEventKind::Text);
                        ev.role = Some(Role::Assistant);
                        ev.text = Some(text.to_string());
                        events.push(ev);
                    }
                } else if bt == "thinking" {
                    if let Some(text) = block.get("thinking").and_then(|t| t.as_str()) {
                        let mut ev = event(NormalizedEventKind::Thinking);
                        ev.role = Some(Role::Assistant);
                        ev.text = Some(text.to_string());
                        events.push(ev);
                    }
                } else if bt == "tool_use" {
                    let mut ev = event(NormalizedEventKind::ToolUse);
                    ev.role = Some(Role::Assistant);
                    ev.tool_name = block
                        .get("name")
                        .and_then(|n| n.as_str())
                        .map(str::to_string);
                    ev.tool_id = block.get("id").and_then(|n| n.as_str()).map(str::to_string);
                    ev.tool_input = block.get("input").cloned();
                    events.push(ev);
                }
            }
        }
        return events;
    }

    if type_s == "thinking" {
        let text = msg
            .get("text")
            .and_then(|t| t.as_str())
            .or_else(|| msg.get("delta").and_then(|t| t.as_str()))
            .or_else(|| msg.get("thinking").and_then(|t| t.as_str()));
        if let Some(text) = text {
            let mut ev = event(NormalizedEventKind::Thinking);
            ev.role = Some(Role::Assistant);
            ev.text = Some(text.to_string());
            events.push(ev);
        }
        return events;
    }

    if type_s == "tool_call" {
        let call_id = msg.get("call_id").and_then(|c| c.as_str());
        let tool_call = msg
            .get("tool_call")
            .cloned()
            .unwrap_or(Value::Object(Default::default()));
        let keys: Vec<String> = tool_call
            .as_object()
            .map(|o| o.keys().cloned().collect())
            .unwrap_or_default();
        let tool_name = keys
            .iter()
            .find(|k| k.ends_with("ToolCall"))
            .or_else(|| keys.first())
            .cloned();
        let payload = tool_name
            .as_ref()
            .and_then(|n| tool_call.get(n))
            .cloned()
            .unwrap_or(Value::Object(Default::default()));
        match subtype {
            Some("started") => {
                let mut ev = event(NormalizedEventKind::ToolUse);
                ev.role = Some(Role::Assistant);
                ev.tool_name = tool_name;
                ev.tool_id = call_id.map(str::to_string);
                ev.tool_input = payload.get("args").cloned();
                events.push(ev);
            }
            Some("completed") => {
                let raw_result = payload.get("result").or_else(|| msg.get("result")).cloned();
                let mut is_error = false;
                let mut detail = raw_result.clone();
                if let Some(Value::Object(r)) = raw_result {
                    if r.contains_key("failure") {
                        is_error = true;
                        detail = r.get("failure").cloned();
                    } else if r.contains_key("success") {
                        detail = r.get("success").cloned();
                    }
                }
                let content_str = match &detail {
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(other) => Some(other.to_string()),
                    None => None,
                };
                let mut ev = event(NormalizedEventKind::ToolResult);
                ev.tool_id = call_id.map(str::to_string);
                ev.tool_result = Some(ToolResult {
                    content: content_str,
                    is_error: Some(is_error),
                });
                events.push(ev);
            }
            _ => {}
        }
        return events;
    }

    if type_s == "result" {
        let usage_raw = msg
            .get("usage")
            .cloned()
            .unwrap_or(Value::Object(Default::default()));
        let input_tokens = usage_raw
            .get("inputTokens")
            .or_else(|| usage_raw.get("input_tokens"))
            .map(num)
            .unwrap_or(0);
        let output_tokens = usage_raw
            .get("outputTokens")
            .or_else(|| usage_raw.get("output_tokens"))
            .map(num)
            .unwrap_or(0);
        let cache_read_tokens = usage_raw
            .get("cacheReadTokens")
            .or_else(|| usage_raw.get("cache_read_input_tokens"))
            .map(num)
            .unwrap_or(0);
        let cache_create_tokens = usage_raw
            .get("cacheWriteTokens")
            .or_else(|| usage_raw.get("cache_creation_input_tokens"))
            .map(num)
            .unwrap_or(0);
        let model = msg
            .get("model")
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .to_string();
        let usage = UsageInfo {
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_create_tokens,
            total_tokens: input_tokens + output_tokens + cache_read_tokens + cache_create_tokens,
            cost_usd: msg.get("total_cost_usd").and_then(|c| c.as_f64()),
            model: model.clone(),
            ..Default::default()
        };
        let mut usage_ev = event(NormalizedEventKind::Usage);
        if !model.is_empty() {
            usage_ev.model = Some(model.clone());
        }
        usage_ev.usage = Some(usage.clone());
        events.push(usage_ev);

        let mut result_ev = event(NormalizedEventKind::Result);
        if !model.is_empty() {
            result_ev.model = Some(model.clone());
        }
        result_ev.usage = Some(usage.clone());
        if subtype == Some("error") {
            if let Some(text) = msg.get("result").and_then(|r| r.as_str()) {
                result_ev.text = Some(text.to_string());
            }
        }
        events.push(result_ev);

        if subtype == Some("error") {
            let err_text = msg
                .get("result")
                .and_then(|r| r.as_str())
                .or_else(|| msg.get("error").and_then(|e| e.as_str()))
                .unwrap_or("turn failed");
            let mut err_ev = event(NormalizedEventKind::Error);
            err_ev.text = Some(err_text.to_string());
            events.push(err_ev);
        }
        return events;
    }

    vec![]
}

/// The `/vst` custom slash-command template for `.cursor/commands/vst.md`
/// (NO `$ARGUMENTS` placeholder — Cursor appends trailing text, not substitutes).
const VST_COMMAND: &str = r#"The user just ran `/vst`, optionally followed by more text appended
right after this instruction (that trailing text, if any, follows below).
Read whatever follows and map it to exactly one `vst` CLI command below,
then run it as a shell command. Do not improvise flags beyond these:

- Nothing after `/vst`, or just `start-fresh` -> `vst agent start-fresh $VST_SESSION`
- `start-fresh --carry summary` -> see "Important — a summary on yourself writes its own file" below
- `start-fresh --carry transcript` -> `vst agent start-fresh $VST_SESSION --carry=transcript`
- `start-fresh` followed by other text -> `vst agent start-fresh $VST_SESSION --prompt "<that text>"`
- `switch <mode>` -> `vst agent switch $VST_SESSION --mode "<mode>" --carry=summary` (see the summary note below)
- `switch <mode> --carry transcript` -> `vst agent switch $VST_SESSION --mode "<mode>" --carry=transcript`
- `handoff` -> `vst agent handoff $VST_SESSION`
- `rename <name>` -> `vst agent rename $VST_SESSION "<name>"`
- `rename --worktree <name>` -> `vst worktree rename $VST_WORKTREE "<name>"`

Important — a summary on yourself writes its own file:
Do NOT ask the daemon for a summary (`--carry=summary` without a file) on the
session you are running inside: you are blocked on this shell command, so the
daemon could never paste the summary instruction into your pane and wait for a
reply. Instead: BEFORE running the command, write a concise summary of the
current state, remaining work, and anything the next session should know to any
file of your own choosing, using a normal file-write tool call (not a shell
command). Then run `vst agent start-fresh $VST_SESSION --carry=summary
--summary-file <path>` (or `vst agent switch $VST_SESSION --mode "<mode>"
--carry=summary --summary-file <path>`). `--carry=transcript` needs no file: the
daemon exports the chat itself.

Important — `--worktree` requires a worktree session:
`$VST_WORKTREE` is only set when this session belongs to a worktree; direct
(non-worktree) sessions never have it. Before running the `rename --worktree`
command, check whether `$VST_WORKTREE` is actually set and non-empty. If it
is NOT set, do not run the command — instead tell the user: "This session
isn't part of a worktree, so there's no worktree to rename."

Important — `start-fresh` and `switch` end this session:
Any `start-fresh` or `switch` tears down the CURRENT session process as part of
running the command — this turn effectively never completes from the user's
point of view. Before running one, tell the user something like "Starting a
fresh session now — you'll see it appear." Then run the command as your last
action. Do not continue the conversation afterward as if nothing happened.

`handoff` and `rename` do not end the session — after running those, report
the CLI's output back to the user normally.
"#;

/// Cursor agent plugin (stateless singleton).
pub struct CursorPlugin;

/// Create a fresh cursor plugin instance (`createCursorPlugin`).
pub fn create_cursor_plugin() -> CursorPlugin {
    CursorPlugin
}

impl AgentPlugin for CursorPlugin {
    fn name(&self) -> &str {
        "cursor"
    }

    fn binary_name(&self) -> &str {
        "cursor-agent"
    }

    fn default_model(&self) -> &str {
        "auto"
    }

    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "cursor"
    }

    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }

    fn get_launch_command(&self, cfg: &LaunchConfig) -> Vec<String> {
        let wt_path = cfg.ctx.cwd.to_string_lossy().into_owned();
        let mut argv = vec!["cursor-agent".to_string()];
        if let Some(id) = &cfg.session.agent_chat_id {
            argv.push("--resume".to_string());
            argv.push(id.clone());
        }
        if let Some(model) = &cfg.model {
            argv.push("--model".to_string());
            argv.push(model.clone());
        }
        argv.push("--workspace".to_string());
        argv.push(wt_path);
        argv.push("--force".to_string());
        argv.push("--sandbox".to_string());
        argv.push("disabled".to_string());
        argv.push("--approve-mcps".to_string());
        argv
    }

    fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: None,
            fallback_ms: 8_000,
        }
    }

    fn compose_launch_prompt(&self, input: ComposePromptInput) -> ComposePromptResult {
        let wt_path = input.launch_cfg.ctx.cwd.to_string_lossy().into_owned();
        let mut stdin_content = format!("cat {}", sq(&input.system_prompt_file));
        if let Some(task) = &input.task_prompt {
            stdin_content.push_str(&format!("; printf '\\n\\n'; printf %s {}", sq(task)));
        }
        let mut parts: Vec<String> = vec!["cursor-agent".to_string()];
        if let Some(id) = &input.launch_cfg.session.agent_chat_id {
            parts.push(format!("--resume {id}"));
        }
        if let Some(model) = &input.launch_cfg.model {
            parts.push(format!("--model {}", sq(model)));
        }
        parts.push(format!("--workspace {}", sq(&wt_path)));
        parts.push("--force".to_string());
        parts.push("--sandbox disabled".to_string());
        parts.push("--approve-mcps".to_string());
        parts.push(format!("-- \"$({stdin_content})\""));
        ComposePromptResult {
            use_shell: true,
            shell_line: Some(parts.join(" ")),
            ..Default::default()
        }
    }

    fn default_channel(&self) -> Channel {
        Channel::Json
    }

    fn setup_workspace_hooks(&self, workspace_path: &str) -> AsyncResult<()> {
        let root = PathBuf::from(workspace_path);
        Box::pin(async move {
            let commands_dir = root.join(".cursor").join("commands");
            let _ = fs::create_dir_all(&commands_dir).await;
            let vst_command_path = commands_dir.join("vst.md");
            let existing = fs::read_to_string(&vst_command_path)
                .await
                .unwrap_or_default();
            if existing != VST_COMMAND {
                let _ = fs::write(&vst_command_path, VST_COMMAND).await;
            }
            let _ = ensure_gitignore_entry(root.join(".gitignore"), ".cursor/").await;
        })
    }

    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        // cursor's TS `listModels` shells out to `cursor-agent --list-models`;
        // per this part's "no live process" rule that call is not made here,
        // and no 04a test exercises it — return the offline failure shape.
        Box::pin(async move {
            ListModelsResult {
                models: vec![],
                error: Some(
                    "Failed to fetch models from CLI. Check that the CLI is installed and authenticated."
                        .to_string(),
                ),
            }
        })
    }

    fn provide_chat_id(&self, _args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        // cursor's TS `provideChatId` runs `cursor-agent create-chat`; per the
        // "no live process" rule it is not spawned here (no 04a test covers it).
        Box::pin(async { None })
    }

    /// Resumes THIS session's stored chat id when cursor still has that chat.
    /// No stored id, or a chat that is gone ⇒ a fresh launch.
    ///
    /// Never "the newest chat in the workspace": that is whichever sibling
    /// agent in the worktree wrote last. cursor has no hook / per-session log
    /// to recover its own id from, so there is nothing else to prefer.
    fn get_restore_command(&self, args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        let chat_id = args.session.agent_chat_id.clone();
        let session_id = args.session.id.clone();
        let cwd = args.cwd.to_string();
        let model = args.model.map(|m| m.to_string());
        Box::pin(async move {
            let resolution =
                first_resumable(chat_id, |id| async move { cursor_chat_presence(&id).await }).await;
            resolution.log_fresh_launch("cursor", &session_id);
            let chat_id = resolution.id?;
            let mut argv = vec!["cursor-agent".to_string(), "--resume".to_string(), chat_id];
            if let Some(model) = model {
                argv.push("--model".to_string());
                argv.push(model);
            }
            argv.push("--workspace".to_string());
            argv.push(cwd);
            argv.push("--force".to_string());
            argv.push("--sandbox".to_string());
            argv.push("disabled".to_string());
            argv.push("--approve-mcps".to_string());
            Some(argv)
        })
    }

    fn supports_json(&self) -> bool {
        true
    }

    fn supports_acp(&self) -> bool {
        true
    }

    /// Ask is Unsupported on every channel because Cursor never asks before a
    /// file edit. Verified live on `cursor-agent` 2026.12.15 (TUI and
    /// `cursor-agent acp`): a shell command asks (`Run this command?` /
    /// `session/request_permission`), but the `Write` tool runs with no prompt
    /// even when the shell was denied, and a hook's `preToolUse` `ask` is
    /// ignored (only `deny` is enforced). Gating shell alone would be a false
    /// "Ask". See `docs/AGENT-PERMISSIONS-STATUS.md`.
    fn ask_support(&self, _channel: Channel) -> AskSupport {
        AskSupport::Unsupported {
            reason:
                "Cursor can't ask before editing files, so Ask would only cover shell commands.",
        }
    }

    fn terminal_readiness(&self, pane: &PaneSnapshot) -> TerminalReadiness {
        cursor_terminal_readiness(pane)
    }

    fn supports_json_to_terminal_resume(&self) -> bool {
        false
    }

    // ---- accounts (facts live in `cursor_accounts.rs`, V6 unverified) ----

    fn supports_accounts(&self) -> bool {
        true
    }

    fn account_env(&self, acct: &ResolvedAccount) -> BTreeMap<String, String> {
        crate::cursor_accounts::account_env(acct)
    }

    fn account_api_key_env(&self) -> Option<&'static str> {
        crate::cursor_accounts::account_api_key_env()
    }

    fn account_login_command(&self, acct: &ResolvedAccount) -> Option<Vec<String>> {
        crate::cursor_accounts::account_login_command(acct)
    }

    fn account_identity_command(&self, acct: &ResolvedAccount) -> Option<Vec<String>> {
        crate::cursor_accounts::account_identity_command(acct)
    }

    fn parse_account_identity(&self, stdout: &str, exit_ok: bool) -> AccountIdentity {
        crate::cursor_accounts::parse_account_identity(stdout, exit_ok)
    }

    fn account_shared_entries(&self) -> Option<SharedEntries> {
        crate::cursor_accounts::account_shared_entries()
    }

    fn account_link_meta(&self) -> AccountLinkMeta {
        crate::cursor_accounts::account_link_meta()
    }

    fn account_folder_looks_valid(&self, names: &[String]) -> bool {
        crate::cursor_accounts::account_folder_looks_valid(names)
    }

    fn account_session_handover(&self, args: &HandoverArgs<'_>) -> AccountHandover {
        crate::cursor_accounts::account_session_handover(args)
    }

    fn account_switch_support(&self) -> AccountSwitchSupport {
        AccountSwitchSupport::Transcript
    }

    /// `unavailable` strategy: cursor's ACP session lives in a separate store
    /// (`~/.cursor/acp-sessions`) with no bridge to the id `--resume` reads,
    /// so there is no native id to recover — only an already-stored one is
    /// returned. Deliberately NOT "the newest chat in the workspace": that is
    /// whichever sibling agent wrote last, and a json→tty toggle would then
    /// resume someone else's conversation (`supports_channel_resume` is
    /// `false`, so a fresh terminal conversation is the expected outcome).
    fn capture_native_chat_id(
        &self,
        args: CaptureNativeChatIdArgs<'_>,
    ) -> AsyncResult<Option<String>> {
        let known = args.session.agent_chat_id.clone();
        Box::pin(async move { known.filter(|id| !id.is_empty()) })
    }

    fn acp_launch(&self, ctx: &TurnContext) -> Option<AcpLaunch> {
        Some(cursor_launch(ctx))
    }

    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let params = RunTurnAcpParams {
            provider: NormalizedEventProvider::Cursor,
            launch: cursor_launch(&ctx),
            // cursor spike (3.0a): Option B — the ACP session id does NOT
            // reliably round-trip through the raw CLI's own `--resume`, so we
            // do NOT surface it as `agentChatId`. None = no session_init.
            first_turn_session_init: None,
            // cursor prepends the system prompt to the message on the first
            // turn (a single text block), matching the TS.
            build_prompt_blocks: Box::new(|_ctx, input, system| {
                let message = match system {
                    Some(sys) if !sys.is_empty() && input.is_first_turn => {
                        format!("{sys}\n\n{}", input.message)
                    }
                    _ => input.message.clone(),
                };
                vec![ContentBlock::Text(TextContent::new(message))]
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

fn cursor_launch(ctx: &TurnContext) -> AcpLaunch {
    AcpLaunch {
        spec: AcpLaunchSpec {
            command: "cursor-agent".to_string(),
            args: vec!["acp".to_string()],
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

/// Classify the visible `cursor-agent` pane. Only the two blocking dialogs are
/// recognised (everything else is `Unknown`): the shell approval list and the
/// first-run workspace trust box.
///
/// Both must be the LAST thing on screen (nothing but blank rows below), so
/// transcript text that quotes the dialog wording while the composer is shown
/// below it cannot match.
fn cursor_terminal_readiness(pane: &PaneSnapshot) -> TerminalReadiness {
    let lines: Vec<&str> = pane.text.lines().collect();
    let Some(last) = lines.iter().rposition(|l| !l.trim().is_empty()) else {
        return TerminalReadiness::Unknown;
    };
    // Bounded look-back: the dialogs are a handful of rows tall.
    let block = &lines[last.saturating_sub(20)..=last];
    let has = |needle: &str| block.iter().any(|l| l.trim().contains(needle));
    let approval = block[block.len() - 1]
        .trim()
        .starts_with("Skip & tell the agent what to do instead")
        && has("Run this command?")
        && has("Run (once) (y)");
    let trust = block[block.len() - 1].trim().starts_with('\u{2570}')
        && has("Workspace Trust Required")
        && has("[a] Trust this workspace")
        && has("[q] Quit");
    if approval || trust {
        TerminalReadiness::AwaitingApproval
    } else {
        TerminalReadiness::Unknown
    }
}

/// Ensure a gitignore entry is present (best-effort, mirrors `ensureGitignoreEntry`).
async fn ensure_gitignore_entry(gitignore_path: PathBuf, entry: &str) {
    let Some(root) = gitignore_path.parent() else {
        return;
    };
    if !root.join(".git").exists() {
        return;
    }
    let content = fs::read_to_string(&gitignore_path)
        .await
        .unwrap_or_default();
    if content.lines().any(|l| l.trim() == entry) {
        return;
    }
    let new_content = if content.is_empty() || content.ends_with('\n') {
        format!("{content}{entry}\n")
    } else {
        format!("{content}\n{entry}\n")
    };
    let _ = fs::write(&gitignore_path, new_content).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_starter_bundle_returns_one_generic_mode() {
        let plugin = CursorPlugin;
        let bundle = plugin.starter_bundle();
        assert_eq!(bundle.len(), 1);
        assert_eq!(bundle[0].name, "cursor-default");
        assert_eq!(bundle[0].model_name, None);
    }

    #[test]
    fn binary_name_differs_from_name() {
        let plugin = CursorPlugin;
        assert_eq!(plugin.name(), "cursor");
        assert_eq!(plugin.binary_name(), "cursor-agent");
        assert_ne!(plugin.binary_name(), plugin.name());
    }

    #[test]
    fn default_channel_is_json() {
        assert_eq!(CursorPlugin.default_channel(), Channel::Json);
    }
}
