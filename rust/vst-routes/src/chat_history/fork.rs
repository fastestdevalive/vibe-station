//! `POST /sessions/:id/fork`: a new session that continues this chat from
//! before a message, or from after its reply. It shares the working directory
//! and changes no files; the source chat is left as it is.

use vst_agents::json_agent_chat::{start_json_create_turn, StartJsonCreateTurnOpts};
use vst_agents::json_agent_session::fork::{copy_upload, ForkOutcome, ForkTarget};
use vst_agents::json_agent_session::JsonAgentSession;
use vst_agents::paths::Paths as AgentPaths;
use vst_git::session_id::{generate_session_id, tmux_name_for_session};
use vst_types::events::ServerEvent;
use vst_types::rest::revert::{ForkBody, ForkResult, ReturnedMessage};
use vst_types::{
    ForkInclude, HomeId, LifecycleState, NormalizedEvent, SessionLifecycle, SessionRecord,
    SessionType,
};

use crate::chat_history::{ensure_idle, turn_message, ChatHistoryError};
use crate::session_teardown::detached;
use crate::sessions::{
    find_session_context, ms_now, now_iso, serialize_session, transcript_ref_for_direct,
    transcript_ref_for_worktree, SessionContext, SessionRoutes,
};
use crate::vibe_sessions::transcript_ref_for_vibe;

impl SessionRoutes {
    /// Runs to completion even if the client goes away.
    pub async fn fork_session(
        &self,
        id: &str,
        body: ForkBody,
        caller_session_id: Option<&str>,
    ) -> Result<ForkResult, ChatHistoryError> {
        let ctx = self.history_target(id, caller_session_id).await?;
        let routes = self.clone();
        detached(
            async move { routes.fork_from(ctx, body).await },
            ChatHistoryError::Internal,
        )
        .await
    }

    async fn fork_from(
        &self,
        ctx: SessionContext,
        body: ForkBody,
    ) -> Result<ForkResult, ChatHistoryError> {
        let Some(source) = ctx.session() else {
            return Err(ChatHistoryError::NotJson);
        };
        let agent = self.history_agent(&source.id).await?;
        // No turn starts on the source while it is being copied.
        let _held = agent.begin_history_change().await;
        ensure_idle(&agent)?;
        let row = turn_message(&agent, &agent.read_transcript(), &body.turn_id)?;

        let record = forked_record(&ctx, source);
        let target = ForkTarget {
            session_id: record.id.clone(),
            data_dir: AgentPaths::default().home_session_data_dir(
                &record.home,
                record.worktree_id.as_deref(),
                &record.id,
            ),
        };
        let outcome = agent
            .fork_chat_at(&body.turn_id, body.include, &target)
            .await
            .map_err(|e| ChatHistoryError::ForkFailed(e.to_string()));
        let message = (body.include == ForkInclude::Before).then_some(row);
        let created = match outcome {
            Ok(outcome) => {
                self.create_forked(&ctx, &agent, record, &target, outcome, message)
                    .await
            }
            Err(e) => Err(e),
        };
        if created.is_err() {
            let _ = tokio::fs::remove_dir_all(&target.data_dir).await;
            let _ = self
                .store
                .clear_session_permissions(&target.session_id)
                .await;
        }
        created
    }

    /// Fill the new session's data dir, then make it exist.
    async fn create_forked(
        &self,
        ctx: &SessionContext,
        agent: &JsonAgentSession,
        mut record: SessionRecord,
        target: &ForkTarget,
        outcome: ForkOutcome,
        message: Option<NormalizedEvent>,
    ) -> Result<ForkResult, ChatHistoryError> {
        record.acp_session_id = outcome.ids.acp_session_id;
        record.agent_chat_id = outcome.ids.agent_chat_id;
        let mut uploads = agent
            .copy_rows_up_to(target, outcome.cut_seq, outcome.origin.as_ref())
            .map_err(ChatHistoryError::internal)?;
        let message = match message {
            Some(row) => {
                let mut attachments = row.attachments.unwrap_or_default();
                for attachment in &mut attachments {
                    copy_upload(attachment, &target.data_dir)
                        .map_err(ChatHistoryError::internal)?;
                }
                uploads.extend(attachments.clone());
                Some(ReturnedMessage {
                    text: row.text.unwrap_or_default(),
                    mentions: row.mentions.unwrap_or_default(),
                    attachments,
                })
            }
            None => None,
        };
        let source_id = ctx.session().map(|s| s.id.as_str()).unwrap_or_default();
        self.store
            .copy_session_permission_choice(source_id, &record.id)
            .await
            .map_err(ChatHistoryError::internal)?;
        self.insert_forked(ctx, record.clone()).await?;
        self.register_uploads(&record.id, &uploads);
        self.announce_forked(&record).await;

        let session = match find_session_context(&self.store, &record.id).await {
            Some(now) => now.session().cloned().unwrap_or(record),
            None => record,
        };
        Ok(ForkResult {
            session: serialize_session(session.worktree_id.as_deref(), "", &session),
            message,
            memory: outcome.memory,
        })
    }

