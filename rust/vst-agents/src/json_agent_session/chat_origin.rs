//! How a forked or reverted chat is continued (`chat_origin` in `messages.db`).
//!
//! - **Native fork** (`must_load`): the harness holds a copy of the chat. A
//!   failed `session/load` must fail the turn, never start an empty chat.
//! - **Transcript route** (`history_path`): the harness has no copy. The next
//!   message ends with a note naming a file with the earlier conversation, and
//!   the chat counts as new, so the system prompt is sent again.
//!
//! The first turn that reaches `result` ends both: the chat is ordinary again.

use vst_store::transcript::TranscriptStore;
use vst_store::transcript_revert::ChatOrigin;
use vst_types::{CarryOver, ChatMemory};

use super::JsonAgentSession;
use crate::chat_fork::ForkSupport;

/// Whether the harness has already seen the chat's first turn (and with it the
/// system prompt).
pub(super) fn first_turn_done_of(store: &TranscriptStore) -> bool {
    if store
        .chat_origin()
        .is_some_and(|o| o.history_path.is_some())
    {
        return false;
    }
    // Decision 8: a native hand-over copies the rows AND writes a
    // `carry_over: native` marker, leaving 0 rows after the break — yet the
    // model already has the conversation.
    store.count_since_last_break() > 0 || store.last_break_carry_over() == Some(CarryOver::Native)
}

fn history_note(path: &str) -> String {
    format!(
        "Earlier conversation of this chat: `{path}`. Read the last 3 turns in full and use its \
         Index for older parts. Then answer the message above."
    )
}

impl JsonAgentSession {
    /// `None` = an ordinary chat.
    pub fn chat_origin(&self) -> Option<ChatOrigin> {
        self.with_store(|st| st.chat_origin(), None)
    }

    /// Called once a turn reached `result`.
    pub(super) fn clear_chat_origin(&self) {
        self.with_store(
            |st| {
                if let Err(e) = st.set_chat_origin(None) {
                    tracing::warn!(session_id = st.session_id(), error = %e, "[json-agent] chat origin not cleared");
                }
            },
            (),
        );
    }

    /// `message` as the agent gets it: with the history note on a chat that was
    /// continued by the transcript route.
    pub(super) fn append_history_note(&self, message: String) -> String {
        match self.chat_origin().and_then(|o| o.history_path) {
            Some(path) => format!("{message}\n\n{}", history_note(&path)),
            None => message,
        }
    }

    /// What a Fork or Revert of this chat keeps in the agent's memory.
    pub(super) fn chat_memory(&self) -> ChatMemory {
        match self.0.plugin.fork_support() {
            ForkSupport::AtTurn => ChatMemory::Exact,
            ForkSupport::None => ChatMemory::Approximate,
        }
    }
}
