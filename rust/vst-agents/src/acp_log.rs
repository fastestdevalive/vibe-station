//! Log lines for failed ACP requests. An ACP error's `data` can hold the
//! prompt, so only its code is logged.

use crate::acp_transport::AcpTransportError;

pub(crate) fn steer_failed(e: &agent_client_protocol::Error) {
    let code = i32::from(e.code);
    tracing::warn!(code, "_session/steering failed; falling back to queue");
}

/// Logged here: the returned error's text holds its `data`, so callers do not
/// log it.
pub(crate) fn config_refused(
    config_id: &str,
    e: agent_client_protocol::Error,
) -> AcpTransportError {
    let code = i32::from(e.code);
    tracing::warn!(%config_id, code, "session/set_config_option refused");
    AcpTransportError::RequestFailed(e.to_string())
}
