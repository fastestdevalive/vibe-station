//! SQL of the two checkpoint tables.
//!
//! `turn_checkpoints` has one row per Rich Chat turn: where it was snapshotted
//! and which files changed. `session_reverts` has one row per Revert: it is both
//! the record Undo reads and the record used to recover after a crash.

use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use vst_types::rest::revert::{DraftContent, ReturnedMessage};
use vst_types::{ChatIds, CheckpointOff, FileEntry, TurnChange};

use crate::transcript::NativeWatermark;
use crate::transcript_revert::ChatOrigin;
use crate::{StoreError, StoreHandle, StoreResult};

/// A row of `turn_checkpoints`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnRow {
    pub session_id: String,
    pub turn_id: String,
    pub repo_key: String,
    pub root: String,
    pub started_at: String,
    /// `None` while the turn runs.
    pub ended_at: Option<String>,
    pub off: Option<CheckpointOff>,
    pub changes: Vec<TurnChange>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RevertState {
    Applying,
    Active,
    Undoing,
    Undone,
    Expired,
}

impl RevertState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Applying => "applying",
            Self::Active => "active",
            Self::Undoing => "undoing",
            Self::Undone => "undone",
            Self::Expired => "expired",
        }
    }

    /// A Revert or Undo that has not finished.
    pub fn in_flight(self) -> bool {
        matches!(self, Self::Applying | Self::Undoing)
    }

    fn parse(s: &str) -> Self {
        match s {
            "applying" => Self::Applying,
            "active" => Self::Active,
            "undoing" => Self::Undoing,
            "undone" => Self::Undone,
            // The CHECK constraint allows nothing else.
            _ => Self::Expired,
        }
    }
}

/// One file written by Revert or Undo: `from` was on disk, `to` replaced it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWrite {
    pub path: String,
    pub from: Option<FileEntry>,
    pub to: Option<FileEntry>,
}

/// Everything about one Revert, stored as the `payload` of `session_reverts`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertRecord {
    pub id: String,
    pub session_id: String,
    /// The `state` column wins over the copy in the payload.
    #[serde(skip, default = "default_state")]
    pub state: RevertState,
    /// The chat was reverted to before this turn.
    pub turn_id: String,
    pub old_chat: ChatIds,
    pub new_chat: ChatIds,
    pub old_origin: Option<ChatOrigin>,
    pub old_watermark: Option<NativeWatermark>,
    /// What Revert wrote.
    pub files: Vec<FileWrite>,
    /// What Undo is writing; empty before Undo.
    pub undo_files: Vec<FileWrite>,
    pub replaced_draft: Option<DraftContent>,
    /// The message that was reverted to, for Undo to compare the composer with.
    #[serde(default)]
    pub message: ReturnedMessage,
    /// Where the reverted files are: `repoKey` and root of the reverted turn.
    pub repo_key: String,
    pub root: String,
}

fn default_state() -> RevertState {
    RevertState::Expired
}

const TURN_COLUMNS: &str = "sessionId, turnId, repoKey, root, startedAt, endedAt, off, changes";
const REVERT_COLUMNS: &str = "state, payload";

fn json_error(e: serde_json::Error) -> StoreError {
    StoreError::Mutation(format!("checkpoint row: {e}"))
}

fn row_to_turn(r: &Row) -> rusqlite::Result<TurnRow> {
    let off: Option<String> = r.get(6)?;
    let changes: String = r.get(7)?;
    Ok(TurnRow {
        session_id: r.get(0)?,
        turn_id: r.get(1)?,
        repo_key: r.get(2)?,
        root: r.get(3)?,
        started_at: r.get(4)?,
        ended_at: r.get(5)?,
        off: off.as_deref().map(CheckpointOff::parse),
        // An unreadable list reads as "nothing changed", which offers no file.
        changes: serde_json::from_str(&changes).unwrap_or_default(),
    })
}

fn row_to_revert(r: &Row) -> rusqlite::Result<(String, String)> {
    Ok((r.get(0)?, r.get(1)?))
}

fn parse_revert((state, payload): (String, String)) -> StoreResult<RevertRecord> {
    let mut record: RevertRecord = serde_json::from_str(&payload).map_err(json_error)?;
    record.state = RevertState::parse(&state);
    Ok(record)
}

