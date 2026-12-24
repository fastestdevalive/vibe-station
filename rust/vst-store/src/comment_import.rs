//! One-time import of the old review comments into threads (`docs/COMMENTS.md`,
//! "Existing data"), and the same conversion for restoring an old sent card.
//!
//! The old tables are only read: `comments` rows and `held`
//! `scheduled_messages.commentsSnapshot` payloads are left untouched.
//! A failed import leaves [`RETRY_TABLE`] behind and runs again on each boot
//! until it succeeds.

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, Row};
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::comment_anchor::{
    AnchorReason, AnchorState, DiffScope, DiffSide, LineSpan, PathKind,
};
use vst_types::review_legacy::{CommentSurface, ReviewCommentSnapshot};
use vst_types::{Anchor, CommentTarget, TextDiff, TextSurface, TextTarget, USER_AUTHOR};

use crate::comment_attach::{apply_pick, attached_of, AttachPick};
use crate::comment_rows::{free_number, load_thread, ref_of, ThreadRef};
use crate::comment_tables::create_comment_tables;
use crate::{StoreHandle, StoreResult};

/// The `commentsSnapshot` object an old scheduled row holds.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct OldSchedule {
    state: String,
    scope_kind: ScopeKind,
    scope_id: String,
    comments: Vec<ReviewCommentSnapshot>,
}

/// Parse a snapshot; a comment's `anchor` / `anchorReason` from a newer build
/// reads as `cant_check` / none, so the only copy is never lost.
fn old_schedule(raw: &str) -> Option<OldSchedule> {
    let mut v: serde_json::Value = serde_json::from_str(raw).ok()?;
    if let Some(comments) = v.get_mut("comments").and_then(|c| c.as_array_mut()) {
        for o in comments.iter_mut().filter_map(|c| c.as_object_mut()) {
            let known = o.get("anchor").and_then(|a| a.as_str());
            if known.and_then(AnchorState::parse).is_none() {
                o.insert("anchor".into(), "cant_check".into());
            }
            let reason = o.get("anchorReason").and_then(|a| a.as_str());
            if reason.is_some_and(|a| AnchorReason::parse(a).is_none()) {
                o.remove("anchorReason");
            }
        }
    }
    serde_json::from_value(v).ok()
}

/// What an import did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ImportReport {
    pub threads: u32,
}

/// Exists only while an import is owed: it failed and has not succeeded since.
const RETRY_TABLE: &str = "comment_import_retry";

/// Create the thread tables and import the old comments, in one transaction.
/// `None` (nothing imported) when the import already happened, or when it
/// failed: it is then rolled back, the tables are created empty (the daemon
/// reads them) with [`RETRY_TABLE`], and the old tables keep the only copy, so
/// an upgrade never stops the daemon. Call after every table rebuild of
/// `ensure_schema`.
pub fn import_legacy_comments(db: &Connection) -> rusqlite::Result<Option<ImportReport>> {
    try_import(db).or_else(|e| {
        // SQLite errors name tables and columns, never row values.
        tracing::error!("[vst] comment import failed, starting with no comment threads: {e}");
        if let Err(e) = create_tables_owing_import(db) {
            tracing::error!("[vst] comment tables could not be created: {e}");
        }
        Ok(None)
    })
}

/// The marker and the empty tables together: tables without the marker would
/// read as "already imported".
fn create_tables_owing_import(db: &Connection) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS {RETRY_TABLE} (owed INTEGER)"
    ))?;
    create_comment_tables(&tx)?;
    tx.commit()
}

fn table_exists(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![name],
        |r| r.get(0),
    )
}

