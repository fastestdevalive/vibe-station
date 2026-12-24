//! CRUD, listing union, and purge rules for the `folders` table (`(baseKind, baseId, dir)` PK).

use std::collections::{BTreeSet, HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension, Row};
use vst_types::domain::SessionRecord;

use crate::{StoreHandle, StoreResult};

#[derive(Clone, Debug, PartialEq)]
pub struct FolderRow {
    pub base_kind: String,
    pub base_id: String,
    pub dir: String,
    pub hidden_at: Option<String>,
    pub pinned_at: Option<String>,
    pub sort_order: Option<f64>,
}

/// One entry in the `(active session dirs) ∪ (pinned folder rows)` listing.
#[derive(Clone, Debug, PartialEq)]
pub struct FolderListingEntry {
    pub row: FolderRow,
    pub session_count: usize,
}

fn row_to_folder(r: &Row<'_>) -> rusqlite::Result<FolderRow> {
    Ok(FolderRow {
        base_kind: r.get(0)?,
        base_id: r.get(1)?,
        dir: r.get(2)?,
        hidden_at: r.get(3)?,
        pinned_at: r.get(4)?,
        sort_order: r.get(5)?,
    })
}

const COLS: &str = "baseKind, baseId, dir, hiddenAt, pinnedAt, sortOrder";

