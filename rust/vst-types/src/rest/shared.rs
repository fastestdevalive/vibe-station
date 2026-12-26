//! Shared REST wire shapes — the canonical serialized objects reused across
//! routes (`Session`, `GlobalDraft`, `Worktree`, `Project`, `Mode`,
//! `TokenSession`) plus the common error envelope.
//!
//! Per the TS handlers, fields that are `null` when absent are serialized as
//! JSON `null` (NOT omitted); fields that are merely optional are omitted.
//! Fields carrying an explicit `*: null` below are the never-omitted ones.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::domain::{
    Channel, DraftConfig, LifecycleState, PrStatus, SessionNameSource, SessionType,
};

/// The canonical serialized session object (`serializeSession`). Fields that
/// are `null` when the underlying value is absent are serialized as JSON
/// `null`, never omitted.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub worktree_id: Option<String>,
    pub project_id: Option<String>,
    #[serde(default)]
    pub vibe_id: Option<String>,
    pub is_main: bool,
    pub r#type: SessionType,
    pub mode_id: Option<String>,
    pub mode_icon: Option<String>,
    pub name: Option<String>,
    pub name_source: Option<SessionNameSource>,
    pub tmux_name: String,
    pub use_tmux: bool,
    pub channel: Channel,
    pub state: LifecycleState,
    /// Why the session is `exited` (e.g. "killed by signal 15 (TERM)"); only
    /// present when `state == exited` and a reason was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_reason: Option<String>,
    pub lifecycle_state: LifecycleState,
    pub created_at: String,
    pub pinned_at: Option<String>,
    pub archived_at: Option<String>,
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
    pub handoff_summary: Option<String>,
    /// What the reset/switch that archived this session carried over.
    pub carry_over: Option<crate::domain::CarryOver>,
    pub parent_session_id: Option<String>,
    pub superseded_by: Option<String>,
    pub pr: Option<PrStatus>,
    pub draft_prompt: Option<String>,
    pub draft_config: Option<DraftConfig>,
    /// ISO8601 time of the session's last visible activity (`null` = never
    /// seen since upgrade; clients fall back to `createdAt`).
    #[serde(default)]
    pub last_activity_at: Option<String>,
    /// First line of the agent's latest message (`null` or `""` = none). The
    /// agent's own reply text: authenticated clients only, never logged.
    #[serde(default)]
    pub last_line: Option<String>,
    /// Tool call the Rich Chat agent most recently made (`{name, detail?}`).
    #[serde(default)]
    pub last_tool: Option<crate::activity::ToolActivity>,
    /// The account this session runs under (absent = the CLI's System login).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Number of pending approval requests for this session.
    #[serde(default)]
    pub pending_approvals: usize,
    /// Set to `true` in `POST /sessions` when clamped by the calling agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_clamped: Option<bool>,
    /// Scope-relative working directory (`""` = scope root; Vibe chats always `""`).
    #[serde(default)]
    pub dir: String,
    /// Harness identifier (`null` for terminals, blank drafts, or legacy rows).
    #[serde(default)]
    pub cli: Option<crate::domain::CliId>,
    /// Model override chosen for this session (absent when using the mode/harness default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_override: Option<String>,
    /// ISO8601 — last time an agent turn ended.
    #[serde(default)]
    pub last_turn_ended_at: Option<String>,
    /// ISO8601 — last time the user viewed this session.
    #[serde(default)]
    pub last_viewed_at: Option<String>,
}