fn try_import(db: &Connection) -> rusqlite::Result<Option<ImportReport>> {
    if table_exists(db, "comment_threads")? && !table_exists(db, RETRY_TABLE)? {
        return Ok(None);
    }
    // Outside the import transaction, so it holds even when the import fails.
    // Every unsent row that had comments keeps needing them: one whose comments
    // did not come across fails (`comments_changed`), it never goes out bare.
    // Reading a row assumes the same (`SCHEDULED_COLS`), should this fail.
    db.execute(
        "UPDATE scheduled_messages SET withComments = 1 \
         WHERE commentsSnapshot IS NOT NULL AND status IN ('pending','failed')",
        [],
    )?;
    let tx = db.unchecked_transaction()?;
    create_comment_tables(&tx)?;
    let now: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now')", [], |r| {
        r.get(0)
    })?;
    let mut report = ImportReport::default();
    import_rows(&tx, &now, &mut report)?;
    import_scheduled(&tx, &now, &mut report)?;
    tx.execute_batch(&format!("DROP TABLE IF EXISTS {RETRY_TABLE}"))?;
    tx.commit()?;
    Ok(Some(report))
}

/// How an imported comment's one message is stored.
#[derive(Default)]
struct Message<'a> {
    attached_to: Option<&'a str>,
    /// `Some((send id, receiver))` = `sending`, else `draft`.
    sending: Option<(&'a str, &'a str)>,
}

fn span(start: Option<u32>, end: Option<u32>) -> Option<LineSpan> {
    start.map(|start| LineSpan {
        start,
        end: end.unwrap_or(start),
    })
}

/// The target and anchor of an old comment.
fn convert(s: &ReviewCommentSnapshot) -> (CommentTarget, Option<Anchor>) {
    let stored = span(s.line_start, s.line_end);
    let surface = match s.surface {
        CommentSurface::Diff => TextSurface::Diff,
        CommentSurface::File => TextSurface::File,
        CommentSurface::Markdown => TextSurface::Markdown,
        CommentSurface::HtmlSource => TextSurface::HtmlSource,
    };
    let diff = (s.surface == CommentSurface::Diff).then(|| TextDiff {
        scope: s.diff_scope.unwrap_or(DiffScope::Local),
        side: s.side.unwrap_or(DiffSide::New),
        base_sha: s.base_sha.clone(),
        old: span(s.old_start, s.old_end),
        new: span(s.new_start, s.new_end),
    });
    let target = CommentTarget::Text(TextTarget {
        surface,
        path: s.path.clone(),
        path_kind: s.path_kind,
        lines: stored.or(s.lines),
        diff,
        quote: s.quote.clone(),
        prefix: s.prefix.clone(),
        suffix: s.suffix.clone(),
        occurrence: s.occurrence,
    });
    let anchor = Anchor {
        state: s.anchor,
        reason: s.anchor_reason.map(|r| r.as_str().to_string()),
        lines: s.lines.filter(|l| stored.is_some_and(|st| st != *l)),
        moved_from: s.moved_from.clone(),
    };
    let moved = anchor.state != AnchorState::Anchored
        || anchor.lines.is_some()
        || anchor.moved_from.is_some();
    (target, moved.then_some(anchor))
}

/// Insert one old comment as a thread with one message. `false` when a thread
/// with its id already exists.
fn insert_one(
    conn: &Connection,
    scope: &ScopeKey,
    s: &ReviewCommentSnapshot,
    message: &Message<'_>,
    now: &str,
) -> rusqlite::Result<bool> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM comment_threads WHERE id = ?1)",
        params![s.id],
        |r| r.get(0),
    )?;
    if exists {
        return Ok(false);
    }
    let (target, anchor) = convert(s);
    let number = free_number(conn, scope, Some(s.pin))?;
    let created = s.created_at.as_deref().unwrap_or(now);
    conn.execute(
        "INSERT INTO comment_threads (id, scopeKind, scopeId, number, targetKind, targetKey, \
         target, anchor, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, 'text', ?5, ?6, ?7, ?8, ?9)",
        params![
            s.id,
            scope.scope_kind.as_str(),
            scope.scope_id,
            number,
            s.path,
            serde_json::to_string(&target).unwrap_or_default(),
            anchor.and_then(|a| serde_json::to_string(&a).ok()),
            created,
            now,
        ],
    )?;
    let (state, send_id, sent_to) = match message.sending {
        Some((send, to)) => ("sending", Some(send), Some(to)),
        None => ("draft", None, None),
    };
    conn.execute(
        "INSERT INTO comment_messages (id, threadId, author, text, state, attachedTo, sendId, \
         sentTo, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            format!("{}:m", s.id),
            s.id,
            USER_AUTHOR,
            s.text,
            state,
            message.attached_to,
            send_id,
            sent_to,
            created,
            now,
        ],
    )?;
    Ok(true)
}

