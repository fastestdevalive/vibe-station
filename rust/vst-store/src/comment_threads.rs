//! Comment threads: create, the unsent draft, resolve / reopen, reads and
//! purges. `vst-review` is the single writer; the send verbs are in
//! [`crate::comment_sends`].
//!
//! Comment text is never logged.

use std::collections::HashSet;

use rusqlite::{params, Connection, TransactionBehavior};
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::{
    CommentError, CommentTarget, CommentThread, TargetKind, MAX_COMMENT_DRAFTS,
    MAX_THREAD_MESSAGES, USER_AUTHOR,
};

use crate::comment_attach::{apply_pick, attached_of, AttachPick};
use crate::comment_rows::{
    free_number, load_thread, next_number, ref_of, scope_of, CommentResult, ThreadRef,
};
use crate::{StoreHandle, StoreResult};

/// A thread with its first draft. The caller has validated target and text.
#[derive(Clone, Debug, PartialEq)]
pub struct NewThread {
    pub id: String,
    pub scope: ScopeKey,
    pub target: CommentTarget,
    pub picture_id: Option<String>,
    pub message_id: String,
    pub text: String,
    /// Ask for this number back (Undo of a delete).
    pub number: Option<u32>,
    /// `None` = create detached (`attach: false`).
    pub pick: Option<AttachPick>,
    pub now: String,
}

/// Result of a create or draft write.
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadWrite {
    pub thread: CommentThread,
    /// Every thread whose stored content changed (empty on a repeat).
    pub changed: Vec<ThreadRef>,
}

/// Result of [`StoreHandle::delete_comment_draft`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftDeleted {
    pub thread: ThreadRef,
    /// The draft was the only message, so the thread is gone too.
    pub thread_deleted: bool,
}

/// What a scope's list needs besides the threads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopeCommentMeta {
    pub next_number: u32,
    pub resolved_count: u32,
    pub attached_to: Option<String>,
}

fn kind_str(kind: TargetKind) -> &'static str {
    match kind {
        TargetKind::Text => "text",
        TargetKind::Page => "page",
        TargetKind::Video => "video",
        TargetKind::Device => "device",
    }
}

fn draft_count(conn: &Connection, scope: &ScopeKey) -> rusqlite::Result<usize> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM comment_messages WHERE state != 'sent' AND threadId IN \
         (SELECT id FROM comment_threads WHERE scopeKind = ?1 AND scopeId = ?2)",
        params![scope.scope_kind.as_str(), scope.scope_id],
        |r| r.get(0),
    )?;
    Ok(usize::try_from(n).unwrap_or(0))
}

fn insert_draft(
    conn: &Connection,
    id: &str,
    thread_id: &str,
    text: &str,
    attached_to: Option<&str>,
    now: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO comment_messages (id, threadId, author, text, state, attachedTo, createdAt, \
         updatedAt) VALUES (?1, ?2, ?3, ?4, 'draft', ?5, ?6, ?6)",
        params![id, thread_id, USER_AUTHOR, text, attached_to, now],
    )?;
    Ok(())
}

impl StoreHandle {
    /// Create a thread and its draft, idempotent by thread id. The attach pick is
    /// applied inside the same transaction.
    pub async fn create_comment_thread(&self, new: NewThread) -> CommentResult<ThreadWrite> {
        let Some(kind) = new.target.kind() else {
            return Ok(Err(CommentError::InvalidTarget));
        };
        self.threads_db(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if let Some(existing) = load_thread(&tx, &new.id)? {
                return Ok(if scope_of(&existing) == new.scope {
                    Ok(ThreadWrite {
                        thread: existing,
                        changed: Vec::new(),
                    })
                } else {
                    Err(CommentError::IdTaken)
                });
            }
            if draft_count(&tx, &new.scope)? >= MAX_COMMENT_DRAFTS {
                return Ok(Err(CommentError::CapReached));
            }
            let mut changed = Vec::new();
            let attached = match &new.pick {
                Some(pick) => apply_pick(&tx, &new.scope, pick, &mut changed)?,
                None => None,
            };
            let number = free_number(&tx, &new.scope, new.number)?;
            let target = serde_json::to_string(&new.target)
                .map_err(|e| crate::StoreError::Mutation(e.to_string()))?;
            tx.execute(
                "INSERT INTO comment_threads (id, scopeKind, scopeId, number, targetKind, \
                 targetKey, target, pictureId, createdAt, updatedAt) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
                params![
                    new.id,
                    new.scope.scope_kind.as_str(),
                    new.scope.scope_id,
                    number,
                    kind_str(kind),
                    new.target.key().unwrap_or_default(),
                    target,
                    new.picture_id,
                    new.now,
                ],
            )?;
            insert_draft(
                &tx,
                &new.message_id,
                &new.id,
                &new.text,
                attached.as_deref(),
                &new.now,
            )?;
            let thread = load_thread(&tx, &new.id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            changed.push(ref_of(&thread));
            tx.commit()?;
            Ok(Ok(ThreadWrite { thread, changed }))
        })
        .await
    }

