//! REST shapes of the Terminal delivery routes.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::terminal_delivery::TerminalDelivery;

/// `POST /worktrees/:id/terminal-deliveries` (and the `/projects/:id` twin).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTerminalDeliveryBody {
    /// Client UUID; becomes the immediate row's id (idempotent by it).
    pub terminal_delivery_id: String,
    pub session_id: String,
    /// Comment thread ids.
    pub thread_ids: Vec<String>,
    pub message: Option<String>,
}

/// `202` body of a terminal delivery create.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CreateTerminalDeliveryResponse {
    pub delivery: TerminalDelivery,
}

/// `GET /sessions/:id/terminal-readiness`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalReadinessWire {
    Ready,
    AwaitingApproval,
    Unknown,
}

impl From<crate::terminal_delivery::TerminalReadiness> for TerminalReadinessWire {
    fn from(r: crate::terminal_delivery::TerminalReadiness) -> Self {
        use crate::terminal_delivery::TerminalReadiness as R;
        match r {
            R::Ready => Self::Ready,
            R::AwaitingApproval => Self::AwaitingApproval,
            R::Unknown => Self::Unknown,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalReadinessResponse {
    pub readiness: TerminalReadinessWire,
}
