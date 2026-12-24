//! What an agent writes into a thread: a reply, or a resolve with its note.
//! Both are born `sent`. Comment text is never logged.

use rusqlite::{params, TransactionBehavior};
use vst_types::{CommentError, CommentThread, MessageState, MAX_THREAD_MESSAGES};

use crate::comment_rows::{load_thread, CommentResult};
use crate::StoreHandle;

/// One agent message. The caller has checked the scope and cleaned the text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentMessage {
    pub thread_id: String,
    pub message_id: String,
    /// The agent's session id.
    pub author: String,
    /// The turn it was written in, if any.
    pub turn_id: Option<String>,
    pub text: String,
    /// Resolve the thread with `text` as the note; otherwise a reply, which
    /// reopens a resolved thread.
    pub resolves: bool,
    pub now: String,
}

impl StoreHandle {
    pub async fn add_agent_comment(&self, m: AgentMessage) -> CommentResult<CommentThread> {
        self.threads_db(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let Some(thread) = load_thread(&tx, &m.thread_id)? else {
                return Ok(Err(CommentError::NotFound));
            };
            // A thread with an unsent message is always open.
            let unsent = thread
                .messages
                .iter()
                .any(|x| x.state != MessageState::Sent);
            if m.resolves && unsent {
                return Ok(Err(CommentError::HasDraft));
            }
            if !thread
                .messages
                .iter()
                .any(|x| x.state == MessageState::Sent)
            {
                return Ok(Err(CommentError::NotSent));
            }
            let full = thread.messages.len() >= MAX_THREAD_MESSAGES;
            if full && !m.resolves {
                return Ok(Err(CommentError::ThreadFull));
            }
            // A resolve always lands, but repeating it cannot grow a full thread.
            if !(full && thread.resolved_at.is_some()) {
                tx.execute(
                    "INSERT INTO comment_messages (id, threadId, author, text, state, turnId, \
                     sentAt, resolves, createdAt, updatedAt) \
                     VALUES (?1, ?2, ?3, ?4, 'sent', ?5, ?6, ?7, ?6, ?6)",
                    params![
                        m.message_id,
                        m.thread_id,
                        m.author,
                        m.text,
                        m.turn_id,
                        m.now,
                        m.resolves,
                    ],
                )?;
            }
            let sql = if !m.resolves {
                "UPDATE comment_threads SET resolvedAt = NULL, resolvedBy = NULL, updatedAt = ?2 \
                 WHERE id = ?1 AND ?3 IS NOT NULL"
            } else {
                "UPDATE comment_threads SET resolvedAt = COALESCE(resolvedAt, ?2), \
                 resolvedBy = COALESCE(resolvedBy, ?3), updatedAt = ?2 WHERE id = ?1"
            };
            tx.execute(sql, params![m.thread_id, m.now, m.author])?;
            let thread =
                load_thread(&tx, &m.thread_id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            tx.commit()?;
            Ok(Ok(thread))
        })
        .await
    }
}
