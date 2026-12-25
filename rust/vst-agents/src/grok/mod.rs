//! Grok Build (`grok`) plugin — Rich Chat (ACP) + tmux TUI.

mod acp;
mod config;
mod context;
pub mod import;
mod limits;
mod models;
mod terminal;

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::{Channel, ChatIds, NormalizedEvent, PaneSnapshot};

use crate::chat_fork::{ForkError, ForkRequest, ForkSupport};
use crate::claude::format_skill_directive;
use crate::paths::Paths;
use crate::plugin::{
    AcpLaunch, AgentPlugin, AsyncResult, CaptureArgs, ComposePromptInput, ComposePromptResult,
    LaunchConfig, ListModelsResult, PromptDelivery, ReadySignal, RestoreArgs, SkillInvocation,
    StarterBundleEntry, TurnContext, TurnInput,
};

/// grok's data directory: `$GROK_HOME`, else `~/.grok`. Read only.
fn grok_home() -> std::path::PathBuf {
    std::env::var_os("GROK_HOME")
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| crate::home::home_dir().join(".grok"))
}

/// The native id to resume with `-r`, or `None` for a fresh launch.
///
/// A launch is made with `--session-id <initial_id>`, so an uncaptured session
/// is that id: grok refuses to create it twice, and resumes it with `-r` even
/// before the first prompt. `session_exists` says whether grok has `initial_id`.
fn resume_id(captured: Option<&str>, initial_id: &str, session_exists: bool) -> Option<String> {
    let id = captured.filter(|id| !id.is_empty()).unwrap_or(initial_id);
    (id != initial_id || session_exists).then(|| id.to_string())
}

/// Grok Build plugin.
pub struct GrokPlugin;

/// Create a fresh `grok` plugin instance.
pub fn create_grok_plugin() -> GrokPlugin {
    GrokPlugin
}

impl AgentPlugin for GrokPlugin {
    fn acp_context_probe(&self) -> Option<crate::plugin::AcpContextProbe> {
        Some(context::PROBE)
    }
    fn get_limits(&self) -> AsyncResult<vst_types::LimitsResult> {
        Box::pin(limits::probe())
    }

