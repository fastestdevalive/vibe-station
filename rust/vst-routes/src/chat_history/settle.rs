//! What makes Revert and Undo all or nothing.
//!
//! A Revert writes its record (`applying`), then the files, then commits the
//! transcript. **The commit of the transcript decides**: `settle` looks at the
//! record and at whether the card row is there, and leaves files, rows and chat
//! ids all old or all new. It runs after success, after any failure and at
//! boot, and may run twice. Undo mirrors it (`undoing`). If it fails, the record
//! stays and the next Revert, Undo or user send tries again.

use std::path::PathBuf;

use vst_agents::json_agent_session::JsonAgentSession;
use vst_checkpoints::CheckpointService;
use vst_store::checkpoints::{RevertRecord, RevertState};
use vst_types::ChatIds;

use super::{ensure_idle, ChatHistoryError};
use crate::sessions::{ChatRouteError, SessionRoutes};

impl SessionRoutes {
    /// Make a half-done Revert or Undo whole: see the module doc.
    pub(super) async fn settle(
        &self,
        checkpoints: &CheckpointService,
        agent: &JsonAgentSession,
        record: &RevertRecord,
    ) -> Result<(), ChatHistoryError> {
        // "Could not look" must not read as "not committed": keep the record.
        let committed = agent
            .revert_card_live(&record.id)
            .map_err(ChatHistoryError::internal)?;
        let next = match (record.state, committed) {
            // The Revert did not happen.
            (RevertState::Applying, false) => {
                self.put_back(checkpoints, record, &record.files).await?;
                give_up_chats(agent, record);
                None
            }
            (RevertState::Applying, true) => {
                agent
                    .swap_chat_ids(&record.new_chat)
                    .await
                    .map_err(ChatHistoryError::internal)?;
                self.clear_last_line(&record.session_id).await;
                agent.seal_native_watermark().await;
                agent.dismiss_notice_slot();
                Some(RevertState::Active)
            }
            // The Undo did not happen.
            (RevertState::Undoing, true) => {
                self.put_back(checkpoints, record, &record.undo_files)
                    .await?;
                Some(RevertState::Active)
            }
            (RevertState::Undoing, false) => {
                give_up_chats(agent, record);
                agent
                    .swap_chat_ids(&record.old_chat)
                    .await
                    .map_err(ChatHistoryError::internal)?;
                self.clear_last_line(&record.session_id).await;
                Some(RevertState::Undone)
            }
            _ => return Ok(()),
        };
        match next {
            Some(state) => self.store.set_revert_state(&record.id, state).await,
            None => self.store.delete_revert(&record.id).await,
        }
        .map_err(ChatHistoryError::internal)?;
        agent.revert_state_changed().await;
        Ok(())
    }

    /// The session row's line may quote text the history change just hid.
    async fn clear_last_line(&self, session_id: &str) {
        let Some(sink) = self.json_registry.activity_sink() else {
            return;
        };
        if let Some((_, session)) = self.store.find_session(session_id).await {
            sink.clear_line(&session.home, session_id).await;
        }
    }

    /// At boot, before serving: finish what a crash left half done.
    pub async fn settle_reverts(&self, checkpoints: &CheckpointService) {
        // Kept so that a later send can retry; the first call wins.
        let _ = self.live.checkpoints.set(checkpoints.clone());
        let records = match self.store.reverts_in_flight().await {
            Ok(records) => records,
            Err(e) => {
                tracing::warn!("[vst] unfinished reverts not read: {e}");
                return;
            }
        };
        for record in records {
            let settled = match self.history_agent(&record.session_id).await {
                Ok(agent) => self.settle(checkpoints, &agent, &record).await,
                Err(e) => Err(e),
            };
            if let Err(e) = settled {
                tracing::warn!(session_id = %record.session_id, error = %e, "[vst] revert not settled");
            }
        }
    }

    /// Retry what an earlier Revert or Undo could not finish. The caller holds
    /// the history lock. On failure nothing else may be done with the chat.
    pub(super) async fn finish_unfinished(
        &self,
        checkpoints: &CheckpointService,
        agent: &JsonAgentSession,
        id: &str,
    ) -> Result<(), ChatHistoryError> {
        let latest = self
            .store
            .latest_revert(id)
            .await
            .map_err(ChatHistoryError::internal)?;
        let Some(record) = latest.filter(|r| r.state.in_flight()) else {
            return Ok(());
        };
        ensure_idle(agent)?;
        self.settle(checkpoints, agent, &record).await.map_err(|e| {
            ChatHistoryError::Internal(format!("An earlier revert could not be finished: {e}"))
        })
    }

    /// [`Self::finish_unfinished`] before a user send.
    pub(crate) async fn finish_unfinished_before_send(
        &self,
        agent: &JsonAgentSession,
        id: &str,
    ) -> Result<(), ChatRouteError> {
        // Unset only when `settle_reverts` never ran, as in tests without it.
        let Some(checkpoints) = self.live.checkpoints.get() else {
            return Ok(());
        };
        self.finish_unfinished(checkpoints, agent, id)
            .await
            .map_err(|e| ChatRouteError::SessionBusy(e.to_string()))
    }

    async fn put_back(
        &self,
        checkpoints: &CheckpointService,
        record: &RevertRecord,
        writes: &[vst_checkpoints::FileWrite],
    ) -> Result<(), ChatHistoryError> {
        if writes.is_empty() {
            return Ok(());
        }
        checkpoints
            .put_back(&record.repo_key, &PathBuf::from(&record.root), writes)
            .await
            .map_err(|e| {
                ChatHistoryError::Internal(format!(
                    "{} files could not be put back: {e}",
                    writes.len()
                ))
            })
    }
}

/// Discard every chat but the one the record goes back to.
fn give_up_chats(agent: &JsonAgentSession, record: &RevertRecord) {
    let given_up: [ChatIds; 2] = [agent.chat_ids(), record.new_chat.clone()];
    for chat in given_up {
        if chat != record.old_chat {
            agent.discard_chat(&chat);
        }
    }
}