impl StoreHandle {
    pub async fn get_folder(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
    ) -> StoreResult<Option<FolderRow>> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| get_folder_in(conn, &bk, &bid, &d))
            .await
    }

    pub async fn list_folders_for_base(
        &self,
        base_kind: &str,
        base_id: &str,
    ) -> StoreResult<Vec<FolderRow>> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        self.with_conn(move |conn| list_folders_for_base_in(conn, &bk, &bid))
            .await
    }

    pub async fn list_pinned_folders(&self) -> StoreResult<Vec<FolderRow>> {
        self.with_conn(|conn| {
            let sql = format!("SELECT {COLS} FROM folders WHERE pinnedAt IS NOT NULL");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([], row_to_folder)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .await
    }

    pub async fn upsert_folder(&self, row: FolderRow) -> StoreResult<()> {
        self.with_conn(move |conn| upsert_folder_in(conn, &row))
            .await
    }

    pub async fn delete_folder(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
    ) -> StoreResult<bool> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| {
            let n = conn.execute(
                "DELETE FROM folders WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3",
                params![bk, bid, d],
            )?;
            Ok(n > 0)
        })
        .await
    }

    pub async fn delete_folders_for_base(
        &self,
        base_kind: &str,
        base_id: &str,
    ) -> StoreResult<usize> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        self.with_conn(move |conn| {
            let n = conn.execute(
                "DELETE FROM folders WHERE baseKind = ?1 AND baseId = ?2",
                params![bk, bid],
            )?;
            Ok(n)
        })
        .await
    }

    /// Set or clear `pinnedAt` on a folder row. When clearing `pinnedAt`,
    /// purges the folder (and its layout) if no active session uses `dir`.
    pub async fn set_folder_pinned(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
        pinned_at: Option<String>,
    ) -> StoreResult<FolderRow> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| {
            let tx = conn.unchecked_transaction()?;
            let existing = get_folder_in(&tx, &bk, &bid, &d)?;
            let mut row = existing.clone().unwrap_or(FolderRow {
                base_kind: bk.clone(),
                base_id: bid.clone(),
                dir: d.clone(),
                hidden_at: None,
                pinned_at: None,
                sort_order: None,
            });
            match (&row.pinned_at, pinned_at) {
                (Some(_), Some(_)) => {}
                (_, new_val) => row.pinned_at = new_val,
            }
            if row.pinned_at.is_some() || existing.is_some() {
                upsert_folder_in(&tx, &row)?;
            }
            if row.pinned_at.is_none() {
                purge_folder_if_unused_in(&tx, &bk, &bid, &d)?;
            }
            tx.commit()?;
            Ok(row)
        })
        .await
    }

    /// Set or clear `hiddenAt` on a folder row. Hiding also clears `pinnedAt`
    /// (FA §6). Unhiding purges the row (and its layout) if `pinnedAt` is null
    /// and no active session uses `dir`.
    pub async fn set_folder_hidden(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
        hidden_at: Option<String>,
    ) -> StoreResult<FolderRow> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| {
            let tx = conn.unchecked_transaction()?;
            let existing = get_folder_in(&tx, &bk, &bid, &d)?;
            let mut row = existing.clone().unwrap_or(FolderRow {
                base_kind: bk.clone(),
                base_id: bid.clone(),
                dir: d.clone(),
                hidden_at: None,
                pinned_at: None,
                sort_order: None,
            });
            row.hidden_at = hidden_at;
            if row.hidden_at.is_some() {
                row.pinned_at = None;
            }
            if row.hidden_at.is_some() || existing.is_some() {
                upsert_folder_in(&tx, &row)?;
            }
            if row.hidden_at.is_none() && row.pinned_at.is_none() {
                purge_folder_if_unused_in(&tx, &bk, &bid, &d)?;
            }
            tx.commit()?;
            Ok(row)
        })
        .await
    }

    /// Clear `hiddenAt` when a session is created in a hidden folder.
    /// Returns `Some(updated_row)` only when `hiddenAt` was actually set.
    pub async fn clear_folder_hidden_if_set(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
    ) -> StoreResult<Option<FolderRow>> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| {
            let Some(mut row) = get_folder_in(conn, &bk, &bid, &d)? else {
                return Ok(None);
            };
            if row.hidden_at.is_none() {
                return Ok(None);
            }
            row.hidden_at = None;
            upsert_folder_in(conn, &row)?;
            Ok(Some(row))
        })
        .await
    }

    /// Set `sortOrder` on a folder row, preserving any existing `hiddenAt`/`pinnedAt`.
    pub async fn set_folder_sort_order(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
        sort_order: f64,
    ) -> StoreResult<FolderRow> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| {
            let mut row = get_folder_in(conn, &bk, &bid, &d)?.unwrap_or(FolderRow {
                base_kind: bk.clone(),
                base_id: bid.clone(),
                dir: d.clone(),
                hidden_at: None,
                pinned_at: None,
                sort_order: None,
            });
            row.sort_order = Some(sort_order);
            upsert_folder_in(conn, &row)?;
            Ok(row)
        })
        .await
    }

    /// Delete the folder row (and its `layouts` row) when no non-superseded
    /// session in `(base_kind, base_id)` uses `dir` and `pinnedAt` is null.
    pub async fn purge_folder_if_unused(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
    ) -> StoreResult<bool> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| {
            let tx = conn.unchecked_transaction()?;
            let purged = purge_folder_if_unused_in(&tx, &bk, &bid, &d)?;
            tx.commit()?;
            Ok(purged)
        })
        .await
    }

    /// Compute `(dirs of non-superseded sessions) ∪ (rows with pinnedAt)` for a base.
    pub async fn list_folders_union(
        &self,
        base_kind: &str,
        base_id: &str,
        sessions: &[SessionRecord],
    ) -> StoreResult<Vec<FolderListingEntry>> {
        let rows = self.list_folders_for_base(base_kind, base_id).await?;
        Ok(merge_folder_union(base_kind, base_id, rows, sessions))
    }
}

