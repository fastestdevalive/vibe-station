//! Undo: preview, diff and the order of bringing a Revert back. The mirror of
//! `revert.rs`.

use std::path::PathBuf;

use vst_agents::json_agent_session::JsonAgentSession;
use vst_checkpoints::{CheckpointService, Plan};
use vst_store::checkpoints::{RevertRecord, RevertState};
use vst_types::rest::revert::{RevertDiff, UndoBody, UndoPreview, UndoResult};

use super::{chosen_rows, diff_of, plan_changed, wire_files};
use super::{ChatHistoryError, Failure};
use crate::session_teardown::detached;
use crate::sessions::{now_iso, SessionRoutes};

impl SessionRoutes {
    /// `GET /sessions/:id/revert/undo/preview`.
    pub async fn undo_preview(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        caller_session_id: Option<&str>,
    ) -> Result<UndoPreview, ChatHistoryError> {
        self.history_target(id, caller_session_id).await?;
        let agent = self.history_agent(id).await?;
        let record = self.active_revert(id).await?;
        let plan = self.plan_undo(checkpoints, &record).await?;
        Ok(undo_preview_of(&agent, record, &plan))
    }

    /// `GET /sessions/:id/revert/undo/diff`.
    pub async fn undo_diff(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        path: &str,
        caller_session_id: Option<&str>,
    ) -> Result<RevertDiff, ChatHistoryError> {
        self.history_target(id, caller_session_id).await?;
        let record = self.active_revert(id).await?;
        let plan = self.plan_undo(checkpoints, &record).await?;
        diff_of(checkpoints, &plan, path).await
    }

    /// `POST /sessions/:id/revert/undo`. Runs to completion even if the client
    /// goes away.
    pub async fn undo_revert(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        body: UndoBody,
        caller_session_id: Option<&str>,
    ) -> Result<UndoResult, ChatHistoryError> {
        self.history_target(id, caller_session_id).await?;
        let (routes, checkpoints, id) = (self.clone(), checkpoints.clone(), id.to_string());
        detached(
            async move { routes.undo_locked(&checkpoints, &id, body).await },
            ChatHistoryError::Internal,
        )
        .await
    }

    async fn undo_locked(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        body: UndoBody,
    ) -> Result<UndoResult, ChatHistoryError> {
        let _spawn = self.live.lock_spawn(id).await;
        self.history_target(id, None).await?;
        let agent = self.history_agent(id).await?;
        let _held = agent.begin_history_change().await;
        self.ensure_can_change_history(checkpoints, &agent, id)
            .await?;

        let mut record = self.active_revert(id).await?;
        if record.id != body.revert_id {
            return Err(ChatHistoryError::UndoExpired);
        }
        let plan = self.plan_undo(checkpoints, &record).await?;
        let Some(chosen) = chosen_rows(&plan, &body.files) else {
            return Err(plan_changed(undo_preview_of(&agent, record, &plan)));
        };
        if !chosen.is_empty() && checkpoints.repo_busy(&plan.root).await {
            return Err(ChatHistoryError::RepoBusy);
        }

        // Its own pin, so the Revert's stays.
        let pin = format!("undo-{}", record.id);
        record.undo_files = checkpoints
            .prepare(id, &plan.repo_key, &pin, &chosen)
            .await
            .map_err(ChatHistoryError::internal)?;
        record.state = RevertState::Undoing;
        self.store
            .save_revert(&record, &now_iso())
            .await
            .map_err(ChatHistoryError::internal)?;

        let applied = async {
            checkpoints
                .write(&plan.repo_key, &plan.root, &record.undo_files)
                .await?;
            agent
                .commit_undo(
                    &record.id,
                    record.old_origin.as_ref(),
                    record.old_watermark.as_ref(),
                )
                .await
                .map_err(Failure::from)
        }
        .await;
        if matches!(applied, Err(Failure::PlanChanged)) {
            // As in Revert: nothing was written, so nothing is put back.
            record.undo_files.clear();
        }
        let settled = self.settle(checkpoints, &agent, &record).await;
        match applied {
            Err(Failure::PlanChanged) => {
                settled?;
                record.state = RevertState::Active;
                let plan = self.plan_undo(checkpoints, &record).await?;
                Err(plan_changed(undo_preview_of(&agent, record, &plan)))
            }
            Err(Failure::Other(e)) => {
                settled?;
                Err(ChatHistoryError::Internal(e))
            }
            Ok(()) => settled.map(|()| UndoResult { ok: true }),
        }
    }

    async fn plan_undo(
        &self,
        checkpoints: &CheckpointService,
        record: &RevertRecord,
    ) -> Result<Plan, ChatHistoryError> {
        checkpoints
            .plan_undo(
                &record.repo_key,
                &PathBuf::from(&record.root),
                &record.files,
            )
            .await
            .map_err(ChatHistoryError::internal)
    }

    /// The Revert that Undo is offered for.
    async fn active_revert(&self, id: &str) -> Result<RevertRecord, ChatHistoryError> {
        self.store
            .latest_revert(id)
            .await
            .map_err(ChatHistoryError::internal)?
            .filter(|record| record.state == RevertState::Active)
            .ok_or(ChatHistoryError::UndoExpired)
    }
}

fn undo_preview_of(agent: &JsonAgentSession, record: RevertRecord, plan: &Plan) -> UndoPreview {
    let messages_restored = agent
        .read_transcript()
        .into_iter()
        .filter_map(|e| e.revert_card)
        .find(|card| card.revert_id == record.id)
        .map_or(0, |card| card.messages_removed);
    UndoPreview {
        revert_id: record.id,
        messages_restored,
        files: wire_files(plan),
        message: record.message,
        replaced_draft: record.replaced_draft,
    }
}