    /// Write the thread's draft, or start a draft reply (which reopens a
    /// resolved thread and is attached by `pick`).
    pub async fn put_comment_draft(
        &self,
        thread_id: &str,
        message_id: &str,
        text: &str,
        pick: AttachPick,
        now: &str,
    ) -> CommentResult<ThreadWrite> {
        let (thread_id, message_id) = (thread_id.to_string(), message_id.to_string());
        let (text, now) = (text.to_string(), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let Some(thread) = load_thread(&tx, &thread_id)? else {
                return Ok(Err(CommentError::NotFound));
            };
            let scope = scope_of(&thread);
            let mut changed = Vec::new();
            let unsent = thread
                .messages
                .iter()
                .find(|m| m.state != vst_types::MessageState::Sent);
            match unsent {
                Some(m) if m.state == vst_types::MessageState::Sending => {
                    return Ok(Err(CommentError::Sending));
                }
                Some(m) => {
                    tx.execute(
                        "UPDATE comment_messages SET text = ?2, updatedAt = ?3 WHERE id = ?1",
                        params![m.id, text, now],
                    )?;
                }
                None => {
                    if thread.messages.len() >= MAX_THREAD_MESSAGES {
                        return Ok(Err(CommentError::ThreadFull));
                    }
                    if draft_count(&tx, &scope)? >= MAX_COMMENT_DRAFTS {
                        return Ok(Err(CommentError::CapReached));
                    }
                    let attached = apply_pick(&tx, &scope, &pick, &mut changed)?;
                    insert_draft(
                        &tx,
                        &message_id,
                        &thread_id,
                        &text,
                        attached.as_deref(),
                        &now,
                    )?;
                }
            }
            tx.execute(
                "UPDATE comment_threads SET resolvedAt = NULL, resolvedBy = NULL, updatedAt = ?2 \
                 WHERE id = ?1",
                params![thread_id, now],
            )?;
            let thread =
                load_thread(&tx, &thread_id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            changed.push(ref_of(&thread));
            tx.commit()?;
            Ok(Ok(ThreadWrite { thread, changed }))
        })
        .await
    }

