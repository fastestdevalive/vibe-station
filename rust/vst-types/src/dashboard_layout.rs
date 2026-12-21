//! Dashboard layout wire types — a server-owned, revisioned preference that
//! follows the user across devices (owner: `vst-daemon/src/dashboard_layout`,
//! stored in `shared_prefs` under key `dashboardLayout`).

use serde::{Deserialize, Serialize};

/// `GET`/`PUT /api/dashboard-layout` response. An absent row reads as
/// `[]` / `[]` / `false` / `0` / `null` / `null`; `updatedAt` and `clientId`
/// are always serialized (`null` is meaningful).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardLayoutDoc {
    #[serde(default)]
    pub expanded_worktrees: Vec<String>,
    /// Projects whose project-dashboard "Show direct agents" filter is
    /// unchecked. Stored as the unchecked ones, so every project (new ones
    /// included) starts checked. Never affects Home.
    #[serde(default)]
    pub hidden_direct_agent_projects: Vec<String>,
    /// Home's "Show direct agents" filter is unchecked (one flag for the whole
    /// Home list; default `false` = checked). Never affects a project dashboard.
    /// `default` so a doc from an older daemon still deserializes.
    #[serde(default)]
    pub hide_direct_agents_on_home: bool,
    pub revision: u64,
    pub updated_at: Option<String>,
    pub client_id: Option<String>,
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
    pub hide_direct_agent_projects: Option<Vec<String>>,
    #[serde(default)]
    pub show_direct_agent_projects: Option<Vec<String>>,
    #[serde(default)]
    pub hide_direct_agents_on_home: Option<bool>,
}

/// Persisted JSON value stored in `shared_prefs` under key `dashboardLayout`.
/// Missing fields fall back to their defaults so older/partial rows stay
/// readable.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLayout {
    #[serde(default)]
    pub expanded_worktrees: Vec<String>,
    #[serde(default)]
    pub hidden_direct_agent_projects: Vec<String>,
    #[serde(default)]
    pub hide_direct_agents_on_home: bool,
}
