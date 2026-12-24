//! `POST /open` — `routes/open.ts`.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

/// How `POST /open` should handle a path inside an existing project or worktree.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OpenAs {
    Auto,
    Folder,
    Project,
}

/// `POST /open` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBody {
    pub path: String,
    #[serde(default)]
    pub force_create: bool,
    #[serde(rename = "as")]
    pub open_as: Option<OpenAs>,
}

/// `POST /open` success response.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub project_id: String,
    pub is_git: bool,
    pub worktree_id: Option<String>,
    pub dir: Option<String>,
}

/// `409 open_choice_needed` payload when `as = "auto"` matches a containing project or worktree.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenChoiceNeeded {
    pub error: String,
    pub project_id: String,
    pub project_name: String,
    pub worktree_id: Option<String>,
    pub dir: String,
    pub submodule: bool,
}

/// `POST /open` error responses.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenError {
    pub error: String,
    /// `"Path must be absolute"`, `"Could not derive a safe project id"`, etc.
    pub detail: Option<String>,
}
