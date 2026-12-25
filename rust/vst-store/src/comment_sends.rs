//! The send verbs as transactions: `draft -> sending -> sent`, cancel back to
//! draft, move to another session, and the restore of sent messages. Every
//! transition is conditional on the state it leaves, so of two racing callers
//! exactly one wins.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use vst_types::artifacts::ScopeKey;
use vst_types::{CommentError, CommentThread, MessageState, SentComment, MAX_SEND_COMMENTS};

use crate::comment_attach::{apply_pick, attached_of, AttachPick};
use crate::comment_rows::{
    load_thread, ref_of, refs_where, scope_of, sent_item, thread_scope, CommentResult, ThreadRef,
};
use crate::{StoreHandle, StoreResult};

/// Which drafts a receiver takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendReceiver {
    /// Drafts must be attached to it; `allow_detached` for a session that has
    /// not had a turn yet.
    RichChat { allow_detached: bool },
    /// Any draft, attachment untouched.
    Terminal,
}

/// What [`StoreHandle::begin_comment_send`] marks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BeginSpec {
    pub send_id: String,
    pub scope: ScopeKey,
    pub session_id: String,
    pub thread_ids: Vec<String>,
    pub receiver: SendReceiver,
}

/// A send's comments as stored.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredSend {
    pub scope: ScopeKey,
    /// By (key, first line, number).
    pub items: Vec<SentComment>,
}

/// Result of a begin.
#[derive(Clone, Debug, PartialEq)]
pub struct Begun {
    pub send: StoredSend,
    /// `false` when the send id already existed (nothing was changed).
    pub newly: bool,
    pub changed: Vec<ThreadRef>,
}

/// Sees what a begin would send and may refuse it.
pub type SendCheck = Box<dyn FnOnce(&StoredSend) -> Result<(), CommentError> + Send>;

/// One send that is still `sending`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendingSend {
    pub send_id: String,
    pub scope: ScopeKey,
    pub sent_to: Option<String>,
}

/// Result of [`StoreHandle::restore_comment_send`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestoredSend {
    pub restored: u32,
    pub skipped: u32,
    pub changed: Vec<ThreadRef>,
}

fn thread_ids_of_send(conn: &Connection, send_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt =
        conn.prepare("SELECT DISTINCT threadId FROM comment_messages WHERE sendId = ?1")?;
    let rows = stmt.query_map(params![send_id], |r| r.get(0))?.collect();
    rows
}

fn first_line(c: &SentComment) -> u32 {
    let anchored = c.anchor.as_ref().and_then(|a| a.lines);
    let stored = match &c.target {
        vst_types::CommentTarget::Text(t) => t.lines,
        _ => None,
    };
    anchored.or(stored).map_or(0, |l| l.start)
}

/// The messages of `send_id` that are in one of `states`, as sent items.
fn load_send(
    conn: &Connection,
    send_id: &str,
    states: &[MessageState],
) -> rusqlite::Result<Option<StoredSend>> {
    let mut items = Vec::new();
    let mut scope = None;
    for id in thread_ids_of_send(conn, send_id)? {
        let Some(thread) = load_thread(conn, &id)? else {
            continue;
        };
        for m in &thread.messages {
            if m.send_id.as_deref() == Some(send_id) && states.contains(&m.state) {
                items.push(sent_item(&thread, m));
                scope = Some(scope_of(&thread));
            }
        }
    }
    items.sort_by(|a, b| (&a.key, first_line(a), a.number).cmp(&(&b.key, first_line(b), b.number)));
    Ok(scope.map(|scope| StoredSend { scope, items }))
}

fn touch(conn: &Connection, thread_id: &str, now: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE comment_threads SET updatedAt = ?2 WHERE id = ?1",
        params![thread_id, now],
    )?;
    Ok(())
}

