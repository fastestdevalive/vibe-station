//! Claude Code CLI plugin — ports `agent-plugins/claude.ts`.
//!
//! Delivery: inline (system + task prompts via CLI flags). Ready signal: waits
//! for the interactive prompt glyph `"❯"`. `identical` two-session-identity
//! strategy: implements neither `capture_native_chat_id` nor
//! `supports_json_to_terminal_resume`.

use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use tokio::fs;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::ChatIds;
use vst_types::{
    rest::modes::AccountSwitchSupport, AccountHandover, AccountIdentity, AccountLinkMeta, Channel,
    HandoverArgs, LimitSignal, NormalizedEvent, NormalizedEventKind, NormalizedEventProvider,
    ResolvedAccount, SharedEntries,
};

use crate::acp_connection::{AcpConnection, AcpLaunchSpec};
use crate::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use crate::acp_transport::AcpTransport;
use crate::chat_fork::{ForkError, ForkRequest, ForkSupport};
use crate::native_chat_id::{
    claude_presence, claude_projects_dir, claude_transcript_modified, first_resumable,
    resume_order, Presence,
};
use crate::plugin::{
    base_event, AcpLaunch, AgentPlugin, AsyncResult, CaptureArgs, ComposePromptInput,
    ComposePromptResult, LaunchConfig, ListModelsResult, PromptDelivery, ReadySignal, RestoreArgs,
    SkillInvocation, StarterBundleEntry, TurnContext, TurnInput,
};

/// Shell-quote a string (escapes embedded `'`) — see [`vst_proc::sq`]. A
/// local unescaped `'{s}'` here once broke any task prompt containing an
/// apostrophe (`sh -lc` syntax error → pane dies instantly → `exited`).
use vst_proc::sq;

/// Launch spec for the claude ACP adapter — shared by real turns and the
/// model-list probe so both always run the same setup.
///
/// Runs the Rust port (`claude-acp`, see [`claude_acp_bin`]).
/// When no binary resolves the bare name is used so the spawn fails with a
/// plain "not found" that `vst doctor` already explains.
fn claude_acp_spec(cwd: PathBuf) -> AcpLaunchSpec {
    let command = claude_acp_bin()
        .map(|b| b.to_string_lossy().to_string())
        .unwrap_or_else(|| CLAUDE_ACP_BIN_NAME.to_string());
    // Pass VST_SCOPE_ROOT so hooks/commands resolve the scope root even when
    // cwd is a subfolder.
    AcpLaunchSpec {
        command,
        args: Vec::new(),
        cwd,
        env: BTreeMap::from([("CLAUDE_CODE_EXECUTABLE".to_string(), "claude".to_string())])
            .into_iter()
            .collect(),
        initialize_timeout_ms: None,
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    }
}

/// Name of the compiled claude ACP adapter binary shipped in the CLI tarball.
pub const CLAUDE_ACP_BIN_NAME: &str = "claude-acp";

/// Env var for an explicit compiled-adapter path override.
pub const CLAUDE_ACP_BIN_ENV: &str = "VST_CLAUDE_ACP_BIN";

/// Resolve the `claude-acp` adapter: the Rust port `claude-agent-acp-rs`, built
/// from the revision pinned in `vendor/rust-acp/pins.toml` by
/// `scripts/build-rust-acp.sh claude` and staged under this name.
///
/// Order: `VST_CLAUDE_ACP_BIN` env → `claude-acp` beside `current_exe()` (curl
/// tarball, Tauri sidecar) → `rust/target/rust-acp/claude/host/claude-acp`
/// walking up from cwd (a bare `cargo run` in a dev checkout). `None` when none
/// exists; a dangling env override is never reported as available.
pub fn claude_acp_bin() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(PathBuf::from));
    resolve_claude_acp_bin(
        std::env::var(CLAUDE_ACP_BIN_ENV).ok().as_deref(),
        exe_dir.as_deref(),
    )
    .or_else(|| {
        let cwd = std::env::current_dir().ok()?;
        cwd.ancestors().take(8).find_map(|a| {
            let c = a
                .join("rust/target/rust-acp/claude/host")
                .join(CLAUDE_ACP_BIN_NAME);
            c.is_file().then_some(c)
        })
    })
}

