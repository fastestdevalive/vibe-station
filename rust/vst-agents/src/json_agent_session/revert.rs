//! The session's half of Revert and Undo: stop new turns from starting, change
//! the transcript in one step, move the chat to other harness ids, and tell the
//! clients.
//!
//! The order of a whole Revert (files, crash record) is the caller's, in
//! `vst-routes`.

use tokio::sync::OwnedMutexGuard;
use vst_store::transcript::NativeWatermark;
use vst_store::transcript_revert::ChatOrigin;
use vst_types::{
    ChatIds, ChatMemory, NormalizedEvent, NormalizedEventKind, RevertCard, ServerEvent,
};

use super::chat_origin::first_turn_done_of;
use super::JsonAgentSession;
use crate::acp_transport::AcpTransport;

#[derive(Debug, thiserror::Error)]
pub enum HistoryError {
    #[error("the message is not in this chat")]
    TurnNotFound,
    #[error("the transcript cannot be opened")]
    Unavailable,
    #[error("transcript write failed")]
    Store(#[from] rusqlite::Error),
}

/// Holds back new turns while the chat's history changes. Dropping it starts
/// whatever was queued meanwhile.
pub struct HistoryChange {
    session: JsonAgentSession,
    guard: Option<OwnedMutexGuard<()>>,
}

impl Drop for HistoryChange {
    fn drop(&mut self) {
        self.session.0.state.lock().unwrap().history_changing = false;
        self.guard = None;
        self.session.kick_drain();
    }
}

/// What a Revert writes into the transcript.
#[derive(Debug)]
pub struct RevertCommit<'a> {
    pub revert_id: &'a str,
    /// The chat goes back to before this turn's message.
    pub turn_id: &'a str,
    pub origin: Option<&'a ChatOrigin>,
    pub memory: ChatMemory,
    pub files_reverted: u32,
}

/// The messages the user loses by reverting to `from_seq`.
pub fn removed_messages(rows: &[NormalizedEvent], from_seq: i64) -> u32 {
    let count = rows
        .iter()
        .filter(|e| e.kind == NormalizedEventKind::User)
        .filter(|e| e.log_seq.is_some_and(|seq| seq >= from_seq))
        .filter(|e| e.silent != Some(true) && e.cancelled != Some(true))
        .count();
    u32::try_from(count).unwrap_or(u32::MAX)
}

impl JsonAgentSession {
    /// Take the history lock: no turn starts until the result is dropped.
    pub async fn begin_history_change(&self) -> HistoryChange {
        let guard = self.0.history_lock.clone().lock_owned().await;
        self.0.state.lock().unwrap().history_changing = true;
        HistoryChange {
            session: self.clone(),
            guard: Some(guard),
        }
    }

    /// Held by a user send while it enqueues, so that it lands wholly before
    /// or after a Revert. Turns still start.
    pub async fn begin_send(&self) -> OwnedMutexGuard<()> {
        self.0.history_lock.clone().lock_owned().await
    }

    /// The harness chat this session continues.
    pub fn chat_ids(&self) -> ChatIds {
        let s = self.0.state.lock().unwrap();
        ChatIds {
            acp_session_id: s.session.acp_session_id.clone(),
            agent_chat_id: s.session.agent_chat_id.clone(),
        }
    }

    /// How far the harness's own history has been imported.
    pub fn native_watermark(&self) -> Option<NativeWatermark> {
        self.with_store(|st| st.get_native_watermark(), None)
    }

    /// Drop a forked chat that was given up. Call once the session has moved to
    /// the chat it keeps.
    pub fn discard_chat(&self, chat: &ChatIds) {
        self.0
            .plugin
            .discard_chat(&self.0.cwd, &self.0.session_id, chat);
    }

    /// Whether Undo is offered has changed: tell the clients.
    pub async fn revert_state_changed(&self) {
        self.refresh_revert_meta().await;
        self.emit_meta();
    }

