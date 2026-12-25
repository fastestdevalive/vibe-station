//! How long Undo lasts, as the rest of the routes see it: a user send ends it,
//! and while it lasts the chat cannot be moved to another mode, account or
//! channel.

use vst_agents::json_agent_session::JsonAgentSession;
use vst_store::checkpoints::RevertState;

use crate::sessions::{ResetError, SessionRoutes};

/// What a refused switch says (code `undo_available`).
pub const UNDO_AVAILABLE: &str = "Undo the revert or send a message first";

impl SessionRoutes {
    /// Whether an Undo is offered, or a Revert or Undo is not finished.
    pub(crate) async fn undo_available(&self, id: &str) -> bool {
        let latest = self.store.latest_revert(id).await.unwrap_or_else(|e| {
            tracing::warn!(session_id = id, error = %e, "revert record not read");
            None
        });
        latest.is_some_and(|r| !matches!(r.state, RevertState::Undone | RevertState::Expired))
    }

    /// A reset archives the session and releases its revert records. It waits
    /// for an unfinished revert, and while Undo is offered only a plain "start
    /// fresh" may drop it: `switches_or_carries` is refused.
    pub(crate) async fn ensure_reset_allowed(
        &self,
        id: &str,
        switches_or_carries: bool,
    ) -> Result<(), ResetError> {
        let latest = self
            .store
            .latest_revert(id)
            .await
            .map_err(|e| ResetError::Internal(e.to_string()))?;
        match latest.map(|r| r.state) {
            Some(state) if state.in_flight() => Err(ResetError::SessionBusy(
                "A revert of this chat is not finished yet.".to_string(),
            )),
            Some(RevertState::Active) if switches_or_carries => Err(ResetError::UndoAvailable),
            _ => Ok(()),
        }
    }

    /// A user send was accepted: the offered Undo ends.
    pub(crate) async fn expire_undo(&self, agent: &JsonAgentSession, id: &str) {
        let Ok(Some(record)) = self.store.latest_revert(id).await else {
            return;
        };
        if record.state != RevertState::Active {
            return;
        }
        match self
            .store
            .set_revert_state(&record.id, RevertState::Expired)
            .await
        {
            Ok(()) => agent.revert_state_changed().await,
            Err(e) => tracing::warn!(session_id = id, error = %e, "undo not expired"),
        }
    }
}