    fn accounts_unsupported_reason(&self) -> Option<&'static str> {
        Some("Grok Build uses the System login.")
    }

    fn name(&self) -> &str {
        "grok"
    }

    fn version_floor(&self) -> Option<crate::plugin::VersionFloor> {
        Some(crate::plugin::VersionFloor {
            version: crate::cli_version::Version::new(1, 0, 112),
            why: "Ask needs --permission-mode default",
        })
    }

    fn default_model(&self) -> &str {
        ""
    }

    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "grok"
    }

    fn default_channel(&self) -> Channel {
        Channel::Json
    }

    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::PostLaunch
    }

    fn post_sentinel_delay_ms(&self) -> Option<u64> {
        Some(750)
    }

    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: Some(terminal::READY_SENTINEL),
            fallback_ms: 8_000,
        }
    }

    fn get_launch_command(&self, cfg: &LaunchConfig) -> Vec<String> {
        terminal::launch_argv(cfg)
    }

    fn get_environment(&self, cfg: &LaunchConfig) -> BTreeMap<String, String> {
        config::model_env(cfg.model.as_deref().unwrap_or_default())
    }

    fn capture_chat_id(&self, args: CaptureArgs<'_>) -> AsyncResult<Option<String>> {
        let id = terminal::initial_chat_id(&args.session.id);
        Box::pin(async move {
            tokio::task::spawn_blocking(move || import::native_history_exists(&id).then_some(id))
                .await
                .ok()
                .flatten()
        })
    }

    fn terminal_launch_readiness(
        &self,
    ) -> Option<fn(&PaneSnapshot) -> vst_types::TerminalReadiness> {
        Some(terminal::launch_readiness)
    }

    fn terminal_readiness(&self, pane: &PaneSnapshot) -> vst_types::TerminalReadiness {
        terminal::terminal_readiness(pane)
    }

    fn compose_launch_prompt(&self, input: ComposePromptInput) -> ComposePromptResult {
        terminal::compose_launch_prompt(input)
    }

    fn get_restore_command(&self, args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        let agent_chat_id = args.session.agent_chat_id.clone();
        let paths = Paths::default();
        let prompt_path = paths.home_system_prompt_path(
            &args.session.home,
            args.session.worktree_id.as_deref(),
            &args.session.id,
        );
        let initial_id = terminal::initial_chat_id(&args.session.id);
        let permission = args.permission;
        Box::pin(async move {
            let probe_id = initial_id.clone();
            let session_exists =
                tokio::task::spawn_blocking(move || import::native_session_exists(&probe_id))
                    .await
                    .unwrap_or(false);
            let id = resume_id(agent_chat_id.as_deref(), &initial_id, session_exists)?;
            Some(terminal::restore_argv(&id, &prompt_path, permission))
        })
    }

    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        Box::pin(async {
            let run = tokio::process::Command::new("grok")
                .args(["models"])
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .output();
            let fail = |msg: String| ListModelsResult {
                models: vec![],
                error: Some(msg),
            };
            match tokio::time::timeout(std::time::Duration::from_secs(10), run).await {
                Err(_) => fail("`grok models` timed out after 10s.".to_string()),
                Ok(Err(e)) => fail(format!("Couldn't run `grok models`: {e}")),
                Ok(Ok(out)) if !out.status.success() => fail(format!(
                    "`grok models` failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                )),
                Ok(Ok(out)) => {
                    let bases =
                        models::parse_grok_list_models(&String::from_utf8_lossy(&out.stdout));
                    if bases.is_empty() {
                        fail("`grok models` returned no parseable model ids.".to_string())
                    } else {
                        let efforts = tokio::task::spawn_blocking(|| {
                            models::read_effort_catalog(&grok_home())
                        })
                        .await
                        .unwrap_or_default();
                        ListModelsResult {
                            models: models::expand_grok_models_with_effort(bases, &efforts),
                            error: None,
                        }
                    }
                }
            }
        })
    }

    fn supports_json(&self) -> bool {
        true
    }

    fn supports_acp(&self) -> bool {
        true
    }

    fn acp_session_id_is_native(&self) -> bool {
        true
    }

    fn acp_session_meta(
        &self,
        _model: &str,
        system_prompt_file: &Path,
    ) -> AsyncResult<Option<serde_json::Value>> {
        let system_prompt_file = system_prompt_file.to_owned();
        Box::pin(async move {
            let rules = tokio::fs::read_to_string(system_prompt_file).await.ok()?;
            let rules = rules.trim();
            (!rules.is_empty()).then(|| json!({ "rules": rules }))
        })
    }

    fn acp_backgrounded_terminal(&self) -> Option<crate::plugin::AcpBackgroundedTerminal> {
        Some(crate::plugin::AcpBackgroundedTerminal {
            read: acp::backgrounded_task,
            ran: acp::ran_command,
        })
    }

    fn acp_initial_config_option(&self, model: &str) -> Option<(String, String)> {
        let (model_id, _) = acp::split_effort(model);
        if model_id.is_empty() {
            None
        } else {
            Some(("model".to_string(), model_id))
        }
    }

    fn acp_model_env(&self, model: &str) -> BTreeMap<String, String> {
        config::model_env(model)
    }

    fn launch_env_warning(&self) -> Option<String> {
        config::env_warning()
    }

    fn acp_session_config_options(&self, model: &str) -> Vec<(String, String)> {
        // Applies to the current model without changing it (grok agent mode docs).
        acp::split_effort(model)
            .1
            .map(|effort| ("reasoning_effort".to_string(), effort))
            .into_iter()
            .collect()
    }

    fn native_history_importer(
        &self,
    ) -> Option<&'static dyn crate::native_history_importer::NativeHistoryImporter> {
        Some(import::grok_history_importer())
    }

    fn format_skill_directive(
        &self,
        message: &str,
        skill_invocations: Option<&[SkillInvocation]>,
    ) -> String {
        format_skill_directive(message, skill_invocations)
    }

    fn starter_bundle(&self) -> Vec<StarterBundleEntry> {
        vec![StarterBundleEntry {
            name: "Grok Build".to_string(),
            model_name: None,
            context: "You are a helpful coding assistant.".to_string(),
        }]
    }

    fn ask_support(&self, channel: Channel) -> vst_types::AskSupport {
        match channel {
            Channel::Json | Channel::Tmux => vst_types::AskSupport::Supported,
            Channel::Pty => vst_types::AskSupport::Unsupported {
                reason: "Grok in a plain PTY can't ask for approval.",
            },
        }
    }

    fn acp_launch(&self, ctx: &TurnContext) -> Option<AcpLaunch> {
        Some(acp::grok_launch(ctx))
    }

    fn fork_support(&self) -> ForkSupport {
        ForkSupport::AtTurn
    }

    fn fork_chat(&self, req: ForkRequest) -> AsyncResult<Result<ChatIds, ForkError>> {
        Box::pin(crate::chat_fork::grok::fork(req))
    }

    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        acp::run_turn(input, ctx, cancel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_reasoning_effort_is_set_only_when_the_model_names_one() {
        let plugin = create_grok_plugin();
        assert_eq!(
            plugin.acp_session_config_options("grok-4.6[effort=low]"),
            [("reasoning_effort".to_string(), "low".to_string())]
        );
        assert!(plugin.acp_session_config_options("grok-4.6").is_empty());
        assert!(plugin.acp_session_config_options("").is_empty());
    }

    #[test]
    fn an_uncaptured_session_resumes_its_launch_id_only_once_grok_has_it() {
        let initial = Some("initial".to_string());
        assert_eq!(resume_id(None, "initial", true), initial);
        assert_eq!(resume_id(Some(""), "initial", true), initial);
        assert_eq!(resume_id(None, "initial", false), None);
        assert_eq!(resume_id(Some("initial"), "initial", false), None);
        assert_eq!(
            resume_id(Some("other"), "initial", false),
            Some("other".to_string())
        );
    }
}