    /// The commit point of a Revert: hide the rows from the turn on, add the
    /// divider card and set the chat's origin, then tell the clients.
    ///
    /// # Errors
    /// [`HistoryError`]; nothing is changed then.
    pub async fn commit_revert(&self, revert: RevertCommit<'_>) -> Result<(), HistoryError> {
        let row_id = format!("revert-{}", revert.revert_id);
        let mut card = NormalizedEvent {
            turn_id: Some(row_id.clone()),
            ..Default::default()
        };
        let mut card = self.new_event(NormalizedEventKind::Revert, &mut card);
        card.id = row_id;
        let removed = self.with_store(
            |st| {
                let from_seq = st
                    .first_seq_of_turn(revert.turn_id)
                    .ok_or(HistoryError::TurnNotFound)?;
                let users = st.read_user_rows();
                let reverted_to = users
                    .iter()
                    .find(|e| e.log_seq == Some(from_seq))
                    .map(|e| e.ts.clone())
                    .unwrap_or_default();
                let messages_removed = removed_messages(&users, from_seq);
                card.revert_card = Some(RevertCard {
                    revert_id: revert.revert_id.to_string(),
                    reverted_to,
                    messages_removed,
                    files_reverted: revert.files_reverted,
                    memory: revert.memory,
                });
                Ok(st.commit_revert(from_seq, revert.revert_id, &mut card, revert.origin)?)
            },
            Err(HistoryError::Unavailable),
        )?;
        self.announce_history_change(removed, false, Some(&card))
            .await;
        Ok(())
    }

    /// The commit point of an Undo: the reverted rows come back and everything
    /// since the Revert is hidden.
    ///
    /// # Errors
    /// [`HistoryError`]; nothing is changed then.
    pub async fn commit_undo(
        &self,
        revert_id: &str,
        origin: Option<&ChatOrigin>,
        watermark: Option<&NativeWatermark>,
    ) -> Result<(), HistoryError> {
        let removed = self.with_store(
            |st| Ok(st.commit_undo(revert_id, origin, watermark)?),
            Err::<_, HistoryError>(HistoryError::Unavailable),
        )?;
        self.announce_history_change(removed, true, None).await;
        Ok(())
    }

    /// Whether the Revert reached its commit point and was not undone.
    ///
    /// # Errors
    /// [`HistoryError`] when the transcript cannot be read.
    pub fn revert_card_live(&self, revert_id: &str) -> Result<bool, HistoryError> {
        self.with_store(
            |st| Ok(st.revert_card_live(revert_id)?),
            Err(HistoryError::Unavailable),
        )
    }

    /// Continue as another harness chat (`None`s = a fresh one). The running
    /// agent process still holds the old chat, so it is disposed. Safe to
    /// repeat.
    ///
    /// # Errors
    /// The new ids could not be stored.
    pub async fn swap_chat_ids(&self, ids: &ChatIds) -> vst_store::StoreResult<()> {
        let connection = {
            let mut s = self.0.state.lock().unwrap();
            s.session.acp_session_id = ids.acp_session_id.clone();
            s.session.agent_chat_id = ids.agent_chat_id.clone();
            s.connection.take()
        };
        if let Some(connection) = connection {
            connection.dispose().await;
        }
        let ids = ids.clone();
        self.try_mutate_session_field(move |session| {
            session.acp_session_id = ids.acp_session_id.clone();
            session.agent_chat_id = ids.agent_chat_id.clone();
        })
        .await?;
        self.0
            .plugin
            .forget_recorded_chat_id(&self.0.scope_root, &self.0.session_id);
        Ok(())
    }

    /// Model, usage, plan and first-turn state as the remaining rows say; a
    /// value only the removed rows had is cleared.
    fn reset_meta_from_transcript(&self) {
        let Some((meta, first_turn_done)) =
            self.with_store(|st| Some((st.last_meta(), first_turn_done_of(st))), None)
        else {
            return;
        };
        {
            let mut s = self.0.state.lock().unwrap();
            s.model = s
                .session
                .model_override
                .clone()
                .or_else(|| s.requested_model.clone())
                .or(meta.model);
            let mut usage = meta.usage;
            super::meta::forget_window_of_other_model(&mut usage, s.requested_model.as_deref());
            s.usage = usage;
            if meta.commands.is_some() {
                s.commands = meta.commands;
            }
            s.first_turn_done = first_turn_done;
        }
        self.reset_plan(meta.plan);
    }

    async fn announce_history_change(
        &self,
        removed_turn_ids: Vec<String>,
        reload: bool,
        card: Option<&NormalizedEvent>,
    ) {
        self.reset_meta_from_transcript();
        self.0.broadcaster.send(ServerEvent::SessionHistoryChanged {
            session_id: self.0.session_id.clone(),
            removed_turn_ids,
            reload,
        });
        if let Some(card) = card {
            self.0.stream.emit_message(card);
        }
        self.refresh_revert_meta().await;
        self.emit_meta();
    }
}
