//! Dashboard grouping wire types — a server-owned, revisioned preference that
//! follows the user across devices (owner: `vst-daemon/src/dashboard_grouping`,
//! stored in `shared_prefs` under key `dashboardGrouping`).

use serde::{Deserialize, Serialize};

/// How the dashboard groups its cards.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DashboardGrouping {
    Agents,
    #[default]
    Worktrees,
}

impl DashboardGrouping {
    /// Wire/stored spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            DashboardGrouping::Agents => "agents",
            DashboardGrouping::Worktrees => "worktrees",
        }
    }

    /// Parse the wire spelling; `None` for anything else.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "agents" => Some(DashboardGrouping::Agents),
            "worktrees" => Some(DashboardGrouping::Worktrees),
            _ => None,
        }
    }
}

/// `GET`/`PUT /api/dashboard-grouping` response. An absent row reads as
/// `worktrees` / 0 / null / null; `updatedAt` and `clientId` are always
/// serialized (null is meaningful).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardGroupingDoc {
    pub grouping: DashboardGrouping,
    pub revision: u64,
    pub updated_at: Option<String>,
    pub client_id: Option<String>,
}

impl Default for DashboardGroupingDoc {
    fn default() -> Self {
        Self {
            grouping: DashboardGrouping::Worktrees,
            revision: 0,
            updated_at: None,
            client_id: None,
        }
    }
}

/// `PUT /api/dashboard-grouping` body. `grouping` is a `String` so an unknown
/// value is a coded 400 (`bad_grouping`) rather than a serde rejection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutDashboardGroupingBody {
    pub grouping: String,
    pub client_id: String,
}
