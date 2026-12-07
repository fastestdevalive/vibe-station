//! `POST /api/sessions/:id/self-name` — an agent naming its own session.
//!
//! Body + result wire shapes. The daemon owner lives in
//! `vst-daemon/src/self_name/`.

use serde::{Deserialize, Serialize};

/// `POST /api/sessions/:id/self-name` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfNameBody {
    pub name: String,
}

/// Why a self-name call changed nothing (`applied: false`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelfNameSkip {
    AlreadyNamed,
    UserNamed,
}

/// `POST /api/sessions/:id/self-name` success response. `name` and
/// `worktreeName` always serialize (null when absent); only `reason` is omitted.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfNameResult {
    pub ok: bool,
    pub applied: bool,
    /// The session name after the call.
    pub name: Option<String>,
    /// Set only when the worktree was renamed by THIS call.
    pub worktree_name: Option<String>,
    /// Present iff `applied == false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<SelfNameSkip>,
}
