//! Comments riding a queued turn (Rich Chat delivery).
//!
//! `vst-review` owns the comments; a queued turn only carries their `sendId`
//! and what the transcript keeps. This module is the engine's side of the
//! [`CommentSends`] seam in `vst-types` (so `vst-agents` has no edge on
//! `vst-review`):
//!
//! - the turn's `user` row is written when it leaves the queue
//!   ([`persist_turn_row`](JsonAgentSession::persist_turn_row)); the drain then
//!   finishes the send before the agent gets the turn
//!   ([`finish_comments`](JsonAgentSession::finish_comments));
//! - cancel paths hand send ids to
//!   [`cancel_sends`](JsonAgentSession::cancel_sends);
//! - the reset path moves the comments out of / back into a turn.
//!
//! A turn with comments is steered like any other: the steered text carries the
//! block and the send is finished on delivery. A failed steer leaves the send
//! alone, since the turn is still queued.

use std::collections::HashMap;
use std::sync::Arc;

use vst_types::artifacts::ScopeKey;
use vst_types::comment_format::append_block;
use vst_types::comment_threads::CommentTurn;
use vst_types::{CommentSends, SentComments};

use super::events::EmitUserEventOpts;
use super::{JsonAgentSession, QueuedTurn};

impl JsonAgentSession {
    /// Attach the comments owner (first call wins).
    pub fn attach_comment_sends(&self, sends: Arc<dyn CommentSends>) {
        let _ = self.0.comment_sends.set(sends);
    }

    /// The turns that carried comments, as the comment owner shows them.
    pub fn comment_turns(&self, turn_ids: &[String]) -> HashMap<String, CommentTurn> {
        let active = self.active_turn_id();
        self.with_store(
            |st| {
                turn_ids
                    .iter()
                    .filter_map(|id| Some((id.clone(), st.comment_turn(id, active.as_deref())?)))
                    .collect()
            },
            HashMap::new(),
        )
    }

    /// Tell the comment owner that a turn ended (the verb runs unpolled).
    pub(super) fn comments_turn_ended(&self) {
        if let Some(sends) = self.0.comment_sends.get() {
            let session_id = self.0.state.lock().unwrap().session.id.clone();
            drop(sends.turn_ended(&session_id));
        }
    }

    /// Where this session's comments live; a Vibe has none.
    fn comment_scope(&self) -> Option<ScopeKey> {
        let s = self.0.state.lock().unwrap();
        match &s.worktree {
            Some(worktree) => Some(ScopeKey::worktree(worktree.id.clone())),
            None => s.home.project().map(|p| ScopeKey::project(p.id.clone())),
        }
    }

    /// Append the comment block to a turn's message (run time, after skill
    /// resolution, attachments and the mention block; line 1 is never touched).
    pub(super) async fn append_comment_block(
        &self,
        message: String,
        comments: &SentComments,
    ) -> String {
        let (Some(sends), Some(scope)) = (self.0.comment_sends.get(), self.comment_scope()) else {
            return message;
        };
        let block = sends.render_block(&scope, comments).await;
        append_block(&message, &block)
    }

    /// The turn's `user` row is written and the agent is about to get the turn.
    pub(super) async fn finish_comments(&self, turn: &QueuedTurn) {
        self.finish_send(turn.comments.as_ref(), &turn.turn_id)
            .await;
    }

    /// Mark `comments` sent in `turn_id`.
    pub(super) async fn finish_send(&self, comments: Option<&SentComments>, turn_id: &str) {
        let (Some(comments), Some(sends)) = (comments, self.0.comment_sends.get()) else {
            return;
        };
        let session_id = self.0.state.lock().unwrap().session.id.clone();
        if let Err(e) = sends
            .finish_send(&comments.send_id, &session_id, Some(turn_id))
            .await
        {
            tracing::warn!(
                "[vst] finishing comment send {} failed: {}",
                comments.send_id,
                e.code()
            );
        }
    }

