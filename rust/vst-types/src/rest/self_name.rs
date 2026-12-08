//! Agent self-naming wire shapes:
//! - `POST /api/sessions/:id/self-name` — an agent naming its own session;
//! - `POST /api/worktrees/:id/self-name` — a worktree's main agent naming the
//!   worktree after the overall goal.
//!
//! The daemon owner lives in `vst-daemon/src/self_name/`.

use serde::{Deserialize, Serialize};

/// `POST /api/sessions/:id/self-name` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfNameBody {
    pub name: String,
}

/// Why a session self-name call changed nothing (`applied: false`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelfNameSkip {
    AlreadyNamed,
    UserNamed,
}

/// `POST /api/sessions/:id/self-name` success response. Renames the session
/// only. `name` always serializes (null when absent); only `reason` is omitted.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfNameResult {
    pub ok: bool,
    pub applied: bool,
    /// The session name after the call.
    pub name: Option<String>,
    /// Present iff `applied == false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<SelfNameSkip>,
}

/// `POST /api/worktrees/:id/self-name` request body. `sessionId` is the
/// caller (`$VST_SESSION`); only the worktree's main agent may name it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSelfNameBody {
    pub name: String,
    pub session_id: String,
}

/// Why a worktree self-name call changed nothing (`applied: false`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeSelfNameSkip {
    /// An agent already named the worktree.
    AlreadyNamed,
    /// The user named the worktree (create dialog or rename).
    UserNamed,
    /// The caller is not this worktree's main agent session.
    NotMain,
}

/// `POST /api/worktrees/:id/self-name` success response. `name` always
/// serializes (null when absent); only `reason` is omitted.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSelfNameResult {
    pub ok: bool,
    pub applied: bool,
    /// The worktree name after the call.
    pub name: Option<String>,
    /// Present iff `applied == false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<WorktreeSelfNameSkip>,
}
