//! `_session/steering` — inject a mid-turn user message into the running turn.

use std::time::Duration;

use agent_client_protocol::schema::v1::ContentBlock;
use agent_client_protocol::{Agent, ConnectionTo, JsonRpcRequest, JsonRpcResponse};
use tokio::sync::oneshot;

use crate::acp_transport::SteerOutcome;

/// Request body. Mirrors the TS `steer()` payload:
/// `{ sessionId, prompt: blocks, _meta: { steering: { idleBehavior: "promptRequired" } } }`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, JsonRpcRequest)]
#[request(method = "_session/steering", response = SteeringResponse)]
pub(crate) struct SteeringRequest {
    // ACP wire format is camelCase; without this rename the agent receives
    // `session_id`, rejects the request, and steering silently degrades to queueing.
    #[serde(rename = "sessionId")]
    pub(crate) session_id: String,
    pub(crate) prompt: Vec<ContentBlock>,
    #[serde(rename = "_meta")]
    pub(crate) meta: serde_json::Value,
}

/// The agent reports an `outcome` string (`"injected"` on success; anything
/// else collapses to `PromptRequired`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, JsonRpcResponse)]
pub(crate) struct SteeringResponse {
    #[serde(default)]
    outcome: Option<String>,
}

/// How long the agent has to answer a steer.
const STEER_RPC_TIMEOUT: Duration = Duration::from_secs(10);

/// Write the request now, so it keeps its place among the connection's
/// commands, and answer `reply` from a task: a hung adapter must not delay the
/// cancel or prompt behind it. A dropped `reply` reads as `Unsupported`.
pub(crate) fn start_steer(
    cx: &ConnectionTo<Agent>,
    session_id: Option<String>,
    blocks: Vec<ContentBlock>,
    reply: oneshot::Sender<SteerOutcome>,
) {
    let Some(session_id) = session_id else {
        let _ = reply.send(SteerOutcome::Unsupported);
        return;
    };
    let sent = cx.send_request(SteeringRequest {
        session_id,
        prompt: blocks,
        meta: serde_json::json!({ "steering": { "idleBehavior": "promptRequired" } }),
    });
    // Fails only on a dead connection, which drops `reply`.
    let _ = cx.spawn(async move {
        let response = tokio::time::timeout(STEER_RPC_TIMEOUT, sent.block_task()).await;
        let _ = reply.send(response.map_or(SteerOutcome::TimedOut, outcome_of));
        Ok(())
    });
}

/// An error response or method-not-found is [`SteerOutcome::Unsupported`]; it
/// never propagates as an `Err`.
fn outcome_of(response: Result<SteeringResponse, agent_client_protocol::Error>) -> SteerOutcome {
    match response {
        Ok(resp) if resp.outcome.as_deref() == Some("injected") => SteerOutcome::Injected,
        Ok(resp) => {
            tracing::debug!(outcome = ?resp.outcome, "_session/steering: not injected");
            SteerOutcome::PromptRequired
        }
        Err(e) => {
            tracing::warn!(error = %e, "_session/steering failed; falling back to queue");
            SteerOutcome::Unsupported
        }
    }
}
