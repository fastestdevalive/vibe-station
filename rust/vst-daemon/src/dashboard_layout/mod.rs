//! Dashboard-layout owner — the single writer of `shared_prefs` key
//! `dashboardLayout`; serializes patch-merges under one lock, prunes against
//! live worktree ids on every write, and broadcasts
//! `ServerEvent::DashboardLayoutChanged` only on a real change.
//!
//! Logs carry revision, counts, and `client_id_len` only (never id lists).

use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;

use tokio::sync::Mutex;
use vst_store::shared_prefs::{PrefPutOutcome, SharedPrefRow};
use vst_store::StoreHandle;
use vst_types::dashboard_layout::{DashboardLayoutDoc, PutDashboardLayoutBody, StoredLayout};
use vst_types::events::{Broadcaster, ServerEvent};

pub mod routes;

/// `shared_prefs` key owned here.
pub const PREF_KEY: &str = "dashboardLayout";

const MAX_CLIENT_ID_BYTES: usize = 64;
const MAX_ID_BYTES: usize = 128;
const MAX_IDS: usize = 5000;

/// Owner failure; `routes.rs` maps each variant to its status and code, and
/// uses this `Display` as the response `message` (the one source of wording;
/// `Store` is answered with a generic message and logged instead).
#[derive(Debug)]
pub enum DashboardLayoutError {
    BadClientId,
    EmptyPatch,
    ConflictingIds,
    TooManyIds,
    BadId,
    Store(String),
}

impl std::fmt::Display for DashboardLayoutError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadClientId => {
                write!(f, "clientId must be 1..={MAX_CLIENT_ID_BYTES} bytes")
            }
            Self::EmptyPatch => f.write_str(
                "at least one of expandWorktrees, collapseWorktrees, or directAgentsOpen is required",
            ),
            Self::ConflictingIds => {
                f.write_str("an id cannot appear in both expandWorktrees and collapseWorktrees")
            }
            Self::TooManyIds => write!(
                f,
                "expandWorktrees, collapseWorktrees and the resulting expandedWorktrees each cannot exceed {MAX_IDS} ids"
            ),
            Self::BadId => write!(f, "each worktree id must be 1..={MAX_ID_BYTES} bytes"),
            Self::Store(e) => write!(f, "store error: {e}"),
        }
    }
}

impl std::error::Error for DashboardLayoutError {}

/// Cheap clonable handle to the layout owner.
#[derive(Clone)]
pub struct DashboardLayoutHandle {
    store: StoreHandle,
    broadcaster: Broadcaster,
    write_lock: Arc<Mutex<()>>,
}

