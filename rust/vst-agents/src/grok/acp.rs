//! Grok Rich Chat ACP turn wiring (Decision 2–3).

use std::sync::Arc;

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_types::{NormalizedEvent, NormalizedEventKind, NormalizedEventProvider};

use crate::acp_connection::AcpLaunchSpec;
use crate::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use crate::plugin::{base_event, TurnContext, TurnInput};

fn launch_spec(cwd: std::path::PathBuf) -> AcpLaunchSpec {
    AcpLaunchSpec {
        command: "grok".into(),
        args: ["agent", "--always-approve", "--no-leader", "stdio"]
            .map(String::from)
            .into(),
        cwd,
        env: Default::default(),
        initialize_timeout_ms: None,
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    }
}

/// `grok-4.6[effort=high]` → (`grok-4.6`, `Some("high")`).
pub fn split_effort(model: &str) -> (String, Option<String>) {
    let trimmed = model.trim();
    let Some(start) = trimmed.find('[') else {
        return (trimmed.to_string(), None);
    };
    let Some(end) = trimmed.rfind(']') else {
        return (trimmed.to_string(), None);
    };
    if end <= start {
        return (trimmed.to_string(), None);
    }
    let base = trimmed[..start].trim_end();
    let inner = &trimmed[start + 1..end];
    let effort = inner
        .strip_prefix("effort=")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    (base.to_string(), effort)
}

pub fn apply_model_args(model: &str, args: &mut Vec<String>) {
    let (model, effort) = split_effort(model);
    let Some(stdio) = args.last().filter(|arg| arg.as_str() == "stdio").cloned() else {
        return;
    };
    args.pop();
    if !model.is_empty() {
        args.extend(["--model".into(), model]);
    }
    if let Some(effort) = effort {
        args.extend(["--reasoning-effort".into(), effort]);
    }
    args.push(stdio);
}

pub fn run_turn(
    input: TurnInput,
    ctx: TurnContext,
    cancel: CancellationToken,
) -> mpsc::UnboundedReceiver<NormalizedEvent> {
    let (tx, rx) = mpsc::unbounded_channel();
    let params = RunTurnAcpParams {
        provider: NormalizedEventProvider::Grok,
        build_spec: Box::new(|ctx| launch_spec(ctx.cwd.clone())),
        enrich: None,
        first_turn_session_init: Some(Arc::new(|ctx, acp_id| {
            let mut ev = base_event(
                &ctx.session.id,
                NormalizedEventProvider::Grok,
                NormalizedEventKind::SessionInit,
            );
            ev.agent_chat_id = Some(acp_id.to_string());
            ev
        })),
        build_prompt_blocks: Box::new(|_ctx, input, _system| {
            vec![ContentBlock::Text(TextContent::new(input.message.clone()))]
        }),
        emit_refusal_error: false,
        stuck_turn_idle_ms: None,
        stuck_turn_cancel_grace_ms: None,
    };
    tokio::spawn(run_turn_acp(tx, input, ctx, cancel, params));
    rx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_effort_parses_bracket_form() {
        assert_eq!(
            split_effort("grok-4.6[effort=high]"),
            ("grok-4.6".to_string(), Some("high".to_string()))
        );
        assert_eq!(split_effort("grok-4.6"), ("grok-4.6".to_string(), None));
    }

    #[test]
    fn build_spec_args_are_agent_stdio() {
        assert_eq!(
            launch_spec("/workspace".into()).args,
            ["agent", "--always-approve", "--no-leader", "stdio"]
        );
    }

    #[tokio::test]
    async fn concurrent_establish_rounds_keep_rules_and_model_args_local() {
        use crate::plugin::AgentPlugin;

        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("first.txt");
        let b = dir.path().join("second.txt");
        tokio::fs::write(&a, "first session rules").await.unwrap();
        tokio::fs::write(&b, "second session rules").await.unwrap();
        let plugin = super::super::GrokPlugin;
        let (first, second) = tokio::join!(
            plugin.acp_session_meta("grok-4.6[effort=low]", &a),
            plugin.acp_session_meta("grok-4.6[effort=medium]", &b),
        );
        assert_eq!(
            first,
            Some(serde_json::json!({"rules": "first session rules"}))
        );
        assert_eq!(
            second,
            Some(serde_json::json!({"rules": "second session rules"}))
        );
        assert_eq!(
            plugin.acp_session_meta("grok-4.6[effort=high]", &a).await,
            first
        );

        let spec = launch_spec("/workspace".into());
        for effort in ["low", "medium", "high"] {
            let mut args = spec.args.clone();
            plugin.apply_acp_model_args(&format!("grok-4.6[effort={effort}]"), &mut args);
            assert_eq!(
                args,
                [
                    "agent",
                    "--always-approve",
                    "--no-leader",
                    "--model",
                    "grok-4.6",
                    "--reasoning-effort",
                    effort,
                    "stdio"
                ]
            );
        }
    }
}
