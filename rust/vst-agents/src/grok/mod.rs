//! Grok Build (`grok`) plugin — Rich Chat (ACP) + tmux TUI.

mod acp;
mod context;
pub mod import;
mod limits;
mod models;
mod subagents;
mod terminal;

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::{Channel, NormalizedEvent, PaneSnapshot};

use crate::claude::format_skill_directive;
use crate::paths::Paths;
use crate::plugin::{
    AgentPlugin, AsyncResult, CaptureArgs, ComposePromptInput, ComposePromptResult, LaunchConfig,
    ListModelsResult, PromptDelivery, ReadySignal, RestoreArgs, SkillInvocation,
    StarterBundleEntry, TurnContext, TurnInput,
};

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

    fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::new()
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

    fn terminal_launch_readiness(&self) -> Option<fn(&PaneSnapshot) -> vst_types::TerminalReadiness> {
        Some(terminal::launch_readiness)
    }

    fn compose_launch_prompt(&self, input: ComposePromptInput) -> ComposePromptResult {
        let mut out = terminal::compose_launch_prompt(input.clone());
        if !input.system_prompt.trim().is_empty() {
            out.launch_args = Some(terminal::launch_argv_with_system_prompt_file(
                &input.launch_cfg,
                Path::new(&input.system_prompt_file),
            ));
        }
        out
    }

    fn get_restore_command(&self, args: RestoreArgs<'_>) -> AsyncResult<Option<Vec<String>>> {
        let agent_chat_id = args.session.agent_chat_id.clone();
        let model = args.model.map(str::to_string);
        let paths = Paths::default();
        let prompt_path = match args.session.worktree_id.as_deref() {
            Some(w) => paths.system_prompt_path(&args.project.id, w, &args.session.id),
            None => paths.direct_system_prompt_path(&args.project.id, &args.session.id),
        };
        let initial_id = terminal::initial_chat_id(&args.session.id);
        Box::pin(async move {
            let id = agent_chat_id.filter(|id| !id.is_empty())?;
            if id == initial_id && !import::native_history_exists(&id) {
                return None;
            }
            Some(terminal::restore_argv(model.as_deref(), &id, &prompt_path))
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
                        ListModelsResult {
                            models: models::expand_grok_models_with_effort(bases),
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

    fn acp_initial_config_option(&self, model: &str) -> Option<(String, String)> {
        let (model_id, _) = acp::split_effort(model);
        if model_id.is_empty() {
            None
        } else {
            Some(("model".to_string(), model_id))
        }
    }

    fn apply_acp_model_args(&self, model: &str, args: &mut Vec<String>) {
        acp::apply_model_args(model, args);
    }

    fn model_allowed_in_catalog(&self, stored: &str, catalog: &[String]) -> bool {
        models::grok_model_allowed_in_catalog(stored, catalog)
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

    fn task_observations(&self, ev: &NormalizedEvent) -> Vec<vst_tasks::TaskObservation> {
        subagents::grok_task_observations(ev)
    }

    fn starter_bundle(&self) -> Vec<StarterBundleEntry> {
        vec![StarterBundleEntry {
            name: "Grok Build".to_string(),
            model_name: None,
            context: "You are a helpful coding assistant.".to_string(),
        }]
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