struct OldRow {
    scope: ScopeKey,
    snapshot: ReviewCommentSnapshot,
    attached_to: Option<String>,
    attached_at: String,
    held: bool,
}

fn old_row(r: &Row<'_>) -> rusqlite::Result<OldRow> {
    let text = |i: usize| r.get::<_, Option<String>>(i);
    let kind: String = r.get(1)?;
    let line_start: Option<u32> = r.get(10)?;
    let line_end: Option<u32> = r.get(11)?;
    let current = span(r.get(22)?, r.get(23)?);
    let held: Option<String> = text(27)?;
    // Held rows are never shown as attached.
    let attached = if held.is_some() { None } else { text(25)? };
    Ok(OldRow {
        scope: ScopeKey {
            scope_kind: ScopeKind::parse(&kind).unwrap_or(ScopeKind::Worktree),
            scope_id: r.get(2)?,
        },
        snapshot: ReviewCommentSnapshot {
            id: r.get(0)?,
            pin: r.get(3)?,
            path: r.get(4)?,
            path_kind: PathKind::parse(&r.get::<_, String>(5)?).unwrap_or(PathKind::Repo),
            surface: CommentSurface::parse(&r.get::<_, String>(6)?).unwrap_or(CommentSurface::File),
            diff_scope: text(7)?.as_deref().and_then(DiffScope::parse),
            base_sha: text(8)?,
            side: text(9)?.as_deref().and_then(DiffSide::parse),
            line_start,
            line_end,
            old_start: r.get(12)?,
            old_end: r.get(13)?,
            new_start: r.get(14)?,
            new_end: r.get(15)?,
            quote: r.get(16)?,
            prefix: r.get(17)?,
            suffix: r.get(18)?,
            occurrence: r.get(19)?,
            text: r.get(20)?,
            anchor: AnchorState::parse(&r.get::<_, String>(21)?).unwrap_or(AnchorState::Anchored),
            anchor_reason: text(28)?.as_deref().and_then(AnchorReason::parse),
            lines: current.or_else(|| span(line_start, line_end)),
            moved_from: text(24)?,
            created_at: text(26)?,
        },
        attached_to: attached.and_then(|a| a.strip_prefix("session:").map(str::to_string)),
        attached_at: text(29)?.unwrap_or_default(),
        held: held.is_some(),
    })
}

fn import_rows(conn: &Connection, now: &str, report: &mut ImportReport) -> rusqlite::Result<()> {
    // Live rows first: they keep their pins, held rows are renumbered around them.
    let rows: Vec<OldRow> = {
        let mut stmt = conn.prepare(
            "SELECT id, scopeKind, scopeId, pin, path, pathKind, surface, diffScope, baseSha, \
             side, lineStart, lineEnd, oldStart, oldEnd, newStart, newEnd, quote, prefix, suffix, \
             occurrence, text, anchor, curStart, curEnd, movedFrom, attachedTo, createdAt, heldBy, \
             anchorReason, attachedAt FROM comments ORDER BY heldBy IS NOT NULL, scopeKind, \
             scopeId, pin, createdAt, id",
        )?;
        // A row that does not decode is left in the old table: it must not stop boot.
        let decoded = stmt.query_map([], |r| {
            Ok(old_row(r).map_err(|_| r.get::<_, String>(0).unwrap_or_default()))
        })?;
        let mut rows = Vec::new();
        for row in decoded {
            match row? {
                Ok(row) => rows.push(row),
                Err(id) => {
                    tracing::warn!(row = %id, "[vst] comment import: unreadable row skipped")
                }
            }
        }
        rows
    };
    // Only the scope's most recently attached session stays attached.
    let mut latest: HashMap<&ScopeKey, (&str, &str)> = HashMap::new();
    for r in &rows {
        if let Some(session) = r.attached_to.as_deref() {
            let best = latest.entry(&r.scope).or_insert((&r.attached_at, session));
            if r.attached_at.as_str() > best.0 {
                *best = (&r.attached_at, session);
            }
        }
    }
    // A retry can find drafts made since: theirs is the scope's one attachment.
    // Read before any row is imported.
    let mut taken: HashSet<&ScopeKey> = HashSet::new();
    for scope in latest.keys() {
        if attached_of(conn, scope)?.is_some() {
            taken.insert(*scope);
        }
    }
    for r in &rows {
        let attached = r.attached_to.as_deref().filter(|s| {
            !r.held
                && !taken.contains(&r.scope)
                && latest.get(&r.scope).is_some_and(|(_, keep)| keep == s)
        });
        let message = Message {
            attached_to: attached,
            sending: None,
        };
        report.threads += u32::from(insert_one(conn, &r.scope, &r.snapshot, &message, now)?);
    }
    Ok(())
}

