//! Plain CRUD for the `vibes` table.

use rusqlite::{params, OptionalExtension, Row};

use crate::{StoreHandle, StoreResult};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VibeRow {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub folder: String,
    pub default_cli: String,
    pub default_mode_id: Option<String>,
    pub default_model: Option<String>,
    pub pinned_at: Option<String>,
    pub created_at: String,
    pub last_activity_at: Option<String>,
}

fn row_to_vibe(r: &Row<'_>) -> rusqlite::Result<VibeRow> {
    Ok(VibeRow {
        id: r.get(0)?,
        name: r.get(1)?,
        icon: r.get(2)?,
        folder: r.get(3)?,
        default_cli: r.get(4)?,
        default_mode_id: r.get(5)?,
        default_model: r.get(6)?,
        pinned_at: r.get(7)?,
        created_at: r.get(8)?,
        last_activity_at: r.get(9)?,
    })
}

const COLS: &str =
    "id, name, icon, folder, defaultCli, defaultModeId, defaultModel, pinnedAt, createdAt, lastActivityAt";

pub(crate) fn select_all_vibes(conn: &rusqlite::Connection) -> rusqlite::Result<Vec<VibeRow>> {
    let sql = format!("SELECT {COLS} FROM vibes ORDER BY createdAt ASC, id ASC");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map([], row_to_vibe)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn select_vibe(
    conn: &rusqlite::Connection,
    id: &str,
) -> rusqlite::Result<Option<VibeRow>> {
    let sql = format!("SELECT {COLS} FROM vibes WHERE id = ?1");
    conn.query_row(&sql, [id], row_to_vibe).optional()
}

pub(crate) fn upsert_vibe_conn(conn: &rusqlite::Connection, row: &VibeRow) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO vibes (id, name, icon, folder, defaultCli, defaultModeId, defaultModel, pinnedAt, createdAt, lastActivityAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           icon = excluded.icon,
           folder = excluded.folder,
           defaultCli = excluded.defaultCli,
           defaultModeId = excluded.defaultModeId,
           defaultModel = excluded.defaultModel,
           pinnedAt = excluded.pinnedAt,
           lastActivityAt = excluded.lastActivityAt",
        params![
            row.id,
            row.name,
            row.icon,
            row.folder,
            row.default_cli,
            row.default_mode_id,
            row.default_model,
            row.pinned_at,
            row.created_at,
            row.last_activity_at,
        ],
    )?;
    Ok(())
}

impl StoreHandle {
    pub async fn list_vibes(&self) -> StoreResult<Vec<VibeRow>> {
        self.with_conn(|conn| Ok(select_all_vibes(conn)?)).await
    }

    pub async fn get_vibe_row(&self, id: &str) -> StoreResult<Option<VibeRow>> {
        let id = id.to_string();
        self.with_conn(move |conn| Ok(select_vibe(conn, &id)?))
            .await
    }

    pub async fn upsert_vibe_row(&self, row: VibeRow) -> StoreResult<()> {
        self.with_conn(move |conn| {
            upsert_vibe_conn(conn, &row)?;
            Ok(())
        })
        .await
    }

    pub async fn delete_vibe_row(&self, id: &str) -> StoreResult<bool> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let n = conn.execute("DELETE FROM vibes WHERE id = ?1", [id])?;
            Ok(n > 0)
        })
        .await
    }
}
