//! Spawn records: written when an agent creates another agent, read by
//! `GET /sessions/:id/spawns`.

use vst_store::{StoreError, StoreHandle};
use vst_types::domain::{SessionRecord, WorktreeRecord};
use vst_types::rest::sessions::SpawnsResponse;

use crate::sessions::SessionRoutes;

/// Record a just-stored session as spawned by its parent (a no-op for anything
/// else). Call before `SessionCreated` is broadcast. A failure is logged with
/// ids only and never fails the create.
pub(crate) async fn record_spawn_for(
    store: &StoreHandle,
    session: &SessionRecord,
    worktree: Option<&WorktreeRecord>,
    created_new_worktree: bool,
) {
    if let Err(e) = store
        .record_spawn(session, worktree, created_new_worktree)
        .await
    {
        tracing::warn!(
            session_id = %session.id,
            spawned_by = session.parent_session_id.as_deref().unwrap_or_default(),
            error = %e,
            "spawn record not written"
        );
    }
}

impl SessionRoutes {
    /// `GET /sessions/:id/spawns` — an unknown id has no spawns.
    ///
    /// # Errors
    /// The query failed.
    pub async fn list_spawns(&self, id: &str) -> Result<SpawnsResponse, StoreError> {
        Ok(SpawnsResponse {
            spawns: self.store.list_spawns(id).await?,
        })
    }
}
