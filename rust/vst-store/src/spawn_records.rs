//! `spawn_records` — one row per agent that another agent spawned.
//!
//! Written once at create time and kept after the session is deleted, so a
//! chat can still show who it started.
//!
//! Who spawned it, when and where is fixed at creation (sessionId, spawnedBy, spawnedAt, createdNewWorktree,
//! projectId, vibeId, worktreeId). The other fields follow the live session until endedAt is set.
//!
//! They are refreshed inside the store transactions that rewrite or remove
//! sessions. No message or prompt bodies. NO foreign keys: a project save
//! deletes and re-inserts its sessions.

use rusqlite::{params, Connection};
use vst_types::rest::sessions::SpawnRecord;
use vst_types::{HomeId, SessionRecord, SessionType, WorktreeRecord};

use crate::row_mappers::session_to_row;
use crate::{StoreHandle, StoreResult};

/// ISO8601 with milliseconds, the same shape the daemon writes elsewhere.
const SQL_NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const COLUMNS: &str = "sessionId, spawnedBy, spawnedAt, name, nameSource, modeIcon, cli, \
     channel, isMain, projectId, vibeId, worktreeId, dir, worktreeName, branch, supersededBy, \
     createdNewWorktree, endedAt";

impl StoreHandle {
    /// Record that `session` was spawned by its parent. A no-op unless it is an
    /// agent with a parent; an existing record is never overwritten.
    ///
    /// # Errors
    /// The insert failed.
    pub async fn record_spawn(
        &self,
        session: &SessionRecord,
        worktree: Option<&WorktreeRecord>,
        created_new_worktree: bool,
    ) -> StoreResult<()> {
        let Some(spawned_by) = session.parent_session_id.clone() else {
            return Ok(());
        };
        if session.r#type != SessionType::Agent {
            return Ok(());
        }
        let row = session_to_row(session, &session.home, session.worktree_id.as_deref());
        let worktree_name = worktree.and_then(|w| w.name.clone());
        let branch = worktree.map(|w| w.branch.clone());
        self.with_conn(move |conn| {
            conn.execute(
                &format!(
                    "INSERT OR IGNORE INTO spawn_records ({COLUMNS}) VALUES \
                     (?1, ?2, {SQL_NOW}, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, NULL)"
                ),
                params![
                    row.id,
                    spawned_by,
                    row.name,
                    row.name_source,
                    row.mode_icon,
                    row.cli,
                    row.channel,
                    row.is_main,
                    row.project_id,
                    row.vibe_id,
                    row.worktree_id,
                    row.dir,
                    worktree_name,
                    branch,
                    row.superseded_by,
                    created_new_worktree,
                ],
            )?;
            Ok(())
        })
        .await
    }

    /// Records spawned by `session_id` or by any session it replaced (the
    /// `supersededBy` chain, followed through deleted rows too), oldest first.
    ///
    /// # Errors
    /// The query failed.
    pub async fn list_spawns(&self, session_id: &str) -> StoreResult<Vec<SpawnRecord>> {
        let session_id = session_id.to_string();
        self.with_conn(move |conn| {
            // UNION (not UNION ALL) also ends a `supersededBy` cycle.
            let mut stmt = conn.prepare(&format!(
                "WITH RECURSIVE chain(id) AS (
                   VALUES (?1)
                   UNION
                   SELECT link.id FROM (
                     SELECT id, supersededBy FROM sessions WHERE supersededBy IS NOT NULL
                     UNION ALL
                     SELECT sessionId, supersededBy FROM spawn_records WHERE supersededBy IS NOT NULL
                   ) AS link JOIN chain ON link.supersededBy = chain.id
                 )
                 SELECT {COLUMNS} FROM spawn_records
                 WHERE spawnedBy IN (SELECT id FROM chain)
                 ORDER BY spawnedAt, rowid"
            ))?;
            let rows = stmt
                .query_map([&session_id], record_from_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
    }
}

fn record_from_row(r: &rusqlite::Row) -> rusqlite::Result<SpawnRecord> {
    Ok(SpawnRecord {
        session_id: r.get(0)?,
        spawned_by: r.get(1)?,
        spawned_at: r.get(2)?,
        name: r.get(3)?,
        name_source: r.get(4)?,
        mode_icon: r.get(5)?,
        cli: r.get(6)?,
        channel: r.get(7)?,
        is_main: r.get(8)?,
        project_id: r.get(9)?,
        vibe_id: r.get(10)?,
        worktree_id: r.get(11)?,
        dir: r.get(12)?,
        worktree_name: r.get(13)?,
        branch: r.get(14)?,
        superseded_by: r.get(15)?,
        created_new_worktree: r.get(16)?,
        ended_at: r.get(17)?,
    })
}

/// Refresh the snapshot columns of `home`'s live records from the current
/// session and worktree rows. Call before rows are removed.
pub(crate) fn snapshot_spawn_records(conn: &Connection, home: &HomeId) -> rusqlite::Result<()> {
    let (column, id) = match home {
        HomeId::Project(id) => ("projectId", id),
        HomeId::Vibe(id) => ("vibeId", id),
    };
    conn.execute(
        &format!(
            "UPDATE spawn_records SET
               (name, nameSource, modeIcon, cli, channel, isMain, dir, supersededBy) =
               (SELECT name, nameSource, modeIcon, cli, channel, isMain, dir, supersededBy
                  FROM sessions WHERE sessions.id = spawn_records.sessionId)
             WHERE endedAt IS NULL
               AND sessionId IN (SELECT id FROM sessions WHERE {column} = ?1)"
        ),
        [id],
    )?;
    if let HomeId::Project(id) = home {
        conn.execute(
            "UPDATE spawn_records SET (worktreeName, branch) =
               (SELECT name, branch FROM worktrees WHERE worktrees.id = spawn_records.worktreeId)
             WHERE endedAt IS NULL
               AND worktreeId IN (SELECT id FROM worktrees WHERE projectId = ?1)",
            [id],
        )?;
    }
    Ok(())
}

/// Stamp `endedAt` on every record whose session row is gone. Call after rows
/// are removed, inside the same transaction.
pub(crate) fn mark_ended_spawn_records(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        &format!(
            "UPDATE spawn_records SET endedAt = {SQL_NOW}
             WHERE endedAt IS NULL AND sessionId NOT IN (SELECT id FROM sessions)"
        ),
        [],
    )?;
    Ok(())
}
