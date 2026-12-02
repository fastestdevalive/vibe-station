//! Read/write access to the `shared_prefs` table — server-owned, revisioned
//! preferences shared across devices (first key: `dashboardGrouping`).
//!
//! Same shape as `draft_texts`: last-writer-wins with a monotonic `revision`;
//! writing the stored value again is a no-op (`Unchanged`, no event).
//!

use rusqlite::{params, OptionalExtension};

use crate::{StoreError, StoreHandle, StoreResult};

/// A row from the `shared_prefs` table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SharedPrefRow {
    pub key: String,
    pub value: String,
    pub revision: u64,
    pub updated_at: String,
    pub client_id: Option<String>,
}

/// Result of [`StoreHandle::put_shared_pref`]: writing the stored value again
/// leaves the row untouched and produces no broadcast.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PrefPutOutcome {
    Unchanged(SharedPrefRow),
    Written(SharedPrefRow),
}

const SELECT_COLUMNS: &str = "key, value, revision, updatedAt, clientId";

fn row_to_pref(r: &rusqlite::Row) -> rusqlite::Result<SharedPrefRow> {
    Ok(SharedPrefRow {
        key: r.get(0)?,
        value: r.get(1)?,
        revision: r.get::<_, i64>(2)? as u64,
        updated_at: r.get(3)?,
        client_id: r.get(4)?,
    })
}

impl StoreHandle {
    /// One key's row, or `None` when it was never written.
    pub async fn get_shared_pref(&self, key: &str) -> StoreResult<Option<SharedPrefRow>> {
        let inner = self.0.clone();
        let key = key.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<Option<SharedPrefRow>> {
            let conn = inner.conn.lock().unwrap();
            let row = conn
                .query_row(
                    &format!("SELECT {SELECT_COLUMNS} FROM shared_prefs WHERE key = ?1"),
                    params![key],
                    row_to_pref,
                )
                .optional()?;
            Ok(row)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Last-writer-wins upsert (one transaction): an equal value is `Unchanged`
    /// (row untouched), otherwise `revision = prev + 1` (1 for a new key) and
    /// `updatedAt = now`.
    pub async fn put_shared_pref(
        &self,
        key: &str,
        value: &str,
        client_id: &str,
        now: &str,
    ) -> StoreResult<PrefPutOutcome> {
        let inner = self.0.clone();
        let key = key.to_string();
        let value = value.to_string();
        let client_id = client_id.to_string();
        let now = now.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<PrefPutOutcome> {
            let mut conn = inner.conn.lock().unwrap();
            let tx = conn.transaction()?;
            let existing: Option<SharedPrefRow> = tx
                .query_row(
                    &format!("SELECT {SELECT_COLUMNS} FROM shared_prefs WHERE key = ?1"),
                    params![key],
                    row_to_pref,
                )
                .optional()?;
            let revision = match existing {
                Some(row) if row.value == value => {
                    tx.commit()?;
                    return Ok(PrefPutOutcome::Unchanged(row));
                }
                Some(row) => row.revision + 1,
                None => 1,
            };
            let row = SharedPrefRow {
                key,
                value,
                revision,
                updated_at: now,
                client_id: Some(client_id),
            };
            tx.execute(
                "INSERT INTO shared_prefs (key, value, revision, updatedAt, clientId) \
                 VALUES (?1, ?2, ?3, ?4, ?5) \
                 ON CONFLICT(key) DO UPDATE SET \
                   value = excluded.value, \
                   revision = excluded.revision, \
                   updatedAt = excluded.updatedAt, \
                   clientId = excluded.clientId",
                params![
                    row.key,
                    row.value,
                    row.revision as i64,
                    row.updated_at,
                    row.client_id
                ],
            )?;
            tx.commit()?;
            Ok(PrefPutOutcome::Written(row))
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }
}
