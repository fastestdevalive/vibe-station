//! The agent's two verbs: reply, and resolve with a note.
//!
//! The session must be in the thread's scope (attribution, not
//! authentication; see `docs/SECURITY.md`).

use vst_store::comment_agent::AgentMessage;
use vst_types::artifacts::ScopeKey;
use vst_types::{CommentError, CommentThread};

use crate::comments::handle::ReviewHandle;
use crate::comments::threads::{clean_text, internal};

/// Who is writing, as the route handler resolved it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentCaller {
    pub session_id: String,
    /// The Rich Chat turn in progress; `None` for a Terminal agent or outside a turn.
    pub turn_id: Option<String>,
}

impl ReviewHandle {
    pub async fn agent_reply(
        &self,
        thread_id: &str,
        caller: AgentCaller,
        text: &str,
    ) -> Result<CommentThread, CommentError> {
        if text.trim().is_empty() {
            return Err(CommentError::EmptyText);
        }
        self.agent_write(thread_id, caller, text, false).await
    }

    pub async fn agent_resolve(
        &self,
        thread_id: &str,
        caller: AgentCaller,
        note: &str,
    ) -> Result<CommentThread, CommentError> {
        self.agent_write(thread_id, caller, note, true).await
    }

    async fn agent_write(
        &self,
        thread_id: &str,
        caller: AgentCaller,
        text: &str,
        resolves: bool,
    ) -> Result<CommentThread, CommentError> {
        let thread = self.comment_thread(thread_id).await?;
        let scope = ScopeKey {
            scope_kind: thread.scope_kind,
            scope_id: thread.scope_id,
        };
        let agents = self.scope_agents(&scope).await;
        if !agents.sessions.iter().any(|s| s.id == caller.session_id) {
            return Err(CommentError::WrongScope);
        }
        let thread = self
            .0
            .store
            .add_agent_comment(AgentMessage {
                thread_id: thread_id.to_string(),
                message_id: uuid::Uuid::new_v4().to_string(),
                author: caller.session_id,
                turn_id: caller.turn_id,
                text: clean_text(text)?,
                resolves,
                now: self.now_iso(),
            })
            .await
            .map_err(internal)??;
        self.push_thread_ids(&scope, std::slice::from_ref(&thread.id));
        Ok(thread)
    }
}
