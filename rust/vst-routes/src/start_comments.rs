//! Starting a draft with comments: they are turn 1's send, and the promoted
//! session is spawned with them. Split from `sessions.rs`.

use vst_agents::json_agent_chat::{start_json_create_turn, StartJsonCreateTurnOpts};
use vst_types::artifacts::ScopeKey;
use vst_types::{CancelSendOnDrop, CommentError, ProjectRecord, SentComments, SessionRecord};

use crate::sessions::{SessionRoutes, SpawnChannelOpts, StartError};

/// The comments of a draft being started, `sending` until the first turn has
/// them. Dropped unused, the send is cancelled.
pub(crate) struct StartComments {
    comments: SentComments,
    /// The block of a Terminal target's launch prompt; `None` for Rich Chat.
    block: Option<String>,
    guard: CancelSendOnDrop,
}

impl SessionRoutes {
    /// Begin the send of a draft being started. `None` without ids. The
    /// promotion must stay inside the comments' scope: the draft's own worktree
    /// (or the project for a direct draft).
    pub(crate) async fn begin_start_comments(
        &self,
        thread_ids: Vec<String>,
        project: &ProjectRecord,
        session: &SessionRecord,
        target_worktree_id: Option<&str>,
        json: bool,
        prompt: &str,
    ) -> Result<Option<StartComments>, StartError> {
        if thread_ids.is_empty() {
            return Ok(None);
        }
        if target_worktree_id != session.worktree_id.as_deref() {
            return Err(StartError::ScopeChanged(
                "Starting in another worktree would leave the comments' scope".to_string(),
            ));
        }
        let scope = match &session.worktree_id {
            Some(w) => ScopeKey::worktree(w.clone()),
            None => ScopeKey::project(project.id.clone()),
        };
        // A Terminal launch carries the block in the tmux command line, which
        // tmux caps (~16 KB).
        let max_bytes = if json {
            vst_types::RICH_COMMENT_BLOCK_MAX_BYTES
        } else {
            crate::reset_carry::TMUX_LAUNCH_COMMAND_BUDGET
        };
        let send_id = vst_agents::util::new_uuid_v4();
        let (comments, guard) = self
            .begin_comments(&send_id, scope.clone(), &session.id, thread_ids, max_bytes)
            .await
            .map_err(StartError::Comment)?;
        let mut block = None;
        if !json {
            let rendered = self
                .comment_sends()
                .map_err(StartError::Comment)?
                .render_block(&scope, &comments)
                .await;
            // The cap covers the whole quoted launch prompt (draft text + block).
            let launch = crate::reset_carry::carried_message_with_block(prompt, &rendered);
            if let Some(too_large) = crate::reset_carry::terminal_launch_prompt_too_large(&launch) {
                // Awaited, so the refusal is answered with drafts again.
                self.cancel_comments(&send_id).await;
                guard.disarm();
                return Err(StartError::Comment(too_large));
            }
            block = Some(rendered);
        }
        Ok(Some(StartComments {
            comments,
            block,
            guard,
        }))
    }

    /// The detached spawn of a started draft. With comments: a Rich Chat target
    /// enqueues turn 1 carrying them; a Terminal target gets the block appended
    /// to its LAUNCH prompt only (never the persisted prompt), and the send is
    /// finished once the launch succeeded and cancelled when it failed.
    pub(crate) async fn spawn_started_draft(
        &self,
        mut opts: SpawnChannelOpts,
        comments: Option<StartComments>,
    ) {
        let Some(StartComments {
            comments,
            block,
            guard,
        }) = comments
        else {
            self.spawn_new_session_for_channel(opts).await;
            return;
        };
        let Some(block) = block else {
            guard.disarm(); // the turn owns the send from here
            start_json_create_turn(
                StartJsonCreateTurnOpts {
                    silent: false,
                    session_id: opts.session.id.clone(),
                    prompt: opts.prompt.clone(),
                    daemon_port: opts.daemon_port,
                    store: self.store.clone(),
                    broadcaster: self.broadcaster.clone(),
                    comments: Some(comments),
                },
                &self.json_registry,
            )
            .await;
            return;
        };
        let session_id = opts.session.id.clone();
        let message = opts.prompt.clone().unwrap_or_default();
        opts.prompt = Some(crate::reset_carry::carried_message_with_block(
            &message, &block,
        ));
        let spawned = self.spawn_new_session_for_channel_checked(opts).await;
        guard.disarm();
        crate::reset_carry::settle_terminal_sends(self, &[comments.send_id], &session_id, &spawned)
            .await;
    }
}

impl From<CommentError> for StartError {
    fn from(e: CommentError) -> Self {
        StartError::Comment(e)
    }
}
