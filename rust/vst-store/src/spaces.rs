//! Plain CRUD for the `spaces` and `space_members` tables.

use rusqlite::{params, OptionalExtension, Row};

use crate::{StoreHandle, StoreResult};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceRow {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub pinned_at: Option<String>,
    pub rev: i64,
    pub import_key: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SpaceMemberRow {
    pub id: String,
    pub space_id: String,
    pub kind: String,
    pub session_id: Option<String>,
    pub base_kind: Option<String>,
    pub base_id: Option<String>,
    pub dir: Option<String>,
    pub position: f64,
    pub added_at: String,
    pub direct: bool,
}

fn row_to_space(r: &Row<'_>) -> rusqlite::Result<SpaceRow> {
    Ok(SpaceRow {
        id: r.get(0)?,
        name: r.get(1)?,
        icon: r.get(2)?,
        pinned_at: r.get(3)?,
        rev: r.get(4)?,
        import_key: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}

fn row_to_member(r: &Row<'_>) -> rusqlite::Result<SpaceMemberRow> {
    Ok(SpaceMemberRow {
        id: r.get(0)?,
        space_id: r.get(1)?,
        kind: r.get(2)?,
        session_id: r.get(3)?,
        base_kind: r.get(4)?,
        base_id: r.get(5)?,
        dir: r.get(6)?,
        position: r.get(7)?,
        added_at: r.get(8)?,
        direct: r.get::<_, i64>(9)? != 0,
    })
}

const SPACE_COLS: &str = "id, name, icon, pinnedAt, rev, importKey, createdAt, updatedAt";
const MEMBER_COLS: &str =
    "id, spaceId, kind, sessionId, baseKind, baseId, dir, position, addedAt, direct";

impl StoreHandle {
    pub async fn list_spaces(&self) -> StoreResult<Vec<SpaceRow>> {
        self.with_conn(|conn| {
            let sql = format!("SELECT {SPACE_COLS} FROM spaces ORDER BY createdAt ASC, id ASC");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([], row_to_space)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
    }

    pub async fn get_space(&self, id: &str) -> StoreResult<Option<SpaceRow>> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let sql = format!("SELECT {SPACE_COLS} FROM spaces WHERE id = ?1");
            Ok(conn.query_row(&sql, [id], row_to_space).optional()?)
        })
        .await
    }

    pub async fn get_space_by_import_key(&self, import_key: &str) -> StoreResult<Option<SpaceRow>> {
        let key = import_key.to_string();
        self.with_conn(move |conn| {
            let sql = format!("SELECT {SPACE_COLS} FROM spaces WHERE importKey = ?1");
            Ok(conn.query_row(&sql, [key], row_to_space).optional()?)
        })
        .await
    }

    pub async fn upsert_space(&self, row: SpaceRow) -> StoreResult<()> {
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO spaces (id, name, icon, pinnedAt, rev, importKey, createdAt, updatedAt)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   icon = excluded.icon,
                   pinnedAt = excluded.pinnedAt,
                   rev = excluded.rev,
                   importKey = excluded.importKey,
                   updatedAt = excluded.updatedAt",
                params![
                    row.id,
                    row.name,
                    row.icon,
                    row.pinned_at,
                    row.rev,
                    row.import_key,
                    row.created_at,
                    row.updated_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn delete_space(&self, id: &str) -> StoreResult<bool> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let txn = conn.unchecked_transaction()?;
            txn.execute("DELETE FROM space_members WHERE spaceId = ?1", [&id])?;
            let n = txn.execute("DELETE FROM spaces WHERE id = ?1", [&id])?;
            txn.commit()?;
            Ok(n > 0)
        })
        .await
    }

    pub async fn list_space_members(&self, space_id: &str) -> StoreResult<Vec<SpaceMemberRow>> {
        let sid = space_id.to_string();
        self.with_conn(move |conn| {
            let sql = format!(
                "SELECT {MEMBER_COLS} FROM space_members WHERE spaceId = ?1 ORDER BY position ASC, addedAt ASC, id ASC"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([sid], row_to_member)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
    }

    pub async fn upsert_space_member(&self, row: SpaceMemberRow) -> StoreResult<()> {
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO space_members (id, spaceId, kind, sessionId, baseKind, baseId, dir, position, addedAt, direct)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(id) DO UPDATE SET
                   kind = excluded.kind,
                   sessionId = excluded.sessionId,
                   baseKind = excluded.baseKind,
                   baseId = excluded.baseId,
                   dir = excluded.dir,
                   position = excluded.position,
                   direct = excluded.direct",
                params![
                    row.id,
                    row.space_id,
                    row.kind,
                    row.session_id,
                    row.base_kind,
                    row.base_id,
                    row.dir,
                    row.position,
                    row.added_at,
                    i64::from(row.direct),
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn delete_space_member(&self, id: &str) -> StoreResult<bool> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let n = conn.execute("DELETE FROM space_members WHERE id = ?1", [id])?;
            Ok(n > 0)
        })
        .await
    }

    pub async fn list_all_space_members(&self) -> StoreResult<Vec<SpaceMemberRow>> {
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {MEMBER_COLS} FROM space_members ORDER BY spaceId ASC, position ASC, addedAt ASC, id ASC"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([], row_to_member)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
    }

    pub async fn delete_space_members_by_ids(&self, ids: &[String]) -> StoreResult<usize> {
        if ids.is_empty() {
            return Ok(0);
        }
        let ids = ids.to_vec();
        self.with_conn(move |conn| {
            let txn = conn.unchecked_transaction()?;
            let mut deleted = 0usize;
            for id in &ids {
                deleted += txn.execute("DELETE FROM space_members WHERE id = ?1", [id])?;
            }
            txn.commit()?;
            Ok(deleted)
        })
        .await
    }

    pub async fn bump_space_rev(&self, id: &str, updated_at: &str) -> StoreResult<Option<i64>> {
        let id = id.to_string();
        let updated_at = updated_at.to_string();
        self.with_conn(move |conn| {
            let n = conn.execute(
                "UPDATE spaces SET rev = rev + 1, updatedAt = ?2 WHERE id = ?1",
                params![id, updated_at],
            )?;
            if n == 0 {
                return Ok(None);
            }
            let rev: i64 =
                conn.query_row("SELECT rev FROM spaces WHERE id = ?1", [&id], |r| r.get(0))?;
            Ok(Some(rev))
        })
        .await
    }

    pub async fn update_space_member_positions(
        &self,
        space_id: &str,
        updates: Vec<(String, f64)>,
    ) -> StoreResult<()> {
        let space_id = space_id.to_string();
        self.with_conn(move |conn| {
            let txn = conn.unchecked_transaction()?;
            for (member_id, pos) in updates {
                txn.execute(
                    "UPDATE space_members SET position = ?1 WHERE id = ?2 AND spaceId = ?3",
                    params![pos, member_id, space_id],
                )?;
            }
            txn.commit()?;
            Ok(())
        })
        .await
    }

    /// Swap `old_session_id` -> `new_session_id` across all `space_members`,
    /// deduplicating if `new_session_id` is already a direct member of the same
    /// space. Returns `(space_id, new_rev)` for every affected space.
    pub async fn swap_space_member_session_id(
        &self,
        old_id: &str,
        new_id: &str,
        updated_at: &str,
    ) -> StoreResult<Vec<(String, i64)>> {
        let old_id = old_id.to_string();
        let new_id = new_id.to_string();
        let updated_at = updated_at.to_string();
        self.with_conn(move |conn| {
            let txn = conn.unchecked_transaction()?;
            let mut stmt = txn.prepare(
                "SELECT id, spaceId FROM space_members WHERE kind = 'session' AND sessionId = ?1",
            )?;
            let matches: Vec<(String, String)> = stmt
                .query_map([&old_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            drop(stmt);
            if matches.is_empty() {
                txn.commit()?;
                return Ok(Vec::new());
            }
            let mut affected_spaces = Vec::new();
            for (member_id, space_id) in matches {
                let already_new: bool = txn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM space_members WHERE spaceId = ?1 AND kind = 'session' AND sessionId = ?2)",
                        params![&space_id, &new_id],
                        |r| r.get(0),
                    )?;
                if already_new {
                    txn.execute("DELETE FROM space_members WHERE id = ?1", [&member_id])?;
                } else {
                    txn.execute(
                        "UPDATE space_members SET sessionId = ?1 WHERE id = ?2",
                        params![&new_id, &member_id],
                    )?;
                }
                let updated = txn.execute(
                    "UPDATE spaces SET rev = rev + 1, updatedAt = ?2 WHERE id = ?1",
                    params![&space_id, &updated_at],
                )?;
                if updated > 0 {
                    let rev: i64 = txn.query_row(
                        "SELECT rev FROM spaces WHERE id = ?1",
                        [&space_id],
                        |r| r.get(0),
                    )?;
                    affected_spaces.push((space_id, rev));
                }
            }
            txn.commit()?;
            Ok(affected_spaces)
        })
        .await
    }
}
