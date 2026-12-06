//! Dashboard-grouping owner — the single writer of `shared_prefs` key
//! `dashboardGrouping`; broadcasts `ServerEvent::DashboardGroupingChanged` only
//! on a real change. Routes are thin (`routes.rs`).
//!
//! Logs carry the grouping and the client id's byte length only.

use vst_store::shared_prefs::{PrefPutOutcome, SharedPrefRow};
use vst_store::StoreHandle;
use vst_types::dashboard_grouping::{DashboardGrouping, DashboardGroupingDoc};
use vst_types::events::{Broadcaster, ServerEvent};

pub mod routes;

/// `shared_prefs` key owned here.
pub const PREF_KEY: &str = "dashboardGrouping";

const MAX_CLIENT_ID_BYTES: usize = 64;

/// Owner failure; `routes.rs` maps each variant to its status and code.
/// (Hand-written `Display`/`Error`, like `DraftTextError`'s plain enum shape.)
#[derive(Debug)]
pub enum DashboardGroupingError {
    BadGrouping,
    BadClientId,
    Store(String),
}

impl std::fmt::Display for DashboardGroupingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadGrouping => f.write_str("unknown grouping value"),
            Self::BadClientId => f.write_str("clientId must be 1..=64 bytes"),
            Self::Store(e) => write!(f, "store error: {e}"),
        }
    }
}

impl std::error::Error for DashboardGroupingError {}

/// Cheap clonable handle to the grouping owner.
#[derive(Clone)]
pub struct DashboardGroupingHandle {
    store: StoreHandle,
    broadcaster: Broadcaster,
}

impl DashboardGroupingHandle {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        Self { store, broadcaster }
    }

    /// The current doc (an absent row reads as worktrees / 0 / null / null).
    pub async fn get(&self) -> Result<DashboardGroupingDoc, DashboardGroupingError> {
        match self.store.get_shared_pref(PREF_KEY).await {
            Ok(Some(row)) => Ok(doc_of(row)),
            Ok(None) => Ok(DashboardGroupingDoc::default()),
            Err(e) => Err(DashboardGroupingError::Store(e.to_string())),
        }
    }

    /// Validate, upsert, broadcast on `Written` only.
    pub async fn put(
        &self,
        grouping: &str,
        client_id: &str,
    ) -> Result<DashboardGroupingDoc, DashboardGroupingError> {
        let parsed =
            DashboardGrouping::parse(grouping).ok_or(DashboardGroupingError::BadGrouping)?;
        if client_id.is_empty() || client_id.len() > MAX_CLIENT_ID_BYTES {
            return Err(DashboardGroupingError::BadClientId);
        }
        let now = now_iso();
        match self
            .store
            .put_shared_pref(PREF_KEY, parsed.as_str(), client_id, &now)
            .await
        {
            Ok(PrefPutOutcome::Unchanged(row)) => Ok(doc_of(row)),
            Ok(PrefPutOutcome::Written(row)) => {
                let doc = doc_of(row);
                tracing::debug!(
                    grouping = doc.grouping.as_str(),
                    client_id_len = client_id.len(),
                    revision = doc.revision,
                    "dashboard grouping written"
                );
                self.broadcaster
                    .send(ServerEvent::DashboardGroupingChanged {
                        grouping: doc.grouping,
                        revision: doc.revision,
                        updated_at: doc.updated_at.clone().unwrap_or(now),
                        client_id: doc.client_id.clone(),
                    });
                Ok(doc)
            }
            Err(e) => Err(DashboardGroupingError::Store(e.to_string())),
        }
    }
}

fn doc_of(row: SharedPrefRow) -> DashboardGroupingDoc {
    DashboardGroupingDoc {
        // A stored value this build does not know reads as the default.
        grouping: DashboardGrouping::parse(&row.value).unwrap_or_default(),
        revision: row.revision,
        updated_at: Some(row.updated_at),
        client_id: row.client_id,
    }
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
