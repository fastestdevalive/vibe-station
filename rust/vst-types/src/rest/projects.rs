//! `routes/projects.ts` — projects CRUD, branches, tree, files.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use super::shared::{Project, Session, Worktree};

/// `POST /projects` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectBody {
    pub path: String,
    pub name: Option<String>,
    /// regex `/^[a-z0-9]{1,6}$/`
    pub prefix: Option<String>,
    pub setup: Option<bool>,
}

/// `POST /projects/create` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNewProjectBody {
    pub name: String,
    pub dir: Option<String>,
    pub start_agent: Option<StartAgent>,
}

/// `CreateNewProjectBody.startAgent`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartAgent {
    pub mode_id: String,
    pub prompt: Option<String>,
    pub use_worktree: Option<bool>,
    pub branch: Option<String>,
    #[serde(default)]
    pub permission_choice: Option<crate::PermissionChoice>,
}

/// `POST /projects/create` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNewProjectResult {
    pub project: Project,
    /// Present only when `startAgent.useWorktree` is true.
    pub worktree: Option<Worktree>,
    /// Present only when `startAgent` given.
    pub session: Option<Session>,
    pub warning: Option<String>,
}

/// `GET /projects/:projectId/branches` response.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchesResult {
    pub branches: Vec<String>,
    /// JSON null for non-git projects.
    pub default_branch: Option<String>,
}

/// `POST /projects/:id/git-init` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInitResult {
    pub ok: bool,
    pub is_git: bool,
    /// JSON null if the default branch can't be detected.
    pub default_branch: Option<String>,
}

/// `GET/POST/DELETE /projects/:id/open-files` response — the full updated
/// list of open file paths, relative to the project root.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFilesResult {
    pub paths: Vec<String>,
}

/// `POST/DELETE /projects/:id/open-files` request body.
///
/// `replaces` is POST-only (swap that path for `path` in place); `all` is
/// DELETE-only (clear the whole set, `path` may be empty).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFilesBody {
    #[serde(default)]
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all: bool,
}

/// `PATCH /projects/:id` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchProjectBody {
    pub hidden: bool,
}

/// `PATCH /projects/:id` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchProjectResult {
    pub ok: bool,
    pub project: Project,
}

/// A tree entry (`/tree`), shared with worktrees.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub name: String,
    pub r#type: TreeEntryType,
    pub path: String,
    /// Gitignored but listed anyway (ignored directory, entry inside one, or an
    /// `alwaysShow` match). Absent = not ignored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignored: Option<bool>,
}

/// `TreeEntry.type`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TreeEntryType {
    Dir,
    File,
}

/// A flat file-list entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileListEntry {
    pub path: String,
}

/// `POST /projects` and `POST /projects/create` error bodies (carry extra
/// conflict data).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectError {
    pub error: String,
    pub conflict_with: Option<String>,
    pub details: Option<serde_json::Value>,
}