    /// The agent has the steered text, so its send is finished even when the
    /// row could not be written. Only a released session gives it back.
    pub(super) async fn settle_steered(
        &self,
        comments: Option<&SentComments>,
        turn_id: &str,
        persisted: bool,
    ) {
        if persisted || !self.is_released() {
            self.finish_send(comments, turn_id).await;
        } else {
            self.cancel_sends(comments.map(|c| c.send_id.clone()));
        }
    }

    /// Give back the comments of turns that will not run. The verb runs whether
    /// or not its future is polled. Call with the state lock dropped.
    pub(super) fn cancel_sends(&self, send_ids: impl IntoIterator<Item = String>) {
        let Some(sends) = self.0.comment_sends.get() else {
            return;
        };
        for send_id in send_ids {
            if tokio::runtime::Handle::try_current().is_err() {
                tracing::warn!("[vst] comment turn cancelled outside a runtime; left for boot");
                return;
            }
            drop(sends.cancel_send(&send_id));
        }
    }

    /// Persist the `user` row of a turn that is leaving the queue. Returns
    /// whether it reached the transcript; if not, its comments go back to
    /// drafts and the turn must not carry them on.
    pub(super) fn persist_turn_row(&self, turn: &QueuedTurn) -> bool {
        let persisted = self.emit_turn_row(turn);
        if !persisted {
            self.cancel_sends(turn.comments.iter().map(|c| c.send_id.clone()));
        }
        persisted
    }

    /// [`persist_turn_row`](Self::persist_turn_row) without giving the comments back.
    pub(super) fn emit_turn_row(&self, turn: &QueuedTurn) -> bool {
        self.emit_turn_row_steered(turn, None)
    }

    /// [`emit_turn_row`](Self::emit_turn_row) for a queued turn that was
    /// steered into the running turn `steered_into`.
    pub(super) fn emit_turn_row_steered(
        &self,
        turn: &QueuedTurn,
        steered_into: Option<String>,
    ) -> bool {
        self.emit_user_event(
            &turn.turn_id,
            &turn.raw_message,
            &turn.attachments,
            EmitUserEventOpts {
                silent: turn.silent,
                mentions: turn.mentions.clone(),
                comments: turn.comments.clone(),
                client_message_id: turn.client_message_id.clone(),
                steered_into,
                ..Default::default()
            },
        )
    }

    /// Take a turn's comments out of it (reset path), whether it is still queued
    /// or held for editing. The send stays `sending`: the caller moves or
    /// cancels it. A second call returns `None`.
    pub fn take_comments(&self, turn_id: &str) -> Option<SentComments> {
        let mut s = self.0.state.lock().unwrap();
        if let Some(t) = s.queue.iter_mut().find(|t| t.turn_id == turn_id) {
            return t.comments.take();
        }
        s.holds
            .get_mut(turn_id)
            .and_then(|h| h.turn.comments.take())
    }

    /// The comments of the turns still in the queue, without taking them (the
    /// reset's up-front size check for a Terminal target).
    pub fn queued_comments(&self) -> Vec<SentComments> {
        let s = self.0.state.lock().unwrap();
        s.queue.iter().filter_map(|t| t.comments.clone()).collect()
    }

    /// Give taken comments back to their turn (a failed or cancelled reset).
    /// `false` when the turn is gone or already carries some: the caller then
    /// cancels the send itself.
    pub fn restore_comments(&self, turn_id: &str, comments: SentComments) -> bool {
        let mut s = self.0.state.lock().unwrap();
        let turn = match s.queue.iter_mut().find(|t| t.turn_id == turn_id) {
            Some(t) => Some(t),
            None => s.holds.get_mut(turn_id).map(|h| &mut h.turn),
        };
        match turn {
            Some(t) if t.comments.is_none() => {
                t.comments = Some(comments);
                true
            }
            _ => false,
        }
    }
}
