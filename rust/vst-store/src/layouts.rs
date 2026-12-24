//! Plain CRUD and compare-and-set for the unified `layouts` table.

use rusqlite::{params, OptionalExtension, Row};

use crate::{StoreHandle, StoreResult};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LayoutRow {
    pub base_kind: String,
    pub base_id: String,
    pub dir: String,
    pub rev: i64,
    pub json: String,
    pub updated_at: Option<String>,
}

/// Outcome of a `compare_and_set_layout` write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LayoutCasOutcome {
    /// Row was created (`rev = 1`) or updated (`rev = expected_rev + 1`).
    Written(LayoutRow),
    /// Existing row's `rev` did not match `expected_rev` (or row was absent when `expected_rev > 0`).
    Conflict { current_rev: i64 },
}

fn row_to_layout(r: &Row<'_>) -> rusqlite::Result<LayoutRow> {
    Ok(LayoutRow {
        base_kind: r.get(0)?,
        base_id: r.get(1)?,
        dir: r.get(2)?,
        rev: r.get(3)?,
        json: r.get(4)?,
        updated_at: r.get(5)?,
    })
}

const COLS: &str = "baseKind, baseId, dir, rev, json, updatedAt";

impl StoreHandle {
    pub async fn get_layout(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
    ) -> StoreResult<Option<LayoutRow>> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        self.with_conn(move |conn| {
            let sql = format!(
                "SELECT {COLS} FROM layouts WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3"
            );
            Ok(conn
                .query_row(&sql, params![bk, bid, d], row_to_layout)
                .optional()?)
        })
        .await
    }

    pub async fn upsert_layout(&self, row: LayoutRow) -> StoreResult<()> {
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO layouts (baseKind, baseId, dir, rev, json, updatedAt)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(baseKind, baseId, dir) DO UPDATE SET
                   rev = excluded.rev,
                   json = excluded.json,
                   updatedAt = excluded.updatedAt",
                params![
                    row.base_kind,
                    row.base_id,
                    row.dir,
                    row.rev,
                    row.json,
                    row.updated_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn delete_layout(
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
                "DELETE FROM layouts WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3",
                params![bk, bid, d],
            )?;
            Ok(n > 0)
        })
        .await
    }

    pub async fn delete_layouts_for_base(
        &self,
        base_kind: &str,
        base_id: &str,
    ) -> StoreResult<usize> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        self.with_conn(move |conn| {
            let n = conn.execute(
                "DELETE FROM layouts WHERE baseKind = ?1 AND baseId = ?2",
                params![bk, bid],
            )?;
            Ok(n)
        })
        .await
    }

    /// Atomically create (`expected_rev == 0`) or update (`expected_rev == current_rev`)
    /// a layout row. Returns `Conflict` if the row already exists when `expected_rev == 0`,
    /// is absent when `expected_rev > 0`, or has a different `rev`.
    pub async fn compare_and_set_layout(
        &self,
        base_kind: &str,
        base_id: &str,
        dir: &str,
        expected_rev: i64,
        json: &str,
        updated_at: &str,
    ) -> StoreResult<LayoutCasOutcome> {
        let bk = base_kind.to_string();
        let bid = base_id.to_string();
        let d = dir.to_string();
        let json_str = json.to_string();
        let ts = updated_at.to_string();
        self.with_conn(move |conn| {
            let tx = conn.unchecked_transaction()?;
            let existing: Option<i64> = tx
                .query_row(
                    "SELECT rev FROM layouts WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3",
                    params![bk, bid, d],
                    |r| r.get(0),
                )
                .optional()?;

            match (existing, expected_rev) {
                (None, 0) => {
                    let new_rev = 1;
                    tx.execute(
                        "INSERT INTO layouts (baseKind, baseId, dir, rev, json, updatedAt)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![bk, bid, d, new_rev, json_str, ts],
                    )?;
                    tx.commit()?;
                    Ok(LayoutCasOutcome::Written(LayoutRow {
                        base_kind: bk,
                        base_id: bid,
                        dir: d,
                        rev: new_rev,
                        json: json_str,
                        updated_at: Some(ts),
                    }))
                }
                (None, _) => {
                    tx.rollback()?;
                    Ok(LayoutCasOutcome::Conflict { current_rev: 0 })
                }
                (Some(cur), exp) if cur == exp => {
                    let new_rev = cur + 1;
                    tx.execute(
                        "UPDATE layouts SET rev = ?4, json = ?5, updatedAt = ?6
                         WHERE baseKind = ?1 AND baseId = ?2 AND dir = ?3",
                        params![bk, bid, d, new_rev, json_str, ts],
                    )?;
                    tx.commit()?;
                    Ok(LayoutCasOutcome::Written(LayoutRow {
                        base_kind: bk,
                        base_id: bid,
                        dir: d,
                        rev: new_rev,
                        json: json_str,
                        updated_at: Some(ts),
                    }))
                }
                (Some(cur), _) => {
                    tx.rollback()?;
                    Ok(LayoutCasOutcome::Conflict { current_rev: cur })
                }
            }
        })
        .await
    }
}
