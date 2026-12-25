//! Revert: preview, diff and the order of a whole revert (files, harness chat,
//! transcript). See `settle.rs` for what makes it all or nothing.

use std::collections::BTreeSet;
use std::path::PathBuf;

use vst_agents::json_agent_session::fork::ForkTarget;
use vst_agents::json_agent_session::revert::{removed_messages, RevertCommit};
use vst_agents::json_agent_session::JsonAgentSession;
use vst_agents::skill_resolution::flatten_skill_text;
use vst_checkpoints::{CheckpointError, CheckpointService, Plan};
use vst_store::checkpoints::{RevertRecord, RevertState};
use vst_types::rest::revert::{
    ReturnedMessage, RevertBody, RevertDiff, RevertPreview, RevertResult,
};
use vst_types::{ChatMemory, NormalizedEvent, SessionRecord};

use super::{chosen_rows, diff_of, ensure_idle, plan_changed, turn_message, wire_files};
use super::{ChatHistoryError, Failure};
use crate::session_teardown::detached;
use crate::sessions::{now_iso, SessionRoutes};

/// The message a Revert goes back to, and what comes after it.
struct RevertPoint {
    message: NormalizedEvent,
    from_seq: i64,
    rows: Vec<NormalizedEvent>,
    /// The turns that would be removed.
    turn_ids: Vec<String>,
}

impl SessionRoutes {
    /// `GET /sessions/:id/revert/preview`.
    pub async fn revert_preview(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        turn_id: &str,
        caller_session_id: Option<&str>,
    ) -> Result<RevertPreview, ChatHistoryError> {
        self.history_target(id, caller_session_id).await?;
        let agent = self.history_agent(id).await?;
        // A running turn has no checkpoint yet, which would read as "too old".
        ensure_idle(&agent)?;
        let point = revert_point(&agent, turn_id).await?;
        let plan = plan_revert(checkpoints, id, &point).await?;
        Ok(revert_preview_of(&agent, &point, &plan))
    }

    /// `GET /sessions/:id/revert/diff`.
    pub async fn revert_diff(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        turn_id: &str,
        path: &str,
        caller_session_id: Option<&str>,
    ) -> Result<RevertDiff, ChatHistoryError> {
        self.history_target(id, caller_session_id).await?;
        let agent = self.history_agent(id).await?;
        ensure_idle(&agent)?;
        let point = revert_point(&agent, turn_id).await?;
        let plan = plan_revert(checkpoints, id, &point).await?;
        diff_of(checkpoints, &plan, path).await
    }

    /// `POST /sessions/:id/revert`. Runs to completion even if the client goes
    /// away.
    pub async fn revert_session(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        body: RevertBody,
        caller_session_id: Option<&str>,
    ) -> Result<RevertResult, ChatHistoryError> {
        self.history_target(id, caller_session_id).await?;
        let (routes, checkpoints, id) = (self.clone(), checkpoints.clone(), id.to_string());
        detached(
            async move { routes.revert_locked(&checkpoints, &id, body).await },
            ChatHistoryError::Internal,
        )
        .await
    }

