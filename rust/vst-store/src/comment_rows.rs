//! Row mapping and the shared statements of the comment-thread modules.

use rusqlite::{params, Connection, OptionalExtension, Row};
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::{
    Anchor, CommentError, CommentMessage, CommentTarget, CommentThread, MessageState, SentComment,
    REPLY_TO_CHARS,
};

use crate::{StoreError, StoreHandle, StoreResult};

/// A thread whose stored content changed (what an event must re-read).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadRef {
    pub scope: ScopeKey,
    pub id: String,
}

/// The outcome of a thread operation: the outer error is the store, the inner
/// one a refusal.
pub type CommentResult<T> = StoreResult<Result<T, CommentError>>;

const THREAD_COLS: &str = "id, scopeKind, scopeId, number, targetKey, target, anchor, pictureId, \
    resolvedAt, resolvedBy, createdAt, updatedAt";

/// Thread order of a message list: sent by time, unsent last, insertion order.
pub(crate) const MESSAGE_ORDER: &str =
    "ORDER BY CASE WHEN state = 'sent' THEN 0 ELSE 1 END, sentAt, rowid";

/// A state this build does not know reads as `sent`: never sendable.
fn state_of(s: &str) -> MessageState {
    match s {
        "draft" => MessageState::Draft,
        "sending" => MessageState::Sending,
        _ => MessageState::Sent,
    }
}

fn message_from_row(r: &Row<'_>) -> rusqlite::Result<CommentMessage> {
    let state: String = r.get(3)?;
    Ok(CommentMessage {
        id: r.get(0)?,
        author: r.get(1)?,
        text: r.get(2)?,
        state: state_of(&state),
        attached_to: r.get(4)?,
        send_id: r.get(5)?,
        sent_to: r.get(6)?,
        turn_id: r.get(7)?,
        sent_at: r.get(8)?,
        turn: None,
        resolves: r.get::<_, i64>(9)? != 0,
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
    })
}

pub(crate) fn messages_of(
    conn: &Connection,
    thread_id: &str,
) -> rusqlite::Result<Vec<CommentMessage>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT id, author, text, state, attachedTo, sendId, sentTo, turnId, sentAt, resolves, \
         createdAt, updatedAt FROM comment_messages WHERE threadId = ?1 {MESSAGE_ORDER}"
    ))?;
    let rows = stmt
        .query_map(params![thread_id], message_from_row)?
        .collect();
    rows
}

fn thread_from_row(r: &Row<'_>) -> rusqlite::Result<CommentThread> {
    let kind: String = r.get(1)?;
    let target: String = r.get(5)?;
    let anchor: Option<String> = r.get(6)?;
    Ok(CommentThread {
        id: r.get(0)?,
        scope_kind: ScopeKind::parse(&kind).unwrap_or(ScopeKind::Worktree),
        scope_id: r.get(2)?,
        number: r.get(3)?,
        key: r.get(4)?,
        target: serde_json::from_str(&target).unwrap_or(CommentTarget::Unknown),
        anchor: anchor.and_then(|a| serde_json::from_str::<Anchor>(&a).ok()),
        picture_id: r.get(7)?,
        resolved_at: r.get(8)?,
        resolved_by: r.get(9)?,
        messages: Vec::new(),
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
    })
}

/// One thread with its messages.
pub(crate) fn load_thread(conn: &Connection, id: &str) -> rusqlite::Result<Option<CommentThread>> {
    let found = conn
        .query_row(
            &format!("SELECT {THREAD_COLS} FROM comment_threads WHERE id = ?1"),
            params![id],
            thread_from_row,
        )
        .optional()?;
    let Some(mut thread) = found else {
        return Ok(None);
    };
    thread.messages = messages_of(conn, id)?;
    Ok(Some(thread))
}

pub(crate) fn scope_of(t: &CommentThread) -> ScopeKey {
    ScopeKey {
        scope_kind: t.scope_kind,
        scope_id: t.scope_id.clone(),
    }
}