/// `sending -> draft` for one send. A message keeps its attachment while that
/// session can receive, else loses it; if other drafts of the scope are attached
/// elsewhere it follows them.
fn cancel_in(
    conn: &Connection,
    send_id: &str,
    receivable: &HashSet<String>,
    now: &str,
) -> rusqlite::Result<Vec<ThreadRef>> {
    let mut changed = Vec::new();
    let rows: Vec<(String, String, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT id, threadId, attachedTo FROM comment_messages \
             WHERE sendId = ?1 AND state = 'sending' ORDER BY rowid",
        )?;
        let rows = stmt
            .query_map(params![send_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;
        rows
    };
    // Read before any row of this send becomes a draft again.
    let mut elsewhere: HashMap<ScopeKey, Option<String>> = HashMap::new();
    for (_, thread_id, _) in &rows {
        if let Some(scope) = thread_scope(conn, thread_id)? {
            if let Entry::Vacant(slot) = elsewhere.entry(scope) {
                let attached = attached_of(conn, slot.key())?.filter(|s| receivable.contains(s));
                slot.insert(attached);
            }
        }
    }
    for (id, thread_id, attached) in rows {
        let Some(scope) = thread_scope(conn, &thread_id)? else {
            continue;
        };
        let attached = attached.and_then(|a| {
            elsewhere
                .get(&scope)
                .cloned()
                .flatten()
                .or_else(|| receivable.contains(&a).then_some(a))
        });
        conn.execute(
            "UPDATE comment_messages SET state = 'draft', sendId = NULL, sentTo = NULL, \
             attachedTo = ?2, updatedAt = ?3 WHERE id = ?1 AND state = 'sending'",
            params![id, attached, now],
        )?;
        touch(conn, &thread_id, now)?;
        changed.push(ThreadRef {
            scope,
            id: thread_id,
        });
    }
    Ok(changed)
}

impl StoreHandle {
    /// Mark the drafts of `spec.thread_ids` `sending`, all or nothing. `check`
    /// sees what would be sent and may refuse (size limits).
    pub async fn begin_comment_send(
        &self,
        spec: BeginSpec,
        now: &str,
        check: SendCheck,
    ) -> CommentResult<Begun> {
        let now = now.to_string();
        self.threads_db(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let any = [
                MessageState::Sending,
                MessageState::Sent,
                MessageState::Draft,
            ];
            if let Some(send) = load_send(&tx, &spec.send_id, &any)? {
                return Ok(Ok(Begun {
                    send,
                    newly: false,
                    changed: Vec::new(),
                }));
            }
            let mut ids: Vec<&String> = Vec::new();
            for id in &spec.thread_ids {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
            let mut drafts: Vec<(CommentThread, String, Option<String>)> = Vec::new();
            for id in &ids {
                let Some(thread) = load_thread(&tx, id)? else {
                    continue;
                };
                if scope_of(&thread) != spec.scope || thread.target.kind().is_none() {
                    continue;
                }
                let draft = thread
                    .messages
                    .iter()
                    .find(|m| m.state == MessageState::Draft)
                    .map(|m| (m.id.clone(), m.attached_to.clone()));
                if let Some((message_id, attached)) = draft {
                    drafts.push((thread, message_id, attached));
                }
            }
            if drafts.len() != ids.len() || ids.is_empty() {
                return Ok(Err(CommentError::Changed {
                    remaining: u32::try_from(drafts.len()).unwrap_or(u32::MAX),
                }));
            }
            if let SendReceiver::RichChat { allow_detached } = spec.receiver {
                let theirs = drafts.iter().all(|(_, _, attached)| match attached {
                    Some(a) => *a == spec.session_id,
                    None => allow_detached,
                });
                if !theirs {
                    return Ok(Err(CommentError::NotAttached));
                }
            }
            if drafts.len() > MAX_SEND_COMMENTS {
                return Ok(Err(CommentError::TooLarge {
                    limit: u32::try_from(MAX_SEND_COMMENTS).unwrap_or(u32::MAX),
                    unit: "comments",
                }));
            }
            let mut changed = Vec::new();
            for (thread, message_id, _) in &drafts {
                tx.execute(
                    "UPDATE comment_messages SET state = 'sending', sendId = ?2, sentTo = ?3, \
                     updatedAt = ?4 WHERE id = ?1 AND state = 'draft'",
                    params![message_id, spec.send_id, spec.session_id, now],
                )?;
                touch(&tx, &thread.id, &now)?;
                changed.push(ref_of(thread));
            }
            let send = load_send(&tx, &spec.send_id, &[MessageState::Sending])?
                .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            if let Err(e) = check(&send) {
                return Ok(Err(e)); // dropping `tx` rolls back
            }
            tx.commit()?;
            Ok(Ok(Begun {
                send,
                newly: true,
                changed,
            }))
        })
        .await
    }

    /// `sending -> sent`, reopening resolved threads. Repeating it is a no-op;
    /// a send that holds no comments answers `comments_changed`.
    pub async fn finish_comment_send(
        &self,
        send_id: &str,
        session_id: &str,
        turn_id: Option<&str>,
        now: &str,
    ) -> CommentResult<Vec<ThreadRef>> {
        let (send_id, session_id) = (send_id.to_string(), session_id.to_string());
        let (turn_id, now) = (turn_id.map(str::to_string), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let changed = refs_where(
                &tx,
                "SELECT threadId FROM comment_messages WHERE sendId = ?1 AND state = 'sending'",
                &[&send_id],
            )?;
            if changed.is_empty() {
                let known: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM comment_messages WHERE sendId = ?1)",
                    params![send_id],
                    |r| r.get(0),
                )?;
                return Ok(if known {
                    Ok(Vec::new())
                } else {
                    Err(CommentError::Changed { remaining: 0 })
                });
            }
            tx.execute(
                "UPDATE comment_messages SET state = 'sent', sentTo = ?2, turnId = ?3, \
                 sentAt = ?4, attachedTo = NULL, updatedAt = ?4 \
                 WHERE sendId = ?1 AND state = 'sending'",
                params![send_id, session_id, turn_id, now],
            )?;
            for t in &changed {
                tx.execute(
                    "UPDATE comment_threads SET resolvedAt = NULL, resolvedBy = NULL, \
                     updatedAt = ?2 WHERE id = ?1",
                    params![t.id, now],
                )?;
            }
            tx.commit()?;
            Ok(Ok(changed))
        })
        .await
    }

    /// `sending -> draft`. Idempotent.
    pub async fn cancel_comment_send(
        &self,
        send_id: &str,
        receivable: HashSet<String>,
        now: &str,
    ) -> StoreResult<Vec<ThreadRef>> {
        let (send_id, now) = (send_id.to_string(), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let changed = cancel_in(&tx, &send_id, &receivable, &now)?;
            tx.commit()?;
            Ok(changed)
        })
        .await
    }

    /// The receiving session changed while the send is in flight. An attachment
    /// follows it when it can receive (`receivable`), else is dropped.
    pub async fn move_comment_send(
        &self,
        send_id: &str,
        session_id: &str,
        receivable: HashSet<String>,
        now: &str,
    ) -> StoreResult<Vec<ThreadRef>> {
        let (send_id, session_id) = (send_id.to_string(), session_id.to_string());
        let now = now.to_string();
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let changed = refs_where(
                &tx,
                "SELECT threadId FROM comment_messages WHERE sendId = ?1 AND state = 'sending'",
                &[&send_id],
            )?;
            let follow = receivable.contains(&session_id).then_some(&session_id);
            tx.execute(
                "UPDATE comment_messages SET sentTo = ?2, \
                 attachedTo = CASE WHEN attachedTo IS NULL THEN NULL ELSE ?3 END, updatedAt = ?4 \
                 WHERE sendId = ?1 AND state = 'sending'",
                params![send_id, session_id, follow, now],
            )?;
            tx.commit()?;
            Ok(changed)
        })
        .await
    }

    /// What a send holds now (`None` once nothing is `sending`).
    pub async fn comment_send(&self, send_id: &str) -> StoreResult<Option<StoredSend>> {
        let send_id = send_id.to_string();
        self.threads_db(move |conn| Ok(load_send(conn, &send_id, &[MessageState::Sending])?))
            .await
    }

    /// [`Self::comment_send`], a finished send included.
    pub async fn comment_send_or_sent(&self, send_id: &str) -> StoreResult<Option<StoredSend>> {
        let send_id = send_id.to_string();
        self.threads_db(move |conn| {
            let states = [MessageState::Sending, MessageState::Sent];
            Ok(load_send(conn, &send_id, &states)?)
        })
        .await
    }

    /// Every send still in flight (boot), or those going to one session.
    /// Open threads whose newest sent message is the user's and went to this
    /// session in a turn: the ones that show that turn's state.
    pub async fn comment_threads_waiting_on(
        &self,
        session_id: &str,
    ) -> StoreResult<Vec<ThreadRef>> {
        let session = session_id.to_string();
        self.threads_db(move |conn| {
            Ok(refs_where(
                conn,
                "SELECT m.threadId FROM comment_messages m \
                 JOIN comment_threads t ON t.id = m.threadId \
                 WHERE m.sentTo = ?1 AND m.turnId IS NOT NULL AND m.state = 'sent' \
                 AND m.author = 'user' AND t.resolvedAt IS NULL \
                 AND NOT EXISTS (SELECT 1 FROM comment_messages a \
                 WHERE a.threadId = m.threadId AND a.author != 'user' AND a.createdAt >= m.sentAt)",
                &[&session],
            )?)
        })
        .await
    }

    pub async fn sending_comment_sends(
        &self,
        session_id: Option<&str>,
    ) -> StoreResult<Vec<SendingSend>> {
        let session_id = session_id.map(str::to_string);
        self.threads_db(move |conn| {
            let rows: Vec<(String, String, Option<String>)> = {
                let mut stmt = conn.prepare(
                    "SELECT sendId, MIN(threadId), MIN(sentTo) FROM comment_messages \
                     WHERE state = 'sending' AND sendId IS NOT NULL \
                     AND (?1 IS NULL OR sentTo = ?1) GROUP BY sendId",
                )?;
                let rows = stmt
                    .query_map(params![session_id], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })?
                    .collect::<Result<_, _>>()?;
                rows
            };
            let mut out = Vec::new();
            for (send_id, thread_id, sent_to) in rows {
                if let Some(scope) = thread_scope(conn, &thread_id)? {
                    out.push(SendingSend {
                        send_id,
                        scope,
                        sent_to,
                    });
                }
            }
            Ok(out)
        })
        .await
    }

    /// The scope of a send and the receiver last recorded on it, in any state.
    pub async fn comment_send_origin(
        &self,
        send_id: &str,
    ) -> StoreResult<Option<(ScopeKey, Option<String>)>> {
        let send_id = send_id.to_string();
        self.threads_db(move |conn| {
            let row: Option<(String, Option<String>)> = conn
                .query_row(
                    "SELECT threadId, sentTo FROM comment_messages WHERE sendId = ?1 LIMIT 1",
                    params![send_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((thread_id, sent_to)) = row else {
                return Ok(None);
            };
            Ok(thread_scope(conn, &thread_id)?.map(|scope| (scope, sent_to)))
        })
        .await
    }

    /// `sent -> draft` for the send's messages that are still unanswered (no
    /// later message, no other unsent one), attached by `pick`.
    pub async fn restore_comment_send(
        &self,
        send_id: &str,
        pick: AttachPick,
        now: &str,
    ) -> StoreResult<RestoredSend> {
        let (send_id, now) = (send_id.to_string(), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let (mut restored, mut skipped) = (0, 0);
            let mut changed = Vec::new();
            for id in thread_ids_of_send(&tx, &send_id)? {
                let Some(thread) = load_thread(&tx, &id)? else {
                    continue;
                };
                // Messages are in thread order, so "no later message" = last.
                let last = thread.messages.last();
                let Some(m) = last.filter(|m| {
                    m.send_id.as_deref() == Some(send_id.as_str()) && m.state == MessageState::Sent
                }) else {
                    skipped += 1;
                    continue;
                };
                let attached = apply_pick(&tx, &scope_of(&thread), &pick, &mut changed)?;
                tx.execute(
                    "UPDATE comment_messages SET state = 'draft', sendId = NULL, sentTo = NULL, \
                     turnId = NULL, sentAt = NULL, attachedTo = ?2, updatedAt = ?3 WHERE id = ?1",
                    params![m.id, attached, now],
                )?;
                tx.execute(
                    "UPDATE comment_threads SET resolvedAt = NULL, resolvedBy = NULL, \
                     updatedAt = ?2 WHERE id = ?1",
                    params![id, now],
                )?;
                restored += 1;
                changed.push(ref_of(&thread));
            }
            tx.commit()?;
            Ok(RestoredSend {
                restored,
                skipped,
                changed,
            })
        })
        .await
    }

    /// Comments per send id (schedule and queue chips). Ids without comments are
    /// absent.
    pub async fn comment_counts_by_send(
        &self,
        send_ids: Vec<String>,
    ) -> StoreResult<HashMap<String, u32>> {
        self.threads_db(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT COUNT(*) FROM comment_messages WHERE sendId = ?1 AND state != 'draft'",
            )?;
            let mut out = HashMap::new();
            for id in send_ids {
                let n: u32 = stmt.query_row(params![id], |r| r.get(0))?;
                if n > 0 {
                    out.insert(id, n);
                }
            }
            Ok(out)
        })
        .await
    }
}
