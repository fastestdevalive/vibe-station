//! Which session a scope's drafts are attached to. One scope has at most one
//! attached session among its drafts; `vst-review` computes the candidate and
//! these statements apply it inside the writing transaction.

use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use vst_types::artifacts::ScopeKey;
use vst_types::{CommentError, MessageState};

use crate::comment_rows::{load_thread, refs_where, scope_of, CommentResult, ThreadRef};
use crate::{StoreHandle, StoreResult};

/// The facts of an agent pick, computed before the transaction.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AttachPick {
    /// Sessions that can still receive comments.
    pub receivable: HashSet<String>,
    /// The maker / main agent choice, used when no draft is attached yet.
    pub fallback: Option<String>,
}

const SCOPE_DRAFTS: &str = "state = 'draft' AND threadId IN \
    (SELECT id FROM comment_threads WHERE scopeKind = ?1 AND scopeId = ?2)";

/// The session the scope's drafts are attached to.
pub(crate) fn attached_of(conn: &Connection, scope: &ScopeKey) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        &format!(
            "SELECT attachedTo FROM comment_messages WHERE {SCOPE_DRAFTS} \
             AND attachedTo IS NOT NULL ORDER BY rowid DESC LIMIT 1"
        ),
        params![scope.scope_kind.as_str(), scope.scope_id],
        |r| r.get(0),
    )
    .optional()
}

/// The session a new draft of `scope` goes to: the one other drafts are
/// attached to while it can receive, else the pick's fallback. Drafts left on a
/// session that cannot receive are detached.
pub(crate) fn apply_pick(
    conn: &Connection,
    scope: &ScopeKey,
    pick: &AttachPick,
    changed: &mut Vec<ThreadRef>,
) -> rusqlite::Result<Option<String>> {
    let current = attached_of(conn, scope)?;
    if let Some(s) = current.as_ref().filter(|s| pick.receivable.contains(*s)) {
        return Ok(Some(s.clone()));
    }
    if current.is_some() {
        changed.extend(set_attached(conn, scope, None)?);
    }
    Ok(pick.fallback.clone())
}

/// Attach (or detach) every draft of the scope; returns the threads that changed.
pub(crate) fn set_attached(
    conn: &Connection,
    scope: &ScopeKey,
    session: Option<&str>,
) -> rusqlite::Result<Vec<ThreadRef>> {
    let binds: [&dyn rusqlite::ToSql; 3] = [&scope.scope_kind.as_str(), &scope.scope_id, &session];
    let select = format!(
        "SELECT threadId FROM comment_messages WHERE {SCOPE_DRAFTS} AND attachedTo IS NOT ?3"
    );
    let changed = refs_where(conn, &select, &binds)?;
    conn.execute(
        &format!(
            "UPDATE comment_messages SET attachedTo = ?3 \
             WHERE {SCOPE_DRAFTS} AND attachedTo IS NOT ?3"
        ),
        binds,
    )?;
    Ok(changed)
}