impl StoreHandle {
    /// A turn started. Replaces an older row of the same turn.
    pub async fn insert_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        repo_key: &str,
        root: &str,
        started_at: &str,
    ) -> StoreResult<()> {
        let args = [session_id, turn_id, repo_key, root, started_at].map(str::to_string);
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT OR REPLACE INTO turn_checkpoints
                   (sessionId, turnId, repoKey, root, startedAt)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params_from_iter(args),
            )?;
            Ok(())
        })
        .await
    }

    /// Mark an unfinished turn as having no checkpoint.
    pub async fn set_off(
        &self,
        session_id: &str,
        turn_id: &str,
        off: CheckpointOff,
    ) -> StoreResult<()> {
        let (session_id, turn_id) = (session_id.to_string(), turn_id.to_string());
        self.with_conn(move |conn| {
            conn.execute(
                "UPDATE turn_checkpoints SET off = ?3
                 WHERE sessionId = ?1 AND turnId = ?2 AND endedAt IS NULL AND off IS NULL",
                params![session_id, turn_id, off.as_str()],
            )?;
            Ok(())
        })
        .await
    }

    /// Both snapshots exist: keep what changed.
    pub async fn finish_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        ended_at: &str,
        changes: &[TurnChange],
    ) -> StoreResult<()> {
        let changes = serde_json::to_string(changes).map_err(json_error)?;
        let args = [session_id, turn_id, ended_at].map(str::to_string);
        self.with_conn(move |conn| {
            let [session_id, turn_id, ended_at] = args;
            conn.execute(
                "UPDATE turn_checkpoints SET endedAt = ?3, changes = ?4
                 WHERE sessionId = ?1 AND turnId = ?2",
                params![session_id, turn_id, ended_at, changes],
            )?;
            Ok(())
        })
        .await
    }

    /// Newest first.
    pub async fn turns_of_session(&self, session_id: &str) -> StoreResult<Vec<TurnRow>> {
        let session_id = session_id.to_string();
        self.with_conn(move |conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {TURN_COLUMNS} FROM turn_checkpoints
                 WHERE sessionId = ?1 ORDER BY rowid DESC"
            ))?;
            let rows = stmt
                .query_map(params![session_id], row_to_turn)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
    }

    /// Remove the session's turn rows and revert records.
    pub async fn delete_checkpoints_of_session(&self, session_id: &str) -> StoreResult<()> {
        let session_id = session_id.to_string();
        self.with_conn(move |conn| {
            let tx = conn.unchecked_transaction()?;
            for table in ["turn_checkpoints", "session_reverts"] {
                tx.execute(
                    &format!("DELETE FROM {table} WHERE sessionId = ?1"),
                    params![session_id],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
    }

    /// At boot: a turn still open belongs to a daemon that is gone.
    pub async fn mark_open_as_interrupted(&self) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "UPDATE turn_checkpoints SET off = ?1 WHERE endedAt IS NULL AND off IS NULL",
                params![CheckpointOff::Interrupted.as_str()],
            )?;
            Ok(())
        })
        .await
    }

    /// Insert or update a record; `created_at` is kept from the first save.
    pub async fn save_revert(&self, record: &RevertRecord, created_at: &str) -> StoreResult<()> {
        let payload = serde_json::to_string(record).map_err(json_error)?;
        let (id, session_id) = (record.id.clone(), record.session_id.clone());
        let state = record.state.as_str();
        let created_at = created_at.to_string();
        self.with_conn(move |conn| {
            conn.execute(
                "INSERT INTO session_reverts (id, sessionId, state, createdAt, payload)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET state = excluded.state, payload = excluded.payload",
                params![id, session_id, state, created_at, payload],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn set_revert_state(&self, id: &str, state: RevertState) -> StoreResult<()> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            conn.execute(
                "UPDATE session_reverts SET state = ?2 WHERE id = ?1",
                params![id, state.as_str()],
            )?;
            Ok(())
        })
        .await
    }

    /// Forget a Revert that did not happen.
    pub async fn delete_revert(&self, id: &str) -> StoreResult<()> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            conn.execute("DELETE FROM session_reverts WHERE id = ?1", params![id])?;
            Ok(())
        })
        .await
    }

    /// The session's newest record, whatever its state. Older records may still
    /// read `active`; only this one counts. Ordered by insertion, not by clock.
    pub async fn latest_revert(&self, session_id: &str) -> StoreResult<Option<RevertRecord>> {
        let session_id = session_id.to_string();
        self.with_conn(move |conn| {
            conn.query_row(
                &format!(
                    "SELECT {REVERT_COLUMNS} FROM session_reverts WHERE sessionId = ?1
                     ORDER BY rowid DESC LIMIT 1"
                ),
                params![session_id],
                row_to_revert,
            )
            .optional()?
            .map(parse_revert)
            .transpose()
        })
        .await
    }

    /// Records a crash may have left half done (`applying` or `undoing`).
    pub async fn reverts_in_flight(&self) -> StoreResult<Vec<RevertRecord>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {REVERT_COLUMNS} FROM session_reverts
                 WHERE state IN ('applying', 'undoing') ORDER BY rowid"
            ))?;
            let rows = stmt
                .query_map([], row_to_revert)?
                .collect::<Result<Vec<_>, _>>()?;
            rows.into_iter().map(parse_revert).collect()
        })
        .await
    }
}