pub(crate) fn ref_of(t: &CommentThread) -> ThreadRef {
    ThreadRef {
        scope: scope_of(t),
        id: t.id.clone(),
    }
}

/// The scope of a thread, `None` when it does not exist.
pub(crate) fn thread_scope(conn: &Connection, id: &str) -> rusqlite::Result<Option<ScopeKey>> {
    conn.query_row(
        "SELECT scopeKind, scopeId FROM comment_threads WHERE id = ?1",
        params![id],
        |r| {
            let kind: String = r.get(0)?;
            Ok(ScopeKey {
                scope_kind: ScopeKind::parse(&kind).unwrap_or(ScopeKind::Worktree),
                scope_id: r.get(1)?,
            })
        },
    )
    .optional()
}

/// Refs of the threads matched by `select`, a query returning thread ids.
pub(crate) fn refs_where(
    conn: &Connection,
    select: &str,
    binds: &[&dyn rusqlite::ToSql],
) -> rusqlite::Result<Vec<ThreadRef>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT id, scopeKind, scopeId FROM comment_threads WHERE id IN ({select})"
    ))?;
    let rows = stmt
        .query_map(binds, |r| {
            let kind: String = r.get(1)?;
            Ok(ThreadRef {
                id: r.get(0)?,
                scope: ScopeKey {
                    scope_kind: ScopeKind::parse(&kind).unwrap_or(ScopeKind::Worktree),
                    scope_id: r.get(2)?,
                },
            })
        })?
        .collect();
    rows
}

/// The number of the next thread of a scope (`MAX(number) + 1`).
pub(crate) fn next_number(conn: &Connection, scope: &ScopeKey) -> rusqlite::Result<u32> {
    let max: Option<u32> = conn.query_row(
        "SELECT MAX(number) FROM comment_threads WHERE scopeKind = ?1 AND scopeId = ?2",
        params![scope.scope_kind.as_str(), scope.scope_id],
        |r| r.get(0),
    )?;
    Ok(max.map_or(1, |m| m + 1))
}

/// `wanted` when it is free, else the next number.
pub(crate) fn free_number(
    conn: &Connection,
    scope: &ScopeKey,
    wanted: Option<u32>,
) -> rusqlite::Result<u32> {
    if let Some(n) = wanted.filter(|n| *n >= 1) {
        let taken: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM comment_threads \
             WHERE scopeKind = ?1 AND scopeId = ?2 AND number = ?3)",
            params![scope.scope_kind.as_str(), scope.scope_id, n],
            |r| r.get(0),
        )?;
        if !taken {
            return Ok(n);
        }
    }
    next_number(conn, scope)
}

/// The self-contained copy of `message` of `thread` that a turn keeps.
pub fn sent_item(thread: &CommentThread, message: &CommentMessage) -> SentComment {
    let reply_to = thread
        .messages
        .first()
        .filter(|first| first.id != message.id)
        .map(|first| first.text.chars().take(REPLY_TO_CHARS).collect());
    SentComment {
        thread_id: thread.id.clone(),
        message_id: message.id.clone(),
        number: thread.number,
        key: thread.key.clone(),
        target: thread.target.clone(),
        text: message.text.clone(),
        anchor: thread.anchor.clone(),
        picture_id: thread.picture_id.clone(),
        reply_to,
    }
}

impl StoreHandle {
    /// Run `f` on the connection inside `spawn_blocking`.
    pub(crate) async fn threads_db<T, F>(&self, f: F) -> StoreResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> StoreResult<T> + Send + 'static,
    {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = inner
                .conn
                .lock()
                .map_err(|_| StoreError::Mutation("db lock poisoned".to_string()))?;
            f(&mut conn)
        })
        .await
        .map_err(|e| StoreError::Mutation(format!("spawn_blocking failed: {e}")))?
    }
}