/// Pure union of `folders` rows (kept if `pinnedAt` is set or sessions use `dir`)
/// with active session `dir`s in the same base.
pub fn merge_folder_union(
    base_kind: &str,
    base_id: &str,
    rows: Vec<FolderRow>,
    sessions: &[SessionRecord],
) -> Vec<FolderListingEntry> {
    let all_ids: HashSet<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
    let mut counts: HashMap<String, usize> = HashMap::new();
    for s in sessions {
        if s.dir.is_empty() {
            continue;
        }
        if s.superseded_by
            .as_deref()
            .is_some_and(|n| all_ids.contains(n))
        {
            continue;
        }
        *counts.entry(s.dir.clone()).or_insert(0) += 1;
    }

    let mut by_dir: HashMap<String, FolderRow> = rows
        .into_iter()
        .filter(|r| !r.dir.is_empty())
        .map(|r| (r.dir.clone(), r))
        .collect();

    let mut dirs: BTreeSet<String> = counts.keys().cloned().collect();
    for (dir, row) in &by_dir {
        if row.pinned_at.is_some() {
            dirs.insert(dir.clone());
        }
    }

    let mut out: Vec<FolderListingEntry> = dirs
        .into_iter()
        .map(|dir| {
            let session_count = counts.get(&dir).copied().unwrap_or(0);
            let row = by_dir.remove(&dir).unwrap_or(FolderRow {
                base_kind: base_kind.to_string(),
                base_id: base_id.to_string(),
                dir,
                hidden_at: None,
                pinned_at: None,
                sort_order: None,
            });
            FolderListingEntry { row, session_count }
        })
        .collect();

    out.sort_by(|a, b| match (a.row.sort_order, b.row.sort_order) {
        (Some(x), Some(y)) => x.total_cmp(&y).then_with(|| a.row.dir.cmp(&b.row.dir)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.row.dir.cmp(&b.row.dir),
    });
    out
}

fn get_folder_in(
    conn: &Connection,
    base_kind: &str,
    base_id: &str,
    dir: &str,
) -> StoreResult<Option<FolderRow>> {
    let sql =
        format!("SELECT {COLS} FROM folders WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3");
    Ok(conn
        .query_row(&sql, params![base_kind, base_id, dir], row_to_folder)
        .optional()?)
}

fn list_folders_for_base_in(
    conn: &Connection,
    base_kind: &str,
    base_id: &str,
) -> StoreResult<Vec<FolderRow>> {
    let sql = format!(
        "SELECT {COLS} FROM folders WHERE baseKind = ?1 AND baseId = ?2 ORDER BY sortOrder ASC, dir ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![base_kind, base_id], row_to_folder)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn upsert_folder_in(conn: &Connection, row: &FolderRow) -> StoreResult<()> {
    conn.execute(
        "INSERT INTO folders (baseKind, baseId, dir, hiddenAt, pinnedAt, sortOrder)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(baseKind, baseId, dir) DO UPDATE SET
           hiddenAt = excluded.hiddenAt,
           pinnedAt = excluded.pinnedAt,
           sortOrder = excluded.sortOrder",
        params![
            row.base_kind,
            row.base_id,
            row.dir,
            row.hidden_at,
            row.pinned_at,
            row.sort_order,
        ],
    )?;
    Ok(())
}

fn base_has_active_session_in_dir(
    conn: &Connection,
    base_kind: &str,
    base_id: &str,
    dir: &str,
) -> StoreResult<bool> {
    let found: Option<i64> = match base_kind {
        "project" => conn
            .query_row(
                "SELECT 1 FROM sessions s
                 WHERE s.projectId = ?1 AND s.worktreeId IS NULL AND s.dir = ?2
                   AND (s.supersededBy IS NULL OR NOT EXISTS (
                       SELECT 1 FROM sessions s2 WHERE s2.id = s.supersededBy AND s2.projectId = ?1
                   ))
                 LIMIT 1",
                params![base_id, dir],
                |r| r.get(0),
            )
            .optional()?,
        "worktree" => conn
            .query_row(
                "SELECT 1 FROM sessions s
                 WHERE s.worktreeId = ?1 AND s.dir = ?2
                   AND (s.supersededBy IS NULL OR NOT EXISTS (
                       SELECT 1 FROM sessions s2 WHERE s2.id = s.supersededBy AND s2.projectId = s.projectId
                   ))
                 LIMIT 1",
                params![base_id, dir],
                |r| r.get(0),
            )
            .optional()?,
        _ => None,
    };
    Ok(found.is_some())
}

fn purge_folder_if_unused_in(
    conn: &Connection,
    base_kind: &str,
    base_id: &str,
    dir: &str,
) -> StoreResult<bool> {
    let row = get_folder_in(conn, base_kind, base_id, dir)?;
    if row.as_ref().is_some_and(|r| r.pinned_at.is_some()) {
        return Ok(false);
    }
    if base_has_active_session_in_dir(conn, base_kind, base_id, dir)? {
        return Ok(false);
    }
    let folders_deleted = if row.is_some() {
        conn.execute(
            "DELETE FROM folders WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3",
            params![base_kind, base_id, dir],
        )?
    } else {
        0
    };
    let layouts_deleted = conn.execute(
        "DELETE FROM layouts WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3",
        params![base_kind, base_id, dir],
    )?;
    Ok(folders_deleted > 0 || layouts_deleted > 0)
}
