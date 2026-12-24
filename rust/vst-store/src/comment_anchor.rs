//! Re-anchor writes: the only statements that change a thread's `targetKey` and
//! `anchor` after creation.

use rusqlite::params;
use vst_types::Anchor;

use crate::comment_rows::{load_thread, ref_of, ThreadRef};
use crate::{StoreHandle, StoreResult};

/// The final values to store for one thread.
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadAnchorUpdate {
    pub id: String,
    pub key: String,
    pub anchor: Option<Anchor>,
}

impl StoreHandle {
    /// Write re-anchor results. Resolved threads are left alone; returns only the
    /// threads whose key or anchor actually changed.
    pub async fn apply_thread_anchors(
        &self,
        updates: Vec<ThreadAnchorUpdate>,
    ) -> StoreResult<Vec<ThreadRef>> {
        self.threads_db(move |conn| {
            let tx = conn.transaction()?;
            let mut changed = Vec::new();
            for u in updates {
                let Some(old) = load_thread(&tx, &u.id)? else {
                    continue;
                };
                if old.resolved_at.is_some() || (old.key == u.key && old.anchor == u.anchor) {
                    continue;
                }
                let anchor = u
                    .anchor
                    .as_ref()
                    .and_then(|a| serde_json::to_string(a).ok());
                tx.execute(
                    "UPDATE comment_threads SET targetKey = ?2, anchor = ?3 WHERE id = ?1",
                    params![u.id, u.key, anchor],
                )?;
                changed.push(ref_of(&old));
            }
            tx.commit()?;
            Ok(changed)
        })
        .await
    }
}
