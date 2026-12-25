//! Fork, Revert and Undo. This file holds what they share: their errors, which
//! sessions accept them, the checks before a history change and how a message
//! of the chat is looked up.

pub mod fork;
pub mod revert;
mod settle;
pub mod undo;
pub mod undo_window;

use vst_agents::json_agent_chat::{resolve_json_agent, ResolveJsonAgentError};
use vst_agents::json_agent_session::JsonAgentSession;
use vst_checkpoints::{CheckpointError, CheckpointService, Plan, PlannedFile};
use vst_types::rest::revert::{FileChoice, RevertDiff, RevertFile};
use vst_types::{
    Attachment, Channel, LifecycleState, NormalizedEvent, NormalizedEventKind, TaskState,
};

use crate::sessions::{find_session_context, SessionContext, SessionRoutes};

/// Why a Fork, Revert or Undo was refused. [`Self::status`] and [`Self::code`]
/// are the wire contract.
#[derive(Debug, thiserror::Error)]
pub enum ChatHistoryError {
    #[error("Only the user can fork or revert a chat")]
    UserOnly,
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    BadRequest(String),
    #[error("Not a Rich Chat session")]
    NotJson,
    #[error("Session is archived")]
    Archived,
    #[error("Available when the agent finishes")]
    AgentBusy,
    #[error("Background tasks or subagents are still running")]
    TasksRunning,
    #[error("A merge or rebase is in progress in this repository")]
    RepoBusy,
    #[error("This message can no longer be reverted to")]
    RevertUnavailable,
    /// Carries a fresh preview for the dialog.
    #[error("Files changed since the dialog opened")]
    PlanChanged(serde_json::Value),
    #[error("This revert can no longer be undone")]
    UndoExpired,
    #[error("The agent could not fork its chat: {0}")]
    ForkFailed(String),
    #[error("{0}")]
    Internal(String),
}

impl ChatHistoryError {
    pub fn status(&self) -> u16 {
        match self {
            Self::BadRequest(_) => 400,
            Self::UserOnly => 403,
            Self::NotFound(_) => 404,
            Self::ForkFailed(_) => 502,
            Self::Internal(_) => 500,
            _ => 409,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::UserOnly => "user_only",
            Self::NotFound(_) => "not_found",
            Self::BadRequest(_) => "bad_request",
            Self::NotJson => "not_json",
            Self::Archived => "archived",
            Self::AgentBusy => "agent_busy",
            Self::TasksRunning => "tasks_running",
            Self::RepoBusy => "repo_busy",
            Self::RevertUnavailable => "revert_unavailable",
            Self::PlanChanged(_) => "plan_changed",
            Self::UndoExpired => "undo_expired",
            Self::ForkFailed(_) => "fork_failed",
            Self::Internal(_) => "internal",
        }
    }

    /// Any failure the caller cannot act on.
    pub(crate) fn internal(e: impl std::fmt::Display) -> Self {
        Self::Internal(e.to_string())
    }
}

/// Whether nothing is running or waiting to run in this chat.
pub(crate) fn ensure_idle(agent: &JsonAgentSession) -> Result<(), ChatHistoryError> {
    let meta = agent.get_meta();
    let waiting = meta.queue_depth > 0 || !meta.editing_turn_ids.is_empty();
    if !agent.is_settled() || waiting {
        return Err(ChatHistoryError::AgentBusy);
    }
    Ok(())
}

/// The message that began `turn_id`; a steered or cancelled one began none.
pub(crate) fn turn_message(
    agent: &JsonAgentSession,
    rows: &[NormalizedEvent],
    turn_id: &str,
) -> Result<NormalizedEvent, ChatHistoryError> {
    let refused =
        || ChatHistoryError::BadRequest("A steered, cancelled or queued message".to_string());
    let row = rows
        .iter()
        .find(|e| e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(turn_id));
    let Some(row) = row else {
        let meta = agent.get_meta();
        let queued = meta.queued_turn_ids.iter().chain(&meta.editing_turn_ids);
        return Err(if queued.into_iter().any(|id| id == turn_id) {
            refused()
        } else {
            ChatHistoryError::NotFound(format!("Message '{turn_id}' not found"))
        });
    };
    if row.steered_into.is_some() || row.cancelled == Some(true) {
        return Err(refused());
    }
    Ok(row.clone())
}

impl SessionRoutes {
    /// The session a Fork, Revert or Undo works on: a live Rich Chat session,
    /// asked for by the user.
    pub(crate) async fn history_target(
        &self,
        id: &str,
        caller_session_id: Option<&str>,
    ) -> Result<SessionContext, ChatHistoryError> {
        if caller_session_id.is_some() {
            return Err(ChatHistoryError::UserOnly);
        }
        let not_found = || ChatHistoryError::NotFound(format!("Session '{id}' not found"));
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(not_found)?;
        let session = ctx.session().ok_or_else(not_found)?;
        if session.channel != Some(Channel::Json) {
            return Err(ChatHistoryError::NotJson);
        }
        if session.archived_at.is_some() {
            return Err(ChatHistoryError::Archived);
        }
        Ok(ctx)
    }