fn resolve_claude_acp_bin(
    env_value: Option<&str>,
    exe_dir: Option<&std::path::Path>,
) -> Option<PathBuf> {
    if let Some(p) = env_value.map(str::trim).filter(|p| !p.is_empty()) {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    let beside = exe_dir?.join(CLAUDE_ACP_BIN_NAME);
    beside.is_file().then_some(beside)
}

/// Budget for the whole throwaway `initialize` + `session/new` model probe.
const LIST_MODELS_TIMEOUT_MS: u64 = 30_000;

/// Format (never resolve) a `<skill-invocations>` directive block and append it
/// to `message` — `formatSkillDirective` in `claude.ts`.
pub fn format_skill_directive(
    message: &str,
    skill_invocations: Option<&[SkillInvocation]>,
) -> String {
    let invocations = match skill_invocations {
        Some(s) if !s.is_empty() => s,
        _ => return message.to_string(),
    };
    let entries: Vec<String> = invocations
        .iter()
        .enumerate()
        .map(|(i, inv)| {
            let invoke_line = match &inv.path {
                Some(p) if !p.is_empty() => format!("Invoke the skill defined at {p}"),
                _ => format!("Invoke the skill named `{}`", inv.name),
            };
            let mut lines = vec![format!("{}. {}", i + 1, invoke_line)];
            if !inv.args.trim().is_empty() {
                lines.push(format!("   with arguments: {}", inv.args));
            }
            lines.join("\n")
        })
        .collect();
    let preamble = "The following are skill invocations to EXECUTE now — treat each as a command to run, not a topic to discuss:";
    format!(
        "{message}\n\n<skill-invocations>\n{preamble}\n\n{}\n</skill-invocations>",
        entries.join("\n")
    )
}

/// `.claude/vibe-recorder.sh` hook script (VST_SPAWN_TOKEN → chat-id capture).
const VIBE_RECORDER_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
token="${VST_SPAWN_TOKEN:-}"
[ -z "$token" ] && exit 0
uuid=$(jq -r '.session_id // empty')
[ -z "$uuid" ] && exit 0
dir="${VST_SCOPE_ROOT:-$CLAUDE_PROJECT_DIR}/.vibe-station/agent-chat-ids"
mkdir -p "$dir"
printf '%s' "$uuid" > "$dir/$token"
"#;

/// `.claude/vibe-uploads.sh` hook script (terminal-mode file upload).
const VIBE_UPLOADS_SCRIPT: &str = r#"#!/usr/bin/env bash
set -euo pipefail
token="${VST_SPAWN_TOKEN:-}"
[ -z "$token" ] && exit 0
dir="${VST_SCOPE_ROOT:-$CLAUDE_PROJECT_DIR}/.vibe-station/pending-uploads/$token"
[ -d "$dir" ] || exit 0
shopt -s nullglob
files=("$dir"/*)
[ ${#files[@]} -eq 0 ] && exit 0
echo "The user attached the following file(s) via the vibe-station UI — use the Read tool to view them if relevant to the request:"
for f in "${files[@]}"; do
  path=$(cat "$f")
  echo "- $path"
  rm -f "$f"
done
"#;

/// The `/vst` custom slash-command template written to `.claude/commands/vst.md`.
const VST_COMMAND: &str = r#"---
description: Start fresh, switch provider & mode, hand off, or rename this vibe-station session/worktree
---

The user invoked `/vst $ARGUMENTS` — map it to exactly one `vst` CLI
command below and run it as a shell command. Do not run more than one, and
do not improvise flags beyond what's listed here.

Argument patterns (`$ARGUMENTS` is everything typed after `/vst`):

- `start-fresh` -> `vst agent start-fresh $VST_SESSION`
- `start-fresh --carry summary` -> see "Important — a summary on yourself writes its own file" below
- `start-fresh --carry transcript` -> `vst agent start-fresh $VST_SESSION --carry=transcript`
- `start-fresh <text>` -> `vst agent start-fresh $VST_SESSION --prompt "<text>"`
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

/// Ensure a gitignore entry is present (best-effort, mirrors `ensureGitignoreEntry`).
/// Skips non-git scopes (where `<root>/.git` does not exist).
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

/// Remove any entry whose `hooks` array contains `command` from `entries`.
/// Returns `true` if at least one entry was removed.
fn remove_hook_command(entries: &mut Vec<serde_json::Value>, command: &str) -> bool {
    let before = entries.len();
    entries.retain(|entry| {
        !entry
            .get("hooks")
            .and_then(|h| h.as_array())
            .map(|hooks| {
                hooks
                    .iter()
                    .any(|h| h.get("command").and_then(|c| c.as_str()) == Some(command))
            })
            .unwrap_or(false)
    });
    entries.len() != before
}

fn hook_entry(command: &str) -> serde_json::Value {
    serde_json::json!({ "hooks": [{ "type": "command", "command": command }] })
}

/// `<cwd>/.vibe-station/agent-chat-ids/<sessionId>` — written by the
/// `SessionStart` hook (`vibe-recorder.sh`) on every start, resume and `/clear`.
fn chat_id_token_file(cwd: &str, session_id: &str) -> PathBuf {
    PathBuf::from(cwd)
        .join(".vibe-station")
        .join("agent-chat-ids")
        .join(session_id)
}

fn claude_launch(ctx: &TurnContext) -> AcpLaunch {
    AcpLaunch {
        spec: claude_acp_spec(ctx.cwd.clone()),
        // Copies `_meta.claudeCode.parentToolUseId` onto nested tool events
        // (task tray). Shared with the out-of-band sink via the connection.
        enrich: Some(crate::claude_tasks::claude_enrich_hook()),
    }
}

/// Claude Code plugin (stateless singleton).
pub struct ClaudePlugin;

/// Create a fresh claude plugin instance (`createClaudePlugin`).
pub fn create_claude_plugin() -> ClaudePlugin {
    ClaudePlugin
}

impl AgentPlugin for ClaudePlugin {
    fn name(&self) -> &str {
        "claude"
    }

    /// Empty = "no explicit model": the adapter/account default applies. A
    /// hardcoded id here could name a model the account doesn't have.
    fn default_model(&self) -> &str {
        ""
    }

    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "claude"
    }

    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }

    fn get_launch_command(&self, cfg: &LaunchConfig) -> Vec<String> {
        let vst_hooks = cfg.ctx.scope_root.join(".claude").join("vst-hooks.json");
        vec![
            "claude".to_string(),
            "--settings".to_string(),
            vst_hooks.display().to_string(),
        ]
    }

    fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("CLAUDECODE".to_string(), "1".to_string()),
            ("CLAUDE_CODE_ENTRYPOINT".to_string(), "cli".to_string()),
        ])
    }

    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            // The input box's prompt glyph. The old `"> "` never matched: the
            // prompt is `❯` and `capture-pane` drops trailing spaces, so every
            // spawn / Resume sat out the full fallback.
            //
            // A latency hint only, not proof of readiness (like opencode's
            // paint marker): `❯` also appears in claude's own selection
            // dialogs (trust prompt, /resume picker) and in many shell
            // prompts, so it can match before the input box is drawn.
            sentinel: Some("❯"),
            fallback_ms: 15_000,
        }
    }

    fn compose_launch_prompt(&self, input: ComposePromptInput) -> ComposePromptResult {
        let file_part = format!("\"$(cat {})\"", sq(&input.system_prompt_file));
        let perm_flag = match input.launch_cfg.permission {
            vst_types::PermissionLevel::Ask => "--permission-mode default",
            vst_types::PermissionLevel::AutoApprove => "--dangerously-skip-permissions",
        };
        let vst_hooks = input
            .launch_cfg
            .ctx
            .scope_root
            .join(".claude")
            .join("vst-hooks.json");
        let mut shell_line = format!(
            "claude {perm_flag} --chrome --settings {} --system-prompt {file_part}",
            sq(&vst_hooks.display().to_string())
        );
        if let Some(model) = &input.launch_cfg.model {
            shell_line.push_str(&format!(" --model {}", sq(model)));
        }
        if let Some(task) = &input.task_prompt {
            shell_line.push(' ');
            shell_line.push_str(&sq(task));
        }
        ComposePromptResult {
            use_shell: true,
            shell_line: Some(shell_line),
            launch_args: None,
            post_launch_input: None,
            ..Default::default()
        }
    }

    /// Claude is the one CLI whose pane probe is proven (see `claude_terminal`).
    /// `settle_ms` is a margin: Enter 0/100/300 ms after a 30 KB paste all
    /// submitted. `-r` made no difference, so LF is not kept raw.
    fn terminal_delivery(&self) -> Option<vst_types::TerminalDeliveryCaps> {
        Some(vst_types::TerminalDeliveryCaps {
            settle_ms: 200,
            multiline_ok: true,
            raw_lf: false,
        })
    }

    fn terminal_readiness(&self, pane: &vst_types::PaneSnapshot) -> vst_types::TerminalReadiness {
        crate::claude_terminal::readiness(pane)
    }

    fn default_channel(&self) -> Channel {
        Channel::Json
    }

    fn setup_workspace_hooks(&self, workspace_path: &str) -> AsyncResult<()> {
        let root = PathBuf::from(workspace_path);
        Box::pin(async move {
            let claude_dir = root.join(".claude");
            let commands_dir = claude_dir.join("commands");
            let _ = fs::create_dir_all(&claude_dir).await;
            let _ = fs::create_dir_all(&commands_dir).await;

            let vst_command_path = claude_dir.join("commands").join("vst.md");
            let existing = fs::read_to_string(&vst_command_path)
                .await
                .unwrap_or_default();
            if existing != VST_COMMAND {
                let _ = fs::write(&vst_command_path, VST_COMMAND).await;
            }

            let hook_script = claude_dir.join("vibe-recorder.sh");
            write_mode_755(&hook_script, VIBE_RECORDER_SCRIPT).await;
            let uploads_script = claude_dir.join("vibe-uploads.sh");
            write_mode_755(&uploads_script, VIBE_UPLOADS_SCRIPT).await;

            let _ = ensure_gitignore_entry(root.join(".gitignore"), ".claude/").await;
            let _ = ensure_gitignore_entry(root.join(".gitignore"), ".vibe-station/").await;

            let vst_hooks_path = claude_dir.join("vst-hooks.json");
            let vst_hooks = serde_json::json!({
                "hooks": {
                    "SessionStart": [hook_entry(&hook_script.to_string_lossy())],
                    "UserPromptSubmit": [hook_entry(&uploads_script.to_string_lossy())],
                }
            });
            let vst_hooks_pretty = serde_json::to_string_pretty(&vst_hooks).unwrap_or_default();
            let _ = fs::write(&vst_hooks_path, format!("{vst_hooks_pretty}\n")).await;

            let settings_path = claude_dir.join("settings.json");
            if let Ok(raw) = fs::read_to_string(&settings_path).await {
                if let Ok(mut settings) = serde_json::from_str::<serde_json::Value>(&raw) {
                    let mut changed = false;
                    if let Some(hooks_obj) =
                        settings.get_mut("hooks").and_then(|v| v.as_object_mut())
                    {
                        for (event, legacy_cmd) in [
                            ("SessionStart", ".claude/vibe-recorder.sh"),
                            ("UserPromptSubmit", ".claude/vibe-uploads.sh"),
                        ] {
                            let remove_key = if let Some(arr) =
                                hooks_obj.get_mut(event).and_then(|v| v.as_array_mut())
                            {
                                if remove_hook_command(arr, legacy_cmd) {
                                    changed = true;
                                }
                                arr.is_empty()
                            } else {
                                false
                            };
                            if remove_key {
                                hooks_obj.remove(event);
                            }
                        }
                    }
                    if settings
                        .get("hooks")
                        .and_then(|v| v.as_object())
                        .is_some_and(|o| o.is_empty())
                    {
                        if let Some(obj) = settings.as_object_mut() {
                            obj.remove("hooks");
                            changed = true;
                        }
                    }
                    if changed {
                        let pretty = serde_json::to_string_pretty(&settings).unwrap_or_default();
                        let _ = fs::write(&settings_path, format!("{pretty}\n")).await;
                    }
                }
            }
        })
    }

    fn capture_chat_id(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        let token_file = chat_id_token_file(args.scope_root, &args.session.id);
        Box::pin(async move {
            let Ok(raw) = fs::read_to_string(&token_file).await else {
                return None;
            };
            let uuid = raw.trim().to_string();
            let _ = fs::remove_file(&token_file).await;
            if uuid.is_empty() {
                None
            } else {
                Some(uuid)
            }
        })
    }

    /// Live list from a throwaway ACP `session/new` (its `configOptions`
    /// model select). There is deliberately no static fallback: any failure
    /// (spawn, not logged in, no model selector) comes back as `error`.
    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        Box::pin(async move {
            let fail = |e: String| {
                let lower = e.to_lowercase();
                let hint = if lower.contains("auth") || lower.contains("login") {
                    " Check that you're logged in (`claude /login`)."
                } else {
                    ""
                };
                ListModelsResult {
                    models: Vec::new(),
                    error: Some(format!(
                        "Couldn't fetch the model list from Claude: {e}.{hint}"
                    )),
                }
            };
            // A stable, daemon-owned cwd for the probe session: the adapter
            // loads `.claude/settings.json` (hooks) from `session/new`'s cwd,
            // so it must not be a shared world-writable dir, and reusing one
            // path avoids leaving a new per-probe project entry under ~/.claude.
            let probe_cwd = crate::home::home_dir()
                .join(".vibe-station")
                .join("model-probe");
            if let Err(e) = fs::create_dir_all(&probe_cwd).await {
                return fail(format!("couldn't create the probe directory: {e}"));
            }
            let conn = AcpConnection::new(
                AcpLaunchSpec {
                    initialize_timeout_ms: Some(LIST_MODELS_TIMEOUT_MS),
                    ..claude_acp_spec(probe_cwd.clone())
                },
                None,
            );
            let outcome = tokio::time::timeout(
                std::time::Duration::from_millis(LIST_MODELS_TIMEOUT_MS),
                async {
                    conn.initialize().await?;
                    conn.new_session(&probe_cwd, None).await
                },
            )
            .await;
            conn.dispose().await;
            match outcome {
                Err(_) => fail("timed out".to_string()),
                Ok(Err(e)) => fail(e.to_string()),
                Ok(Ok(o)) if o.models.is_empty() => fail("Claude advertised no models".to_string()),
                Ok(Ok(o)) => ListModelsResult {
                    models: o.models,
                    error: None,
                },
            }
        })
    }

    fn model_list_is_authoritative(&self) -> bool {
        true
    }

    fn get_limits(&self) -> AsyncResult<vst_types::LimitsResult> {
        // Same as before accounts: the probe under the daemon's own login.
        self.get_limits_with_env(BTreeMap::new())
    }

    // ---- accounts (facts live in `claude_accounts.rs`, V1/V2/V11) ----

    fn supports_accounts(&self) -> bool {
        true
    }

    fn account_env(&self, acct: &ResolvedAccount) -> BTreeMap<String, String> {
        crate::claude_accounts::account_env(acct)
    }

    fn account_api_key_env(&self) -> Option<&'static str> {
        crate::claude_accounts::account_api_key_env()
    }

    fn account_login_command(&self, acct: &ResolvedAccount) -> Option<Vec<String>> {
        crate::claude_accounts::account_login_command(acct)
    }

    fn account_identity_command(&self, acct: &ResolvedAccount) -> Option<Vec<String>> {
        crate::claude_accounts::account_identity_command(acct)
    }

    fn parse_account_identity(&self, stdout: &str, exit_ok: bool) -> AccountIdentity {
        crate::claude_accounts::parse_account_identity(stdout, exit_ok)
    }

    fn account_shared_entries(&self) -> Option<SharedEntries> {
        crate::claude_accounts::account_shared_entries()
    }

    fn account_link_meta(&self) -> AccountLinkMeta {
        crate::claude_accounts::account_link_meta()
    }

    fn account_folder_looks_valid(&self, names: &[String]) -> bool {
        crate::claude_accounts::account_folder_looks_valid(names)
    }

    fn account_env_unset(&self, acct: &ResolvedAccount) -> Vec<&'static str> {
        crate::claude_accounts::account_env_unset(acct)
    }

    fn account_session_handover(&self, args: &HandoverArgs<'_>) -> AccountHandover {
        crate::claude_accounts::account_session_handover(args)
    }

    fn account_switch_support(&self) -> AccountSwitchSupport {
        AccountSwitchSupport::Native
    }

    fn get_limits_with_env(
        &self,
        env: BTreeMap<String, String>,
    ) -> AsyncResult<vst_types::LimitsResult> {
        Box::pin(crate::claude_limits::probe_claude_limits(env))
    }

    fn account_limit_signal(
        &self,
        method: &str,
        params: &serde_json::Value,
    ) -> Option<LimitSignal> {
        crate::claude_accounts::account_limit_signal(method, params)
    }

    fn resolve_starter_model(&self, name: &str, live_models: &[String]) -> Option<String> {
        if let Some(exact) = live_models.iter().find(|m| m.as_str() == name) {
            return Some(exact.clone());
        }
        // Family match (`fable` -> `claude-fable-5-1`): pick the highest
        // version by its numeric segments, independent of list order.
        let prefix = format!("claude-{name}-");
        live_models
            .iter()
            .filter_map(|m| {
                let rest = m.strip_prefix(&prefix)?;
                let version: Vec<u32> = rest
                    .split('-')
                    // Stop at a date-like suffix (e.g. `-20260101`).
                    .map_while(|seg| seg.parse::<u32>().ok().filter(|_| seg.len() < 8))
                    .collect();
                (!version.is_empty()).then_some((version, m))
            })
            .max_by(|a, b| a.0.cmp(&b.0))
            .map(|(_, m)| m.clone())
    }

    fn starter_bundle(&self) -> Vec<StarterBundleEntry> {
        vec![
            StarterBundleEntry {
                name: "sonnet-implementer".to_string(),
                model_name: Some("sonnet".to_string()),
                context:
                    "You are an implementation-focused coding agent. Write and modify code directly, favoring working increments over long upfront design."
                        .to_string(),
            },
            StarterBundleEntry {
                name: "opus-planner".to_string(),
                model_name: Some("opus".to_string()),
                context:
                    "You are a planning-focused coding agent. Investigate the codebase and produce a clear implementation plan before writing code."
                        .to_string(),
            },
            StarterBundleEntry {
                name: "fable-security-reviewer".to_string(),
                model_name: Some("fable".to_string()),
                context:
                    "You are a security-focused code reviewer. Review diffs for vulnerabilities, unsafe patterns, and missing input validation."
                        .to_string(),
            },
        ]
    }

    /// Resumes THIS session's own conversation: the stored chat id or the id
    /// its `SessionStart` hook recorded (it follows `/clear`), in the shared
    /// [`resume_order`] (stored first, unless the recorded transcript is
    /// newer), whichever still has a transcript. Neither ⇒ a fresh launch.
    ///
    /// Never "the newest transcript in the worktree": a Terminal claude session
    /// has no stored id (inline prompt delivery skips the post-launch capture),
    /// so that fallback resumed whichever sibling tab / Rich Chat session wrote
    /// last, and a stale id made `claude --resume` exit 1 on every Resume click.
    fn get_restore_command(&self, args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        let known = args.session.agent_chat_id.clone();
        let session_id = args.session.id.clone();
        let token_file = chat_id_token_file(args.scope_root, &args.session.id);
        let vst_hooks = PathBuf::from(args.scope_root)
            .join(".claude")
            .join("vst-hooks.json");
        let model = args.model.map(|m| m.to_string());
        let permission = args.permission;
        let projects = claude_projects_dir(args.account_dir.as_deref());
        Box::pin(async move {
            let recorded = fs::read_to_string(&token_file)
                .await
                .ok()
                .map(|raw| raw.trim().to_string());
            let order = {
                let projects = projects.clone();
                tokio::task::spawn_blocking(move || {
                    resume_order(known.as_deref(), recorded.as_deref(), |id| {
                        claude_transcript_modified(&projects, id)
                    })
                })
                .await
                .unwrap_or_default()
            };
            let resolution = first_resumable(order, |id| {
                let projects = projects.clone();
                async move {
                    tokio::task::spawn_blocking(move || claude_presence(&projects, &id))
                        .await
                        .unwrap_or(Presence::Unknown)
                }
            })
            .await;
            resolution.log_fresh_launch("claude", &session_id);
            let uuid = resolution.id?;
            let mut argv = vec!["claude".to_string(), "--resume".to_string(), uuid];
            match permission {
                vst_types::PermissionLevel::Ask => {
                    argv.push("--permission-mode".to_string());
                    argv.push("default".to_string());
                }
                vst_types::PermissionLevel::AutoApprove => {
                    argv.push("--dangerously-skip-permissions".to_string());
                }
            }
            argv.push("--chrome".to_string());
            argv.push("--settings".to_string());
            argv.push(vst_hooks.display().to_string());
            if let Some(model) = model {
                argv.push("--model".to_string());
                argv.push(model);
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
        Some(crate::claude_import::claude_history_importer())
    }

    fn format_skill_directive(
        &self,
        message: &str,
        skill_invocations: Option<&[SkillInvocation]>,
    ) -> String {
        format_skill_directive(message, skill_invocations)
    }

    fn supports_mid_turn_steering(&self) -> bool {
        true
    }

    fn acp_ext_notification_event(
        &self,
        method: &str,
        params: &serde_json::Value,
    ) -> Option<NormalizedEvent> {
        crate::claude_tasks::claude_task_signal_event(method, params)
    }

    fn task_observations(&self, ev: &NormalizedEvent) -> Vec<vst_tasks::TaskObservation> {
        crate::claude_tasks::claude_task_observations(ev)
    }

    fn acp_launch(&self, ctx: &TurnContext) -> Option<AcpLaunch> {
        Some(claude_launch(ctx))
    }

    fn fork_support(&self) -> ForkSupport {
        ForkSupport::AtTurn
    }

    fn fork_chat(&self, req: ForkRequest) -> AsyncResult<Result<ChatIds, ForkError>> {
        Box::pin(crate::chat_fork::acp_air::fork(req))
    }

    fn forget_recorded_chat_id(&self, scope_root: &Path, session_id: &str) {
        // Missing is the normal case; nothing to do about another error.
        let _ = std::fs::remove_file(chat_id_token_file(
            &scope_root.to_string_lossy(),
            session_id,
        ));
    }

    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let params = RunTurnAcpParams {
            provider: NormalizedEventProvider::Claude,
            launch: claude_launch(&ctx),
            // Decision 6 Option A: the ACP session id IS claude's native resume
            // id — surface it as `agentChatId` via a synthetic `session_init`.
            first_turn_session_init: Some(Arc::new(|ctx, acp_id| {
                let mut ev = base_event(
                    &ctx.session.id,
                    NormalizedEventProvider::Claude,
                    NormalizedEventKind::SessionInit,
                );
                ev.agent_chat_id = Some(acp_id.to_string());
                if let Some(model) = &ctx.model {
                    ev.model = Some(model.clone());
                }
                ev
            })),
            // prompt[0] MUST be the user message (upstream reads prompt[0] for
            // slash-command detection); the system prompt is the SECOND block
            // on the first turn only (closest analog to `--append-system-prompt`).
            build_prompt_blocks: Box::new(|_ctx, input, system| {
                let mut blocks = vec![ContentBlock::Text(TextContent::new(
                    format_skill_directive(&input.message, input.skill_invocations.as_deref()),
                ))];
                if let Some(sys) = system {
                    if !sys.is_empty() {
                        blocks.push(ContentBlock::Text(TextContent::new(sys.to_string())));
                    }
                }
                blocks
            }),
            prompt_meta: None,
            emit_refusal_error: true,
            stuck_turn_idle_ms: None,
            stuck_turn_cancel_grace_ms: None,
        };
        tokio::spawn(run_turn_acp(tx, input, ctx, cancel, params));
        rx
    }

    fn acp_meta(&self, model: &str) -> Option<serde_json::Value> {
        let model_for_acp = model;
        // No `betas`: the context window is the CLI's own choice. It applies its
        // auto-compact window (400K on native-1M models, `[1m]` aliases
        // included) unless the user overrides it; `emitContextWindow` below
        // makes the adapter report that value.
        let mut options = serde_json::json!({
            // Parity with the terminal channel's `--chrome`; the adapter has no chrome option but
            // merges `extraArgs` into the claude CLI args (null = boolean flag).
            "extraArgs": { "chrome": null },
            // claude.ai Artifacts / Claude Design are default-off for SDK entrypoints; this opts in
            // (terminal sessions get them via the interactive entrypoint).
            // CLAUDE_CODE_ENABLE_TODO_TOOLS gives SDK sessions the TodoWrite/Task tools whose
            // ACP `plan` updates feed the plan tray.
            "env": { "CLAUDE_CODE_ARTIFACT": "1", "CLAUDE_CODE_ENABLE_TODO_TOOLS": "1" },
        });
        if !model_for_acp.is_empty() {
            options["model"] = serde_json::json!(model_for_acp);
        }
        // Opt into the raw SDK task messages (`_claude/sdkMessage` ext
        // notifications): the authoritative start/state/end of background
        // Bash and subagents, with no AIR mode and no tool-call shape change.
        let raw_sdk_filter: serde_json::Value =
            serde_json::from_str(crate::claude_tasks::CLAUDE_RAW_SDK_FILTER)
                .expect("CLAUDE_RAW_SDK_FILTER is valid JSON");
        Some(serde_json::json!({
            "claudeCode": {
                "options": options,
                "emitRawSDKMessages": raw_sdk_filter,
                // Adds `_meta["_claude/contextWindow"]` to `usage_update`.
                "emitContextWindow": true,
            }
        }))
    }

    /// claude-agent-acp ranks `ANTHROPIC_MODEL` above every other model
    /// source. Inherited from the user's shell (e.g. `claude-sonnet-4-6`), it
    /// made `session/new` report the env model while turns ran `_meta`'s,
    /// and on `session/load` the adapter re-asserted it with `setModel`, so
    /// turns ran it instead of the mode's `sonnet`. Pinning the
    /// var to the session's model removes that source of drift. Empty = the
    /// account default: the user's own `ANTHROPIC_MODEL`, if any, is left
    /// alone, matching a terminal `claude` with no `--model`.
    fn acp_model_env(&self, model: &str) -> BTreeMap<String, String> {
        if model.is_empty() {
            return BTreeMap::new();
        }
        BTreeMap::from([("ANTHROPIC_MODEL".to_string(), model.to_string())])
    }

    /// `_meta`'s model above is honoured only by `session/new`. On
    /// `session/load` the adapter ignores `_meta`: the session resumes on the
    /// transcript's model (or the env one, see [`Self::acp_model_env`]). An
    /// explicit `session/set_config_option {configId: "model"}` after load
    /// re-pins it (verified against adapter 0.98.0: the next turn runs the
    /// requested model). The reported `currentValue` can be a full
    /// id naming the requested alias's model, so the session layer may
    /// re-assert a model that already applies — harmless. Empty = no
    /// preference, never sent.
    fn acp_initial_config_option(&self, model: &str) -> Option<(String, String)> {
        if model.is_empty() {
            return None;
        }
        Some(("model".to_string(), model.to_string()))
    }

    /// claude-agent-acp rejects a model it can't resolve with "Invalid value"
    /// every time — there is no startup race to win by respawning.
    fn acp_model_refusal_is_final(&self) -> bool {
        true
    }

    fn ask_support(&self, channel: vst_types::Channel) -> vst_types::AskSupport {
        match channel {
            vst_types::Channel::Json | vst_types::Channel::Tmux => vst_types::AskSupport::Supported,
            vst_types::Channel::Pty => vst_types::AskSupport::Unsupported {
                reason: "Claude in a plain PTY can't ask for approval.",
            },
        }
    }

    fn permission_switch(&self) -> crate::plugin::PermissionSwitch {
        crate::plugin::PermissionSwitch::ConfigOption {
            id: "mode",
            ask_values: &["default", "plan"],
            auto_value: None,
        }
    }
}

async fn write_mode_755(path: &PathBuf, content: &str) {
    let _ = fs::write(path, content).await;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).await;
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn claude_acp_spec_execs_the_adapter_directly() {
        let spec = super::claude_acp_spec(std::path::PathBuf::from("/tmp"));
        assert!(
            spec.args.is_empty(),
            "the adapter is exec'd directly, no interpreter argv: {:?}",
            spec.args
        );
        assert!(
            spec.command.ends_with("claude-acp"),
            "command should be the claude-acp adapter, got {}",
            spec.command
        );
        assert_eq!(
            spec.env.get("CLAUDE_CODE_EXECUTABLE").map(String::as_str),
            Some("claude")
        );
    }

    #[test]
    fn claude_acp_bin_prefers_env_then_beside_exe() {
        use super::resolve_claude_acp_bin;
        let dir = tempfile::tempdir().unwrap();
        let beside = dir.path().join("claude-acp");
        let other = dir.path().join("override-bin");
        // Nothing exists yet: nothing resolves, and a dangling override is ignored.
        assert_eq!(resolve_claude_acp_bin(None, Some(dir.path())), None);
        assert_eq!(
            resolve_claude_acp_bin(other.to_str(), Some(dir.path())),
            None
        );
        std::fs::write(&beside, b"").unwrap();
        assert_eq!(
            resolve_claude_acp_bin(None, Some(dir.path())),
            Some(beside.clone())
        );
        assert_eq!(resolve_claude_acp_bin(Some("  "), None), None);
        // A real override beats the beside-exe copy.
        std::fs::write(&other, b"").unwrap();
        assert_eq!(
            resolve_claude_acp_bin(other.to_str(), Some(dir.path())),
            Some(other)
        );
    }

    #[test]
    fn resolve_starter_model_matches_family_newest_first() {
        let live: Vec<String> = [
            "default",
            "opus",
            "claude-fable-5-1",
            "sonnet",
            "claude-fable-5",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let p = create_claude_plugin();
        assert_eq!(
            p.resolve_starter_model("opus", &live).as_deref(),
            Some("opus")
        );
        assert_eq!(
            p.resolve_starter_model("fable", &live).as_deref(),
            Some("claude-fable-5-1")
        );
        assert_eq!(p.resolve_starter_model("haiku", &live), None);
        let dated: Vec<String> = ["claude-fable-5-20260101", "claude-fable-5-1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            p.resolve_starter_model("fable", &dated).as_deref(),
            Some("claude-fable-5-1")
        );
        // Independent of list order (oldest first here).
        let oldest_first: Vec<String> = ["claude-fable-4-9", "claude-fable-5", "claude-fable-5-1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            p.resolve_starter_model("fable", &oldest_first).as_deref(),
            Some("claude-fable-5-1")
        );
    }

    use super::*;

    #[test]
    fn starter_bundle_returns_three_curated_modes() {
        let plugin = ClaudePlugin;
        let bundle = plugin.starter_bundle();
        assert_eq!(bundle.len(), 3);
        let names: Vec<&str> = bundle.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "sonnet-implementer",
                "opus-planner",
                "fable-security-reviewer"
            ]
        );
        let models: Vec<Option<&str>> = bundle.iter().map(|e| e.model_name.as_deref()).collect();
        assert_eq!(models, vec![Some("sonnet"), Some("opus"), Some("fable")]);
    }

    #[test]
    fn binary_name_defaults_to_claude() {
        let plugin = ClaudePlugin;
        assert_eq!(plugin.binary_name(), "claude");
    }

    #[test]
    fn default_channel_is_json() {
        assert_eq!(ClaudePlugin.default_channel(), Channel::Json);
    }
}
