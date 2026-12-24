//! Base layout REST wire shapes (`GET`/`PUT /bases/layout`).

use serde::{Deserialize, Serialize};

/// Base kind for a layout row in the `layouts` table, `GET/PUT /bases/layout`,
/// and `base:layout`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BaseKind {
    Space,
    Project,
    Worktree,
    Vibe,
}

impl BaseKind {
    pub fn as_str(self) -> &'static str {
        match self {
            BaseKind::Space => "space",
            BaseKind::Project => "project",
            BaseKind::Worktree => "worktree",
            BaseKind::Vibe => "vibe",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "space" => Some(BaseKind::Space),
            "project" => Some(BaseKind::Project),
            "worktree" => Some(BaseKind::Worktree),
            "vibe" => Some(BaseKind::Vibe),
            _ => None,
        }
    }
}

/// Query parameters for `GET /bases/layout` and `PUT /bases/layout`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseLayoutQuery {
    pub base_kind: BaseKind,
    pub base_id: String,
    #[serde(default)]
    pub dir: String,
}

/// Request body for `PUT /bases/layout`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutLayoutBody {
    #[serde(default)]
    pub rev: i64,
    pub client_id: String,
    pub json: serde_json::Value,
}

/// Response body for `GET/PUT /bases/layout`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutResponse {
    pub rev: i64,
    pub json: serde_json::Value,
}
