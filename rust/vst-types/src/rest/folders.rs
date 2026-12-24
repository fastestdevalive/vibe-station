//! Folder and base-order REST wire shapes.

use serde::{Deserialize, Serialize};

/// Base kind for a folder (`project` or `worktree`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderBaseKind {
    Project,
    Worktree,
}

impl FolderBaseKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FolderBaseKind::Project => "project",
            FolderBaseKind::Worktree => "worktree",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "project" => Some(FolderBaseKind::Project),
            "worktree" => Some(FolderBaseKind::Worktree),
            _ => None,
        }
    }
}

/// Wire representation of a folder in `GET /projects/:id/folders`,
/// `GET /worktrees/:id/folders`, `PATCH /folders/pin|hide`, and `folder:changed`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub base_kind: FolderBaseKind,
    pub base_id: String,
    pub dir: String,
    pub hidden_at: Option<String>,
    pub pinned_at: Option<String>,
    pub sort_order: Option<f64>,
    pub session_count: usize,
    pub submodule: bool,
    /// The directory is gone from disk. Computed on every read, never stored.
    pub missing: bool,
}

/// `PATCH /folders/pin` and `PATCH /folders/hide` request body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchFolderFlagBody {
    pub base_kind: FolderBaseKind,
    pub base_id: String,
    pub dir: String,
    pub value: bool,
}

/// `PUT /projects/:id/base-order` and `PUT /worktrees/:id/base-order` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseOrderBody {
    pub keys: Vec<String>,
}

/// `PUT /projects/:id/base-order` and `PUT /worktrees/:id/base-order` result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseOrderResult {
    pub ok: bool,
}
