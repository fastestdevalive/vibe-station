//! Dashboard layout wire types — a server-owned, revisioned preference that
//! follows the user across devices (owner: `vst-daemon/src/dashboard_layout`,
//! stored in `shared_prefs` under key `dashboardLayout`).

use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

/// `GET`/`PUT /api/dashboard-layout` response. An absent row reads as
/// `[]` / `true` / `0` / `null` / `null`; `updatedAt` and `clientId` are always
/// serialized (`null` is meaningful).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardLayoutDoc {
    pub expanded_worktrees: Vec<String>,
    pub direct_agents_open: bool,
    pub revision: u64,
    pub updated_at: Option<String>,
    pub client_id: Option<String>,
}

impl Default for DashboardLayoutDoc {
    fn default() -> Self {
        Self {
            expanded_worktrees: Vec::new(),
            direct_agents_open: true,
            revision: 0,
            updated_at: None,
            client_id: None,
        }
    }
}

/// `PUT /api/dashboard-layout` body (PATCH-style merge; fields independent,
/// all optional except `clientId`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutDashboardLayoutBody {
    pub client_id: String,
    #[serde(default)]
    pub expand_worktrees: Option<Vec<String>>,
    #[serde(default)]
    pub collapse_worktrees: Option<Vec<String>>,
    #[serde(default)]
    pub direct_agents_open: Option<bool>,
}

/// Persisted JSON value stored in `shared_prefs` under key `dashboardLayout`.
/// Missing fields fall back to their defaults so older/partial rows stay
/// readable.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLayout {
    #[serde(default)]
    pub expanded_worktrees: Vec<String>,
    #[serde(default = "default_true")]
    pub direct_agents_open: bool,
}

impl Default for StoredLayout {
    fn default() -> Self {
        Self {
            expanded_worktrees: Vec::new(),
            direct_agents_open: true,
        }
    }
}