impl DashboardLayoutHandle {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        Self {
            store,
            broadcaster,
            write_lock: Arc::new(Mutex::new(())),
        }
    }

    /// The current doc (an absent row reads as `[]` / `true` / 0 / null / null).
    pub async fn get(&self) -> Result<DashboardLayoutDoc, DashboardLayoutError> {
        match self.store.get_shared_pref(PREF_KEY).await {
            Ok(Some(row)) => Ok(doc_of(row)),
            Ok(None) => Ok(DashboardLayoutDoc::default()),
            Err(e) => Err(DashboardLayoutError::Store(e.to_string())),
        }
    }

    /// Validate, lock, read-merge-prune, upsert, and broadcast on `Written` only.
    pub async fn put(
        &self,
        body: PutDashboardLayoutBody,
    ) -> Result<DashboardLayoutDoc, DashboardLayoutError> {
        if body.client_id.is_empty() || body.client_id.len() > MAX_CLIENT_ID_BYTES {
            return Err(DashboardLayoutError::BadClientId);
        }
        if body.expand_worktrees.is_none()
            && body.collapse_worktrees.is_none()
            && body.direct_agents_open.is_none()
        {
            return Err(DashboardLayoutError::EmptyPatch);
        }

        let expand = body.expand_worktrees.as_deref().unwrap_or(&[]);
        let collapse = body.collapse_worktrees.as_deref().unwrap_or(&[]);
        if expand.len() > MAX_IDS || collapse.len() > MAX_IDS {
            return Err(DashboardLayoutError::TooManyIds);
        }
        for id in expand.iter().chain(collapse.iter()) {
            if id.is_empty() || id.len() > MAX_ID_BYTES {
                return Err(DashboardLayoutError::BadId);
            }
        }
        if !expand.is_empty() && !collapse.is_empty() {
            let expand_set: HashSet<&str> = expand.iter().map(String::as_str).collect();
            if collapse.iter().any(|id| expand_set.contains(id.as_str())) {
                return Err(DashboardLayoutError::ConflictingIds);
            }
        }

        let _guard = self.write_lock.lock().await;
        let existing = self
            .store
            .get_shared_pref(PREF_KEY)
            .await
            .map_err(|e| DashboardLayoutError::Store(e.to_string()))?;
        let live_ids = self.store.worktree_id_set().await;

        let current: StoredLayout = existing
            .as_ref()
            .and_then(|r| serde_json::from_str(&r.value).ok())
            .unwrap_or_default();

        let mut set: BTreeSet<String> = current.expanded_worktrees.iter().cloned().collect();
        for id in collapse {
            set.remove(id);
        }
        for id in expand {
            if live_ids.contains(id) {
                set.insert(id.clone());
            }
        }
        set.retain(|id| live_ids.contains(id));

        // Reachable: each patch is capped, but stored + newly expanded live
        // ids can still exceed the cap when more than MAX_IDS worktrees exist.
        if set.len() > MAX_IDS {
            return Err(DashboardLayoutError::TooManyIds);
        }

        let merged = StoredLayout {
            expanded_worktrees: set.into_iter().collect(),
            direct_agents_open: body
                .direct_agents_open
                .unwrap_or(current.direct_agents_open),
        };

        // No-op when absent and merged equals the default doc.
        let Some(_) = existing else {
            if merged == StoredLayout::default() {
                return Ok(DashboardLayoutDoc::default());
            }
            return self.write_and_broadcast(&merged, &body.client_id).await;
        };

        // If the stored row was valid and nothing changed, skip the DB write.
        if merged == current {
            if let Some(row) = existing {
                return Ok(doc_of(row));
            }
        }

        self.write_and_broadcast(&merged, &body.client_id).await
    }

    /// Prune any deleted worktree ids from the stored set. Writes with client
    /// id `""` (mapped back to `None` in `doc_of`) so no client mistakes a GC
    /// event for its own echo.
    async fn prune_deleted(&self) -> Result<(), DashboardLayoutError> {
        let _guard = self.write_lock.lock().await;
        let Some(row) = self
            .store
            .get_shared_pref(PREF_KEY)
            .await
            .map_err(|e| DashboardLayoutError::Store(e.to_string()))?
        else {
            return Ok(());
        };
        let current: StoredLayout = serde_json::from_str(&row.value).unwrap_or_default();
        if current.expanded_worktrees.is_empty() {
            return Ok(());
        }
        let live_ids = self.store.worktree_id_set().await;
        let pruned_set: BTreeSet<String> = current
            .expanded_worktrees
            .iter()
            .filter(|id| live_ids.contains(id.as_str()))
            .cloned()
            .collect();
        let pruned = StoredLayout {
            expanded_worktrees: pruned_set.into_iter().collect(),
            direct_agents_open: current.direct_agents_open,
        };
        if pruned == current {
            return Ok(());
        }
        self.write_and_broadcast(&pruned, "").await.map(|_| ())
    }

    async fn write_and_broadcast(
        &self,
        stored: &StoredLayout,
        client_id: &str,
    ) -> Result<DashboardLayoutDoc, DashboardLayoutError> {
        let value = serde_json::to_string(stored)
            .map_err(|e| DashboardLayoutError::Store(e.to_string()))?;
        let now = now_iso();
        match self
            .store
            .put_shared_pref(PREF_KEY, &value, client_id, &now)
            .await
        {
            Ok(PrefPutOutcome::Unchanged(row)) => Ok(doc_of(row)),
            Ok(PrefPutOutcome::Written(row)) => {
                let doc = doc_of(row);
                tracing::debug!(
                    expanded_count = doc.expanded_worktrees.len(),
                    direct_agents_open = doc.direct_agents_open,
                    client_id_len = client_id.len(),
                    revision = doc.revision,
                    "dashboard layout written"
                );
                self.broadcaster.send(ServerEvent::DashboardLayoutChanged {
                    expanded_worktrees: doc.expanded_worktrees.clone(),
                    direct_agents_open: doc.direct_agents_open,
                    revision: doc.revision,
                    updated_at: doc.updated_at.clone().unwrap_or(now),
                    client_id: doc.client_id.clone(),
                });
                Ok(doc)
            }
            Err(e) => Err(DashboardLayoutError::Store(e.to_string())),
        }
    }

    /// Prune deleted worktrees from `dashboardLayout` whenever `WorktreeDeleted`
    /// fires. On `RecvError::Lagged`, runs one full prune pass so missed events
    /// self-heal immediately.
    pub fn spawn_worktree_deleted_subscriber(&self) -> tokio::task::JoinHandle<()> {
        let handle = self.clone();
        let mut rx = self.broadcaster.subscribe();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ServerEvent::WorktreeDeleted { .. }) => {
                        if let Err(e) = handle.prune_deleted().await {
                            tracing::warn!(
                                "[vst] dashboard layout prune on worktree delete failed: {e}"
                            );
                        }
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if let Err(e) = handle.prune_deleted().await {
                            tracing::warn!(
                                "[vst] dashboard layout prune after lagged event failed: {e}"
                            );
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        })
    }
}

fn doc_of(row: SharedPrefRow) -> DashboardLayoutDoc {
    let parsed: StoredLayout = serde_json::from_str(&row.value).unwrap_or_default();
    let expanded_set: BTreeSet<String> = parsed.expanded_worktrees.into_iter().collect();
    DashboardLayoutDoc {
        expanded_worktrees: expanded_set.into_iter().collect(),
        direct_agents_open: parsed.direct_agents_open,
        revision: row.revision,
        updated_at: Some(row.updated_at),
        client_id: row.client_id.filter(|s| !s.is_empty()),
    }
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