fn import_scheduled(
    conn: &Connection,
    now: &str,
    report: &mut ImportReport,
) -> rusqlite::Result<()> {
    // `sent` rows keep a `held` payload after a Terminal paste: those comments
    // were delivered, so only pending and failed rows are read.
    let rows: Vec<(String, String, String, Option<String>, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, sessionId, status, origin, commentsSnapshot FROM scheduled_messages \
             WHERE commentsSnapshot IS NOT NULL AND status IN ('pending','failed') \
             ORDER BY createdAt, id",
        )?;
        let decoded = stmt.query_map([], |r| {
            let all = || -> rusqlite::Result<_> {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            };
            Ok(all().map_err(|_| r.get::<_, String>(0).unwrap_or_default()))
        })?;
        let mut rows = Vec::new();
        for row in decoded {
            match row? {
                Ok(row) => rows.push(row),
                Err(id) => {
                    tracing::warn!(row = %id, "[vst] comment import: unreadable row skipped")
                }
            }
        }
        rows
    };
    for (row_id, session_id, status, origin, raw) in rows {
        let Some(payload) = old_schedule(&raw) else {
            tracing::warn!(row = %row_id, "[vst] comment import: unreadable snapshot");
            continue;
        };
        if payload.state != "held" {
            continue;
        }
        let scope = ScopeKey {
            scope_kind: payload.scope_kind,
            scope_id: payload.scope_id.clone(),
        };
        let scheduled = status == "pending" && origin.as_deref() != Some("immediate");
        let message = Message {
            attached_to: scheduled.then_some(session_id.as_str()),
            sending: scheduled.then_some((row_id.as_str(), session_id.as_str())),
        };
        for s in &payload.comments {
            report.threads += u32::from(insert_one(conn, &scope, s, &message, now)?);
        }
    }
    Ok(())
}

impl StoreHandle {
    /// Restore an old sent card: new threads with drafts from its snapshots,
    /// skipping ids that already have a thread. Returns the changed threads (the
    /// attach pick may move others) and how many were created.
    pub async fn import_card_comments(
        &self,
        scope: &ScopeKey,
        snapshots: Vec<ReviewCommentSnapshot>,
        pick: AttachPick,
        now: &str,
    ) -> StoreResult<(Vec<ThreadRef>, u32)> {
        let (scope, now) = (scope.clone(), now.to_string());
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let mut changed = Vec::new();
            let attached = apply_pick(&tx, &scope, &pick, &mut changed)?;
            let message = Message {
                attached_to: attached.as_deref(),
                sending: None,
            };
            let mut created = 0;
            for s in &snapshots {
                if insert_one(&tx, &scope, s, &message, &now)? {
                    created += 1;
                    if let Some(thread) = load_thread(&tx, &s.id)? {
                        changed.push(ref_of(&thread));
                    }
                }
            }
            tx.commit()?;
            Ok((changed, created))
        })
        .await
    }
}
