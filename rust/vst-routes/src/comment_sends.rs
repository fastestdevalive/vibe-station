//! How the session routes call the comments owner ([`CommentSends`]): beginning
//! a send with its drop guard, cancelling one, and moving the scheduled rows of
//! a reset. Split from `sessions.rs`.

use std::sync::Arc;

use vst_types::artifacts::ScopeKey;
use vst_types::{BeginSend, CancelSendOnDrop, CommentError, CommentSends, SentComments};

use crate::sessions::{ChatRouteError, SessionContext, SessionRoutes};

/// The scope whose comments a send from this session takes.
pub(crate) fn comment_scope(ctx: &SessionContext, id: &str) -> Result<ScopeKey, ChatRouteError> {
    match ctx {
        SessionContext::Worktree { worktree, .. } => Ok(ScopeKey::worktree(worktree.id.clone())),
        SessionContext::Direct { project, .. } => Ok(ScopeKey::project(project.id.clone())),
        SessionContext::Vibe { .. } => {
            Err(ChatRouteError::Comment(CommentError::UnsupportedForVibe))
        }
        SessionContext::Global { .. } => Err(ChatRouteError::NotFound(format!(
            "Session '{id}' not found"
        ))),
    }
}

impl SessionRoutes {
    pub(crate) fn comment_sends(&self) -> Result<Arc<dyn CommentSends>, CommentError> {
        self.json_registry
            .comment_sends()
            .ok_or(CommentError::Unavailable)
    }

    /// Mark the drafts of `thread_ids` `sending`. The guard cancels the send
    /// unless disarmed once something else owns it.
    pub(crate) async fn begin_comments(
        &self,
        send_id: &str,
        scope: ScopeKey,
        session_id: &str,
        thread_ids: Vec<String>,
        max_bytes: usize,
    ) -> Result<(SentComments, CancelSendOnDrop), CommentError> {
        let sends = self.comment_sends()?;
        let comments = sends
            .begin_send(BeginSend {
                send_id: send_id.to_string(),
                scope,
                session_id: session_id.to_string(),
                thread_ids,
                max_bytes,
            })
            .await?;
        Ok((comments, CancelSendOnDrop::new(sends, send_id)))
    }

    /// Give a send's comments back to drafts. Idempotent.
    pub(crate) async fn cancel_comments(&self, send_id: &str) {
        let Ok(sends) = self.comment_sends() else {
            return;
        };
        if let Err(e) = sends.cancel_send(send_id).await {
            tracing::warn!(
                "[vst] cancelling comment send {send_id} failed: {}",
                e.code()
            );
        }
    }

    /// Move a reset session's scheduled rows to its replacement, the sends of
    /// the moved rows with them.
    pub(crate) async fn move_scheduled_messages(
        &self,
        old_id: &str,
        new_id: &str,
        now: &str,
    ) -> usize {
        let mut rows = self
            .store
            .list_pending_scheduled_messages(old_id)
            .await
            .unwrap_or_default();
        rows.extend(
            self.store
                .list_failed_scheduled_messages(old_id)
                .await
                .unwrap_or_default(),
        );
        let Ok(moved) = self
            .store
            .reassign_scheduled_messages(old_id, new_id, now)
            .await
        else {
            return 0;
        };
        let Ok(sends) = self.comment_sends() else {
            return moved;
        };
        for row in rows.into_iter().filter(|r| r.with_comments) {
            let now_on = self.store.get_scheduled_message(&row.id).await;
            if matches!(now_on, Ok(Some(r)) if r.session_id == new_id) {
                sends.move_send(&row.id, new_id).await;
            }
        }
        moved
    }
}
