//! `POST /sessions/:id/undone` — resume a `done` session with no message.

use vst_types::domain::LifecycleState;
use vst_types::rest::sessions::SessionUndoneResponse;

use crate::sessions::{find_session_context, ResumeError, SessionContext, SessionRoutes};

#[derive(Debug)]
pub enum UndoneError {
    NotFound(String),
    NotDone(String),
    Resume(ResumeError),
}

impl SessionRoutes {
    /// `POST /sessions/:id/undone` — bring a `done` session back to a live
    /// state without sending a message. Rejects non-`done` sessions with
    /// `400 not_done`.
    pub async fn undone_session(&self, id: &str) -> Result<SessionUndoneResponse, UndoneError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| UndoneError::NotFound(format!("Session '{id}' not found")))?;

        let session = match &ctx {
            SessionContext::Worktree { session, .. }
            | SessionContext::Direct { session, .. }
            | SessionContext::Vibe { session, .. } => session,
            SessionContext::Global { .. } => {
                return Err(UndoneError::NotFound(format!("Session '{id}' not found")));
            }
        };

        if session.archived_at.is_some() {
            return Err(UndoneError::Resume(ResumeError::Archived(
                "Session is archived — start a new session instead".to_string(),
            )));
        }

        if session.lifecycle.state != LifecycleState::Done {
            return Err(UndoneError::NotDone("not_done".to_string()));
        }

        let resumed = self.resume_session(id).await.map_err(UndoneError::Resume)?;
        Ok(SessionUndoneResponse {
            ok: true,
            session: resumed,
        })
    }
}