/// A global (project-less) draft session — same key set as `Session`, with
/// fixed values. `tmuxName` is `"__draft__-<id>"`, `channel` is `"json"`,
/// `state`/`lifecycleState` are `"drafting"`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalDraft {
    pub id: String,
    #[serde(rename = "worktreeId")]
    pub worktree_id: Option<String>,
    pub project_id: Option<String>,
    #[serde(default)]
    pub vibe_id: Option<String>,
    pub is_main: bool,
    pub r#type: SessionType,
    pub mode_id: Option<String>,
    pub name: Option<String>,
    pub name_source: Option<SessionNameSource>,
    pub tmux_name: String,
    pub use_tmux: bool,
    pub channel: Channel,
    pub state: LifecycleState,
    pub lifecycle_state: LifecycleState,
    pub created_at: String,
    pub pinned_at: Option<String>,
    pub archived_at: Option<String>,
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
    pub handoff_summary: Option<String>,
    pub parent_session_id: Option<String>,
    pub superseded_by: Option<String>,
    pub pr: Option<PrStatus>,
    pub draft_prompt: Option<String>,
    pub draft_config: Option<DraftConfig>,
    /// ISO8601 time of the session's last visible activity (`null` = never
    /// seen since upgrade; clients fall back to `createdAt`).
    #[serde(default)]
    pub last_activity_at: Option<String>,
    /// Always `null` for a draft.
    #[serde(default)]
    pub last_line: Option<String>,
    /// Tool call the Rich Chat agent most recently made (`{name, detail?}`).
    #[serde(default)]
    pub last_tool: Option<crate::activity::ToolActivity>,
}

/// The canonical serialized worktree object (`serializeWorktree`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub id: String,
    pub project_id: String,
    pub name: Option<String>,
    pub branch: String,
    pub branch_is_placeholder: bool,
    pub base_branch: String,
    pub base_sha: String,
    pub created_at: String,
    pub pinned_at: Option<String>,
    pub hidden_at: Option<String>,
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
    pub main_session_id: Option<String>,
    #[serde(default)]
    pub lsp_enabled: bool,
    #[serde(default)]
    pub permission_choice: crate::PermissionChoice,
    /// Set to `true` in `POST /worktrees` when clamped by the calling agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_clamped: Option<bool>,
}

/// The canonical serialized project object (`serializeProject`).
/// `name` always equals `id`; `defaultBranch` is present only when defined.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub prefix: String,
    pub is_git: bool,
    pub default_branch: Option<String>,
    pub created_at: String,
    pub hidden: bool,
    #[serde(default)]
    pub lsp_enabled: bool,
    /// Present only on POST /projects when project setup failed.
    pub warning: Option<String>,
    /// Custom project icon (`file:<path>`, relative to project root).
    pub icon: Option<String>,
    /// Placeholder icon key when no `icon` is set.
    pub icon_placeholder: Option<String>,
    /// ISO8601 — set when the project is pinned.
    pub pinned_at: Option<String>,
}

/// A mode as serialized on the wire (`Mode` in modes.ts).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mode {
    pub id: String,
    pub name: String,
    pub cli: crate::domain::CliId,
    pub context: String,
    pub created_at: String,
    pub model: Option<String>,
    /// Icon key (claude|agy|cursor|opencode|deepseek). Absent on legacy rows
    /// until backfilled on the next save.
    pub icon: Option<String>,
}

/// A token-level remote session (`TokenSession` in broadcaster.ts). The
/// element type of `GET /auth/sessions`'s `sessions` array.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSession {
    pub token_id: String,
    pub scope: String,
    pub issued_at: i64,
    /// Serialized as JSON `null` when absent (never omitted).
    pub expires_at: Option<i64>,
    pub last_seen_at: i64,
    pub connections: i64,
    /// Omitted when absent (not serialized as null).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    /// What is connected (identity only; never used for auth).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<crate::machine::ClientInfo>,
    /// User-set name for this paired device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// The generic `{ error: string, ... }` envelope used by most non-2xx
/// responses. Extra fields vary per endpoint; use the concrete structs where a
/// fixed extra field exists.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEnvelope {
    pub error: String,
    /// Validation errors carry a zod-issue array (opaque, variable shape).
    pub details: Option<serde_json::Value>,
    /// POST /projects, POST /worktrees branch conflicts.
    pub conflict_with: Option<String>,
    /// POST /open invalid path detail.
    pub detail: Option<String>,
    /// worktrees DELETE guard.
    pub sessions: Option<Vec<String>>,
    /// 422 file errors.
    pub reason: Option<String>,
}

impl ErrorEnvelope {
    /// A plain `{ error }` envelope.
    pub fn new(error: impl Into<String>) -> Self {
        Self {
            error: error.into(),
            details: None,
            conflict_with: None,
            detail: None,
            sessions: None,
            reason: None,
        }
    }
}