    async fn revert_locked(
        &self,
        checkpoints: &CheckpointService,
        id: &str,
        body: RevertBody,
    ) -> Result<RevertResult, ChatHistoryError> {
        let _spawn = self.live.lock_spawn(id).await;
        // Again under the lock: a switch may have run while waiting for it.
        self.history_target(id, None).await?;
        let agent = self.history_agent(id).await?;
        let _held = agent.begin_history_change().await;
        self.ensure_can_change_history(checkpoints, &agent, id)
            .await?;

        let point = revert_point(&agent, &body.turn_id).await?;
        let plan = plan_revert(checkpoints, id, &point).await?;
        let Some(chosen) = chosen_rows(&plan, &body.files) else {
            return Err(plan_changed(revert_preview_of(&agent, &point, &plan)));
        };
        if !chosen.is_empty() && checkpoints.repo_busy(&plan.root).await {
            return Err(ChatHistoryError::RepoBusy);
        }

        let (session, data_dir) = self.session_and_data_dir(id).await?;
        let target = ForkTarget {
            session_id: session.id,
            data_dir,
        };
        let outcome = agent
            .fork_chat_at(&body.turn_id, vst_types::ForkInclude::Before, &target)
            .await
            .map_err(|e| ChatHistoryError::ForkFailed(e.to_string()))?;

        let message = ReturnedMessage {
            text: point.message.text.clone().unwrap_or_default(),
            mentions: point.message.mentions.clone().unwrap_or_default(),
            attachments: point.message.attachments.clone().unwrap_or_default(),
        };
        let mut record = RevertRecord {
            id: vst_agents::util::new_uuid_v4(),
            session_id: id.to_string(),
            state: RevertState::Applying,
            turn_id: body.turn_id.clone(),
            old_chat: agent.chat_ids(),
            new_chat: outcome.ids.clone(),
            old_origin: agent.chat_origin(),
            old_watermark: agent.native_watermark(),
            files: Vec::new(),
            undo_files: Vec::new(),
            replaced_draft: body.replaced_draft,
            message: message.clone(),
            repo_key: plan.repo_key.clone(),
            root: plan.root.to_string_lossy().into_owned(),
        };
        let saved = async {
            record.files = checkpoints
                .prepare(id, &plan.repo_key, &record.id, &chosen)
                .await
                .map_err(ChatHistoryError::internal)?;
            self.store
                .save_revert(&record, &now_iso())
                .await
                .map_err(ChatHistoryError::internal)
        }
        .await;
        if let Err(e) = saved {
            agent.discard_chat(&record.new_chat);
            return Err(e);
        }

        let files_reverted = u32::try_from(chosen.len()).unwrap_or(u32::MAX);
        let applied = async {
            checkpoints
                .write(&plan.repo_key, &plan.root, &record.files)
                .await?;
            agent
                .commit_revert(RevertCommit {
                    revert_id: &record.id,
                    turn_id: &record.turn_id,
                    origin: outcome.origin.as_ref(),
                    memory: outcome.memory,
                    files_reverted,
                })
                .await
                .map_err(Failure::from)
        }
        .await;
        if matches!(applied, Err(Failure::PlanChanged)) {
            // Nothing was written, so there is nothing to put back: a file that
            // now looks as we would have left it is the user's own edit.
            record.files.clear();
        }
        let settled = self.settle(checkpoints, &agent, &record).await;
        match applied {
            Err(Failure::PlanChanged) => {
                settled?;
                let plan = plan_revert(checkpoints, id, &point).await?;
                return Err(plan_changed(revert_preview_of(&agent, &point, &plan)));
            }
            Err(Failure::Other(e)) => {
                settled?;
                return Err(ChatHistoryError::Internal(e));
            }
            Ok(()) => settled?,
        }
        self.register_uploads(id, &message.attachments);
        Ok(RevertResult {
            revert_id: record.id,
            message,
            memory: outcome.memory,
            files_reverted,
        })
    }

    async fn session_and_data_dir(
        &self,
        id: &str,
    ) -> Result<(SessionRecord, PathBuf), ChatHistoryError> {
        let ctx = self.history_target(id, None).await?;
        let Some(session) = ctx.session().cloned() else {
            return Err(ChatHistoryError::NotJson);
        };
        let data_dir = vst_agents::paths::Paths::default().home_session_data_dir(
            &session.home,
            session.worktree_id.as_deref(),
            id,
        );
        Ok((session, data_dir))
    }
}

/// `turn_id`'s message, if the chat can still be reverted to before it.
async fn revert_point(
    agent: &JsonAgentSession,
    turn_id: &str,
) -> Result<RevertPoint, ChatHistoryError> {
    let rows = agent.read_transcript();
    let message = turn_message(agent, &rows, turn_id)?;
    agent.refresh_revert_meta().await;
    let oldest = agent.get_meta().revert.and_then(|r| r.from_seq);
    let from_seq = message
        .log_seq
        .filter(|seq| oldest.is_some_and(|oldest| *seq >= oldest))
        .ok_or(ChatHistoryError::RevertUnavailable)?;
    let turn_ids: BTreeSet<String> = rows
        .iter()
        .filter(|e| e.log_seq.is_some_and(|seq| seq >= from_seq))
        .filter_map(|e| e.turn_id.clone())
        .collect();
    Ok(RevertPoint {
        message,
        from_seq,
        rows,
        turn_ids: turn_ids.into_iter().collect(),
    })
}

async fn plan_revert(
    checkpoints: &CheckpointService,
    id: &str,
    point: &RevertPoint,
) -> Result<Plan, ChatHistoryError> {
    checkpoints
        .plan_revert(id, &point.turn_ids)
        .await
        .map_err(|e| match e {
            CheckpointError::NoCheckpoint | CheckpointError::RootChanged => {
                ChatHistoryError::RevertUnavailable
            }
            e => ChatHistoryError::internal(e),
        })
}

fn revert_preview_of(agent: &JsonAgentSession, point: &RevertPoint, plan: &Plan) -> RevertPreview {
    RevertPreview {
        turn_id: point.message.turn_id.clone().unwrap_or_default(),
        message_text: flatten_skill_text(point.message.text.as_deref().unwrap_or_default()),
        messages_removed: removed_messages(&point.rows, point.from_seq),
        memory: agent
            .get_meta()
            .chat_memory
            .unwrap_or(ChatMemory::Approximate),
        files: wire_files(plan),
    }
}