    pub(crate) async fn history_agent(
        &self,
        id: &str,
    ) -> Result<JsonAgentSession, ChatHistoryError> {
        resolve_json_agent(
            id,
            self.daemon_port,
            &self.store,
            &self.json_registry,
            self.broadcaster.clone(),
        )
        .await
        .map(|resolved| resolved.agent)
        .map_err(|e| match e {
            ResolveJsonAgentError::NotFound { .. } => {
                ChatHistoryError::NotFound(format!("Session '{id}' not found"))
            }
            ResolveJsonAgentError::NotJson { .. } => ChatHistoryError::NotJson,
            ResolveJsonAgentError::ModeError(m) | ResolveJsonAgentError::StoreOpen(m) => {
                ChatHistoryError::Internal(m)
            }
        })
    }

    /// Let `session_id` send these uploads again (the registry is in memory).
    pub(crate) fn register_uploads(&self, session_id: &str, attachments: &[Attachment]) {
        for attachment in attachments {
            let value = serde_json::to_value(attachment).unwrap_or_default();
            self.attachment_registry
                .register_attachment(session_id, &attachment.id, value);
        }
    }

    /// Nothing may be working on the chat or its files.
    pub(super) async fn ensure_can_change_history(
        &self,
        checkpoints: &CheckpointService,
        agent: &JsonAgentSession,
        id: &str,
    ) -> Result<(), ChatHistoryError> {
        self.finish_unfinished(checkpoints, agent, id).await?;
        ensure_idle(agent)?;
        let tasks = agent.task_snapshot().map(|(_, tasks)| tasks);
        let running = tasks
            .iter()
            .flatten()
            .any(|task| task.state == TaskState::Running);
        if running || self.has_running_child(id).await {
            return Err(ChatHistoryError::TasksRunning);
        }
        Ok(())
    }

    /// Whether a session this one started is at work.
    async fn has_running_child(&self, id: &str) -> bool {
        let projects = self.store.get_all_projects().await;
        let vibes = self.store.get_all_vibes().await;
        let in_projects = projects.iter().flat_map(|p| {
            p.direct_sessions
                .iter()
                .chain(p.worktrees.iter().flat_map(|w| &w.sessions))
        });
        let mut children = in_projects
            .chain(vibes.iter().flat_map(|v| &v.chats))
            .filter(|s| s.parent_session_id.as_deref() == Some(id) && s.archived_at.is_none());
        children.any(|child| {
            child.lifecycle.state == LifecycleState::Working
                || self
                    .json_registry
                    .get(&child.id)
                    .is_some_and(|a| !a.is_settled())
        })
    }
}

/// Why the commit of a Revert or Undo did not go through.
pub(super) enum Failure {
    PlanChanged,
    Other(String),
}

impl From<CheckpointError> for Failure {
    fn from(e: CheckpointError) -> Self {
        match e {
            CheckpointError::PlanChanged => Self::PlanChanged,
            e => Self::Other(e.to_string()),
        }
    }
}

impl From<vst_agents::json_agent_session::revert::HistoryError> for Failure {
    fn from(e: vst_agents::json_agent_session::revert::HistoryError) -> Self {
        Self::Other(e.to_string())
    }
}

/// The ticked rows; `None` when one is not in the plan as the user saw it.
pub(super) fn chosen_rows(plan: &Plan, ticked: &[FileChoice]) -> Option<Vec<PlannedFile>> {
    let seen = |file: &PlannedFile, choice: &FileChoice| {
        file.path == choice.path && file.verdict == choice.verdict
    };
    ticked
        .iter()
        .all(|choice| plan.files.iter().any(|file| seen(file, choice)))
        .then(|| {
            plan.files
                .iter()
                .filter(|file| ticked.iter().any(|choice| seen(file, choice)))
                .cloned()
                .collect()
        })
}

pub(super) fn wire_files(plan: &Plan) -> Vec<RevertFile> {
    plan.files
        .iter()
        .map(|file| RevertFile {
            path: file.path.clone(),
            old_path: file.old_path.clone(),
            change: file.change,
            verdict: file.verdict,
            additions: file.additions,
            deletions: file.deletions,
            binary: file.binary,
        })
        .collect()
}

pub(super) fn plan_changed(preview: impl serde::Serialize) -> ChatHistoryError {
    ChatHistoryError::PlanChanged(serde_json::to_value(preview).unwrap_or_default())
}

pub(super) async fn diff_of(
    checkpoints: &CheckpointService,
    plan: &Plan,
    path: &str,
) -> Result<RevertDiff, ChatHistoryError> {
    let diff = checkpoints
        .plan_diff(plan, path)
        .await
        .map_err(ChatHistoryError::internal)?
        .ok_or_else(|| ChatHistoryError::NotFound(format!("No change for '{path}'")))?;
    Ok(RevertDiff {
        old_text: diff.old_text,
        new_text: diff.new_text,
        omitted: diff.omitted,
    })
}