    /// Delete the thread's draft; deleting its only message deletes the thread.
    pub async fn delete_comment_draft(
        &self,
        thread_id: &str,
        now: &str,
    ) -> CommentResult<DraftDeleted> {
        let (thread_id, now) = (thread_id.to_string(), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let Some(thread) = load_thread(&tx, &thread_id)? else {
                return Ok(Err(CommentError::NotFound));
            };
            let unsent = thread
                .messages
                .iter()
                .find(|m| m.state != vst_types::MessageState::Sent);
            let Some(unsent) = unsent else {
                return Ok(Err(CommentError::NotFound));
            };
            if unsent.state == vst_types::MessageState::Sending {
                return Ok(Err(CommentError::Sending));
            }
            tx.execute(
                "DELETE FROM comment_messages WHERE id = ?1",
                params![unsent.id],
            )?;
            let thread_deleted = thread.messages.len() == 1;
            if thread_deleted {
                tx.execute(
                    "DELETE FROM comment_threads WHERE id = ?1",
                    params![thread_id],
                )?;
            } else {
                tx.execute(
                    "UPDATE comment_threads SET updatedAt = ?2 WHERE id = ?1",
                    params![thread_id, now],
                )?;
            }
            tx.commit()?;
            Ok(Ok(DraftDeleted {
                thread: ref_of(&thread),
                thread_deleted,
            }))
        })
        .await
    }

    /// Resolve. A thread with an unsent message is always open.
    pub async fn resolve_comment_thread(
        &self,
        thread_id: &str,
        by: &str,
        now: &str,
    ) -> CommentResult<CommentThread> {
        let (id, by, now) = (thread_id.to_string(), by.to_string(), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let Some(thread) = load_thread(&tx, &id)? else {
                return Ok(Err(CommentError::NotFound));
            };
            if thread
                .messages
                .iter()
                .any(|m| m.state != vst_types::MessageState::Sent)
            {
                return Ok(Err(CommentError::HasDraft));
            }
            if thread.resolved_at.is_none() {
                tx.execute(
                    "UPDATE comment_threads SET resolvedAt = ?2, resolvedBy = ?3, updatedAt = ?2 \
                     WHERE id = ?1",
                    params![id, now, by],
                )?;
            }
            let thread = load_thread(&tx, &id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            tx.commit()?;
            Ok(Ok(thread))
        })
        .await
    }

    /// Reopen a resolved thread.
    pub async fn reopen_comment_thread(
        &self,
        thread_id: &str,
        now: &str,
    ) -> CommentResult<CommentThread> {
        let (id, now) = (thread_id.to_string(), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "UPDATE comment_threads SET resolvedAt = NULL, resolvedBy = NULL, updatedAt = ?2 \
                 WHERE id = ?1 AND resolvedAt IS NOT NULL",
                params![id, now],
            )?;
            let thread = load_thread(&tx, &id)?;
            tx.commit()?;
            Ok(thread.ok_or(CommentError::NotFound))
        })
        .await
    }

    pub async fn get_comment_thread(&self, id: &str) -> StoreResult<Option<CommentThread>> {
        let id = id.to_string();
        self.threads_db(move |conn| Ok(load_thread(conn, &id)?))
            .await
    }

    /// The threads of `ids` that still exist.
    pub async fn get_comment_threads(&self, ids: Vec<String>) -> StoreResult<Vec<CommentThread>> {
        self.threads_db(move |conn| {
            let mut out = Vec::with_capacity(ids.len());
            for id in &ids {
                out.extend(load_thread(conn, id)?);
            }
            Ok(out)
        })
        .await
    }

    /// A scope's threads by number; `open_only` hides resolved ones, `key`
    /// narrows to one file / page / device.
    pub async fn list_comment_threads(
        &self,
        scope: &ScopeKey,
        open_only: bool,
        key: Option<String>,
    ) -> StoreResult<Vec<CommentThread>> {
        let scope = scope.clone();
        self.threads_db(move |conn| {
            let ids: Vec<String> = {
                let mut stmt = conn.prepare(
                    "SELECT id FROM comment_threads WHERE scopeKind = ?1 AND scopeId = ?2 \
                     AND (?3 = 0 OR resolvedAt IS NULL) AND (?4 IS NULL OR targetKey = ?4) \
                     ORDER BY number",
                )?;
                let rows = stmt
                    .query_map(
                        params![scope.scope_kind.as_str(), scope.scope_id, open_only, key],
                        |r| r.get(0),
                    )?
                    .collect::<Result<_, _>>()?;
                rows
            };
            let mut out = Vec::with_capacity(ids.len());
            for id in &ids {
                out.extend(load_thread(conn, id)?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn comment_scope_meta(&self, scope: &ScopeKey) -> StoreResult<ScopeCommentMeta> {
        let scope = scope.clone();
        self.threads_db(move |conn| {
            let resolved_count: u32 = conn.query_row(
                "SELECT COUNT(*) FROM comment_threads \
                 WHERE scopeKind = ?1 AND scopeId = ?2 AND resolvedAt IS NOT NULL",
                params![scope.scope_kind.as_str(), scope.scope_id],
                |r| r.get(0),
            )?;
            Ok(ScopeCommentMeta {
                next_number: next_number(conn, &scope)?,
                resolved_count,
                attached_to: attached_of(conn, &scope)?,
            })
        })
        .await
    }

    /// Every scope that has at least one thread.
    pub async fn comment_thread_scopes(&self) -> StoreResult<Vec<ScopeKey>> {
        self.threads_db(|conn| {
            let mut stmt = conn
                .prepare("SELECT DISTINCT scopeKind, scopeId FROM comment_threads ORDER BY 1, 2")?;
            let rows = stmt
                .query_map([], |r| {
                    let kind: String = r.get(0)?;
                    Ok(ScopeKey {
                        scope_kind: ScopeKind::parse(&kind).unwrap_or(ScopeKind::Worktree),
                        scope_id: r.get(1)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
    }

    /// Delete a scope's threads and messages; returns the deleted thread ids.
    pub async fn purge_comment_threads(&self, scope: &ScopeKey) -> StoreResult<Vec<String>> {
        let scope = scope.clone();
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let (kind, id) = (scope.scope_kind.as_str(), scope.scope_id.as_str());
            let ids: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT id FROM comment_threads WHERE scopeKind = ?1 AND scopeId = ?2",
                )?;
                let rows = stmt
                    .query_map(params![kind, id], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                rows
            };
            tx.execute(
                "DELETE FROM comment_messages WHERE threadId IN \
                 (SELECT id FROM comment_threads WHERE scopeKind = ?1 AND scopeId = ?2)",
                params![kind, id],
            )?;
            tx.execute(
                "DELETE FROM comment_threads WHERE scopeKind = ?1 AND scopeId = ?2",
                params![kind, id],
            )?;
            tx.commit()?;
            Ok(ids)
        })
        .await
    }

    /// Picture ids referenced by any thread.
    pub async fn referenced_comment_pictures(&self) -> StoreResult<HashSet<String>> {
        self.threads_db(|conn| {
            let mut stmt =
                conn.prepare("SELECT pictureId FROM comment_threads WHERE pictureId IS NOT NULL")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<HashSet<String>, _>>()?;
            Ok(rows)
        })
        .await
    }
}