    async fn insert_forked(
        &self,
        ctx: &SessionContext,
        record: SessionRecord,
    ) -> Result<(), ChatHistoryError> {
        let written = match ctx {
            SessionContext::Worktree {
                project, worktree, ..
            } => {
                let worktree_id = worktree.id.clone();
                self.store
                    .mutate_project(&project.id, move |p| {
                        p.worktrees
                            .iter_mut()
                            .find(|w| w.id == worktree_id)
                            .ok_or_else(|| vst_store::StoreError::NotFound(worktree_id.clone()))?
                            .sessions
                            .push(record);
                        Ok(p.clone())
                    })
                    .await
                    .map(|_| ())
            }
            SessionContext::Direct { project, .. } => self
                .store
                .mutate_project(&project.id, move |p| {
                    p.direct_sessions.push(record);
                    Ok(p.clone())
                })
                .await
                .map(|_| ()),
            SessionContext::Vibe { vibe, .. } => self
                .store
                .mutate_vibe(&vibe.id, move |v| {
                    v.chats.push(record);
                    Ok(v.clone())
                })
                .await
                .map(|_| ()),
            SessionContext::Global { .. } => return Err(ChatHistoryError::NotJson),
        };
        written.map_err(ChatHistoryError::internal)
    }

    /// Tell the clients, and mark the session ready for its first message.
    async fn announce_forked(&self, record: &SessionRecord) {
        let (project_id, vibe_id) = match &record.home {
            HomeId::Project(id) => (Some(id.clone()), None),
            HomeId::Vibe(id) => (None, Some(id.clone())),
        };
        let snapshot = serialize_session(record.worktree_id.as_deref(), "", record);
        self.broadcaster.send(ServerEvent::SessionCreated {
            session_id: record.id.clone(),
            worktree_id: record.worktree_id.clone(),
            project_id,
            vibe_id,
            session_type: "agent".to_string(),
            mode: Some(record.mode_id.clone().unwrap_or_default()),
            snapshot: Some((&snapshot).into()),
            parent_session_id: None,
        });
        start_json_create_turn(
            StartJsonCreateTurnOpts {
                session_id: record.id.clone(),
                prompt: None,
                silent: false,
                daemon_port: self.daemon_port,
                store: self.store.clone(),
                broadcaster: self.broadcaster.clone(),
                comments: None,
            },
            &self.json_registry,
        )
        .await;
    }
}

/// The source's row as a new, never-run session of the same place and setup.
fn forked_record(ctx: &SessionContext, source: &SessionRecord) -> SessionRecord {
    let scope_id = match (&source.worktree_id, &source.home) {
        (Some(id), _) | (None, HomeId::Project(id) | HomeId::Vibe(id)) => id.clone(),
    };
    let id = generate_session_id(&scope_id, SessionType::Agent);
    let transcript_ref = match ctx {
        SessionContext::Worktree {
            project, worktree, ..
        } => transcript_ref_for_worktree(project.id.clone(), &worktree.id, &id, true),
        SessionContext::Direct { project, .. } => {
            transcript_ref_for_direct(project.id.clone(), &id, true)
        }
        SessionContext::Vibe { vibe, .. } => transcript_ref_for_vibe(&vibe.id, &id, true),
        SessionContext::Global { .. } => None,
    };
    SessionRecord {
        tmux_name: tmux_name_for_session(&id),
        id,
        name: source.name.as_ref().map(|name| format!("{name} (fork)")),
        is_main: false,
        sort_order: ms_now() as f64,
        lifecycle: SessionLifecycle {
            state: LifecycleState::NotStarted,
            reason: None,
            last_transition_at: now_iso(),
        },
        transcript_ref,
        parent_session_id: None,
        pinned_at: None,
        initial_prompt: None,
        draft_prompt: None,
        draft_config: None,
        handoff_summary: None,
        carry_over: None,
        superseded_by: None,
        pr: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
        ..source.clone()
    }
}
