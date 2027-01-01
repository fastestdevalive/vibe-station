//! Agent permission types and DTOs (Ask vs Auto-approve).
//!
//! Pure types only — no I/O, no harness knowledge.

use crate::rest::mcp::McpHostKind;
use serde::{Deserialize, Serialize};

use crate::domain::AcpToolKind;

/// ACP tool kind alias used across permission APIs and allowed-kind storage.
pub type ToolKind = AcpToolKind;

/// What a person (or draft config) picked for an agent or worktree.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionChoice {
    #[default]
    Inherit,
    AutoApprove,
    Ask,
}

impl PermissionChoice {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Inherit => "inherit",
            Self::AutoApprove => "auto_approve",
            Self::Ask => "ask",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "inherit" => Some(Self::Inherit),
            "auto_approve" => Some(Self::AutoApprove),
            "ask" => Some(Self::Ask),
            _ => None,
        }
    }
}

/// Resolved runtime permission level.
///
/// Variant order is significant: `AutoApprove < Ask`, so `std::cmp::max`
/// clamps to the stricter level.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum PermissionLevel {
    #[default]
    AutoApprove,
    Ask,
}

impl PermissionLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AutoApprove => "auto_approve",
            Self::Ask => "ask",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "auto_approve" => Some(Self::AutoApprove),
            "ask" => Some(Self::Ask),
            _ => None,
        }
    }
}

/// Which scope provided the effective permission level.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionSource {
    Agent,
    Worktree,
    Global,
}

/// Computed effective permission for an agent (never persisted directly).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectivePermission {
    pub level: PermissionLevel,
    pub source: PermissionSource,
}

/// Whether a harness plugin can prompt the user on a given channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AskSupport {
    Supported,
    Unsupported {
        reason: &'static str,
    },
    /// A one-time probe the answer depends on has not finished yet. Never a
    /// "can't ask": a launch that must Ask is refused (and the caller retries)
    /// rather than run on Auto-approve. In-process only, never on the wire.
    Pending {
        reason: &'static str,
    },
}

impl AskSupport {
    /// Why this harness can never ask here. `None` when it can, and also while
    /// the answer is `Pending`: that is not a "can't ask", so it must never reach
    /// the wire (`askUnsupported*`, `cannotAskReason`).
    pub fn unsupported_reason(&self) -> Option<&'static str> {
        match self {
            AskSupport::Unsupported { reason } => Some(reason),
            AskSupport::Supported | AskSupport::Pending { .. } => None,
        }
    }
}

/// Outcome of checking whether a launch or relaunch can honour the resolved level.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaunchDecision {
    Run(PermissionLevel),
    RunAutoApproveCannotAsk,
    Refuse,
}

/// Answer buttons offered on a pending permission card.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionAnswerChoice {
    AllowOnce,
    AllowKind,
    Deny,
}

/// Structured preview attached to a pending permission card.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PermissionPreview {
    Command {
        command: String,
    },
    Diff {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
    },
    Url {
        url: String,
    },
    Path {
        path: String,
    },
}

/// One in-flight ACP permission request waiting on a human answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPermission {
    pub id: String,
    pub tool_call_id: String,
    pub kind: Option<ToolKind>,
    pub title: String,
    pub preview: Option<PermissionPreview>,
    pub note: Option<String>,
    pub choices: Vec<PermissionAnswerChoice>,
    pub created_at: String,
}

/// Full permission state snapshot for one session (`GET /sessions/:id/permissions`
/// and `session:permissions`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPermissions {
    pub session_id: String,
    pub rev: u64,
    pub permission_choice: PermissionChoice,
    pub effective: EffectivePermission,
    pub cannot_ask_reason: Option<String>,
    /// What Ask does not cover for this session's harness/channel (Ask is
    /// supported but partial); shown with the Ask option. Additive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_caveat: Option<String>,
    pub allowed_kinds: Vec<ToolKind>,
    pub pending: Vec<PendingPermission>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_restart: Option<bool>,
    /// Name of the connected MCP app that started this agent, if one did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_by: Option<String>,
    /// Whether that app's redirect host was recognised; set with `started_by`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_by_host: Option<McpHostKind>,
}

/// Response from changing worktree or global permission settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionChangeResult {
    pub permission_choice: PermissionChoice,
    pub cannot_ask: usize,
    pub waiting: usize,
}

/// Outcome metadata attached to a `Status` transcript line when a person
/// answers an approval card.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOutcomeLine {
    pub choice: PermissionAnswerChoice,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<ToolKind>,
    pub title: String,
    /// The tool call the answered approval card was for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

/// Request body for `PATCH /sessions/:id/permissions` and
/// `PATCH /worktrees/:id/permissions`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchPermissionBody {
    pub permission_choice: PermissionChoice,
}

/// Request body for `POST /sessions/:id/permissions/requests/:requestId/answer`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerPermissionBody {
    pub choice: PermissionAnswerChoice,
}

/// Convert a [`ToolKind`] to its SQLite/wire string representation.
pub fn tool_kind_as_str(kind: ToolKind) -> &'static str {
    match kind {
        ToolKind::Read => "read",
        ToolKind::Edit => "edit",
        ToolKind::Delete => "delete",
        ToolKind::Move => "move",
        ToolKind::Search => "search",
        ToolKind::Execute => "execute",
        ToolKind::Think => "think",
        ToolKind::Fetch => "fetch",
        ToolKind::SwitchMode => "switch_mode",
        ToolKind::Other => "other",
    }
}

/// Parse a [`ToolKind`] from its SQLite/wire string representation.
pub fn parse_tool_kind(s: &str) -> Option<ToolKind> {
    match s {
        "read" => Some(ToolKind::Read),
        "edit" => Some(ToolKind::Edit),
        "delete" => Some(ToolKind::Delete),
        "move" => Some(ToolKind::Move),
        "search" => Some(ToolKind::Search),
        "execute" => Some(ToolKind::Execute),
        "think" => Some(ToolKind::Think),
        "fetch" => Some(ToolKind::Fetch),
        "switch_mode" => Some(ToolKind::SwitchMode),
        "other" => Some(ToolKind::Other),
        _ => None,
    }
}

#[cfg(test)]
mod ask_support_tests {
    use super::AskSupport;

    #[test]
    fn only_unsupported_has_a_wire_reason() {
        assert_eq!(AskSupport::Supported.unsupported_reason(), None);
        assert_eq!(
            AskSupport::Pending {
                reason: "Still checking."
            }
            .unsupported_reason(),
            None,
            "a pending probe is not a can't-ask: it must never reach the wire"
        );
        assert_eq!(
            AskSupport::Unsupported { reason: "Can't." }.unsupported_reason(),
            Some("Can't.")
        );
    }
}
