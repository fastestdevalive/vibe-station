//! Wire types for Spaces (`/spaces`).

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

/// Member kind for a Space.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpaceMemberKind {
    Session,
    Worktree,
    Folder,
}

impl SpaceMemberKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Session => "session",
            Self::Worktree => "worktree",
            Self::Folder => "folder",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "session" => Some(Self::Session),
            "worktree" => Some(Self::Worktree),
            "folder" => Some(Self::Folder),
            _ => None,
        }
    }
}

/// Base kind for folder (or worktree) space members.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpaceBaseKind {
    Project,
    Worktree,
}

impl SpaceBaseKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Worktree => "worktree",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "project" => Some(Self::Project),
            "worktree" => Some(Self::Worktree),
            _ => None,
        }
    }
}

/// Resolved member in a [`Space`].
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceMember {
    pub id: String,
    pub kind: SpaceMemberKind,
    pub session_id: Option<String>,
    pub base_kind: Option<SpaceBaseKind>,
    pub base_id: Option<String>,
    pub dir: Option<String>,
    pub position: f64,
    pub added_at: String,
    pub via_rule: Option<bool>,
    pub covered: Option<bool>,
}

/// Wire representation of a Space (`GET /api/spaces`, `GET /api/spaces/:id`, etc.).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Space {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub pinned_at: Option<String>,
    pub rev: i64,
    pub import_key: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub members: Vec<SpaceMember>,
    pub needs_you: usize,
}

/// Input member specification for `POST /api/spaces` and `POST /api/spaces/:id/members`.
///
/// `kind` is a `String` so unsupported kinds (such as `"project"` or `"vibe"`)
/// deserialize cleanly and return `400 space_member_kind_unsupported`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSpaceMember {
    pub kind: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub base_kind: Option<SpaceBaseKind>,
    #[serde(default)]
    pub base_id: Option<String>,
    #[serde(default)]
    pub dir: Option<String>,
}

/// `POST /api/spaces` body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSpaceBody {
    pub name: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub members: Option<Vec<NewSpaceMember>>,
    #[serde(default)]
    pub layout: Option<serde_json::Value>,
    #[serde(default)]
    pub import_key: Option<String>,
}

/// `PATCH /api/spaces/:id` body.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSpaceBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, with = "::serde_with::rust::double_option")]
    pub icon: Option<Option<String>>,
}

/// `POST /api/spaces/:id/members` response.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddSpaceMemberResponse {
    pub member: SpaceMember,
    pub already: Option<bool>,
    pub absorbed: Vec<String>,
}

/// `PUT /api/spaces/:id/members/order` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderSpaceMembersBody {
    pub ids: Vec<String>,
}

/// `PATCH /api/spaces/:id/pin` body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinSpaceBody {
    pub pinned: bool,
}