impl StoreHandle {
    /// Attach every draft of the scope to `session` (`None` detaches). Returns
    /// the changed threads and the ids of every thread with a draft.
    pub async fn attach_comment_drafts(
        &self,
        scope: &ScopeKey,
        session: Option<String>,
    ) -> StoreResult<(Vec<ThreadRef>, Vec<String>)> {
        let scope = scope.clone();
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let changed = set_attached(&tx, &scope, session.as_deref())?;
            let ids = {
                let mut stmt = tx.prepare(&format!(
                    "SELECT threadId FROM comment_messages WHERE {SCOPE_DRAFTS} ORDER BY rowid"
                ))?;
                let ids = stmt
                    .query_map(params![scope.scope_kind.as_str(), scope.scope_id], |r| {
                        r.get(0)
                    })?
                    .collect::<Result<Vec<String>, _>>()?;
                ids
            };
            tx.commit()?;
            Ok((changed, ids))
        })
        .await
    }

    /// Attach the drafts of `ids` to `session`, or detach just them (`None`).
    /// With a session, drafts attached elsewhere move too: one agent per scope.
    /// Refuses the whole call, writing nothing, when an id has no draft in the
    /// scope or is of an unknown kind.
    pub async fn attach_some_comment_drafts(
        &self,
        scope: &ScopeKey,
        session: Option<String>,
        ids: Vec<String>,
    ) -> CommentResult<Vec<ThreadRef>> {
        let scope = scope.clone();
        self.threads_db(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut drafts: Vec<&String> = Vec::new();
            let mut seen = HashSet::new();
            let mut missing = false;
            for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
                let thread = load_thread(&tx, id)?.filter(|t| scope_of(t) == scope);
                if thread.as_ref().is_some_and(|t| t.target.kind().is_none()) {
                    return Ok(Err(CommentError::InvalidTarget));
                }
                let draft = thread
                    .is_some_and(|t| t.messages.iter().any(|m| m.state == MessageState::Draft));
                if draft {
                    drafts.push(id);
                } else {
                    missing = true;
                }
            }
            if missing {
                return Ok(Err(CommentError::Changed {
                    remaining: u32::try_from(drafts.len()).unwrap_or(u32::MAX),
                }));
            }
            let mut changed = Vec::new();
            if let Some(session) = session.as_deref() {
                let elsewhere: [&dyn rusqlite::ToSql; 3] =
                    [&scope.scope_kind.as_str(), &scope.scope_id, &session];
                let filter =
                    format!("{SCOPE_DRAFTS} AND attachedTo IS NOT NULL AND attachedTo != ?3");
                changed.extend(refs_where(
                    &tx,
                    &format!("SELECT threadId FROM comment_messages WHERE {filter}"),
                    &elsewhere,
                )?);
                tx.execute(
                    &format!("UPDATE comment_messages SET attachedTo = ?3 WHERE {filter}"),
                    elsewhere,
                )?;
            }
            for id in drafts {
                let binds: [&dyn rusqlite::ToSql; 2] = [id, &session];
                let filter = "state = 'draft' AND threadId = ?1 AND attachedTo IS NOT ?2";
                changed.extend(refs_where(
                    &tx,
                    &format!("SELECT threadId FROM comment_messages WHERE {filter}"),
                    &binds,
                )?);
                tx.execute(
                    &format!("UPDATE comment_messages SET attachedTo = ?2 WHERE {filter}"),
                    binds,
                )?;
            }
            tx.commit()?;
            Ok(Ok(changed))
        })
        .await
    }

    /// Drafts attached to `old` move to `new` (`None` = detach).
    pub async fn reattach_comment_drafts(
        &self,
        old: &str,
        new: Option<String>,
    ) -> StoreResult<Vec<ThreadRef>> {
        let old = old.to_string();
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let changed = refs_where(
                &tx,
                "SELECT threadId FROM comment_messages WHERE state = 'draft' AND attachedTo = ?1",
                &[&old],
            )?;
            tx.execute(
                "UPDATE comment_messages SET attachedTo = ?2 \
                 WHERE state = 'draft' AND attachedTo = ?1",
                params![old, new],
            )?;
            tx.commit()?;
            Ok(changed)
        })
        .await
    }

    /// Boot repair: drafts and in-flight messages attached to a session that can
    /// no longer receive are detached.
    pub async fn detach_unreceivable_comments(
        &self,
        receivable: HashSet<String>,
    ) -> StoreResult<Vec<ThreadRef>> {
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let attached: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT DISTINCT attachedTo FROM comment_messages \
                     WHERE state != 'sent' AND attachedTo IS NOT NULL",
                )?;
                let rows = stmt
                    .query_map([], |r| r.get(0))?
                    .collect::<Result<Vec<String>, _>>()?;
                rows
            };
            let mut changed = Vec::new();
            for session in attached.iter().filter(|s| !receivable.contains(*s)) {
                changed.extend(refs_where(
                    &tx,
                    "SELECT threadId FROM comment_messages WHERE state != 'sent' AND attachedTo = ?1",
                    &[session],
                )?);
                tx.execute(
                    "UPDATE comment_messages SET attachedTo = NULL \
                     WHERE state != 'sent' AND attachedTo = ?1",
                    params![session],
                )?;
            }
            tx.commit()?;
            Ok(changed)
        })
        .await
    }
}
