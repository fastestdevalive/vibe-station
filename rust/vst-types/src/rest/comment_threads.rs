//! REST shapes of the comment-thread routes (`/:scope/:id/comment-threads*`,
//! `/comment-threads/:id*`, `/:scope/:id/comment-pictures*`,
//! `.../restore-comments`). `terminal-deliveries` keeps its own shapes.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::comment_threads::{CommentTarget, CommentThread};
use crate::terminal_delivery::TerminalDelivery;

/// `?status=` of the list route.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadStatusFilter {
    #[default]
    Open,
    All,
}

/// Query of `GET /:scope/:id/comment-threads`.
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct CommentThreadListQuery {
    #[serde(default)]
    pub status: ThreadStatusFilter,
    pub key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentThreadListResponse {
    pub threads: Vec<CommentThread>,
    pub next_number: u32,
    pub resolved_count: u32,
    /// `null` when the scope's drafts are detached (or there are none).
    pub attached_to: Option<String>,
    pub terminal_deliveries: Vec<TerminalDelivery>,
    /// This daemon has `attach-some`; an older one omits the field.
    #[serde(default)]
    pub attach_by_thread_ids: bool,
}

fn default_true() -> bool {
    true
}

/// `POST /:scope/:id/comment-threads` (201, or 200 on a repeat).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCommentThreadBody {
    pub id: String,
    pub target: CommentTarget,
    pub text: String,
    pub picture_id: Option<String>,
    /// Session that opened the page or device (used by the agent pick).
    pub opened_by: Option<String>,
    #[serde(default = "default_true")]
    pub attach: bool,
    /// Ask for this number back when it is free (Undo of a delete).
    pub number: Option<u32>,
}

/// Body of every route that answers with one thread.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CommentThreadResponse {
    pub thread: CommentThread,
}

/// `PUT /comment-threads/:id/draft`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PutCommentDraftBody {
    pub text: String,
}

/// `DELETE /comment-threads/:id/draft`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteCommentDraftResponse {
    pub thread_deleted: bool,
}

/// `POST /comment-threads/:id/replies` (agent only).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CommentReplyBody {
    pub text: String,
}

/// `POST /comment-threads/:id/resolve`.
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ResolveCommentThreadBody {
    /// For agents.
    pub note: Option<String>,
}

/// `POST /:scope/:id/comment-threads/attach`; `null` detaches.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachCommentThreadsBody {
    pub session_id: Option<String>,
}

/// `POST /:scope/:id/comment-threads/attach-some`; `null` detaches the listed
/// ones. A route of its own so an old daemon cannot read it as "attach all".
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachSomeCommentThreadsBody {
    pub session_id: Option<String>,
    pub thread_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachCommentThreadsResponse {
    pub attached_to: Option<String>,
    pub thread_ids: Vec<String>,
}

/// `POST /:scope/:id/comment-threads/render` (Copy as text).
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderCommentThreadsBody {
    pub thread_ids: Option<Vec<String>>,
    pub message: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RenderCommentThreadsResponse {
    pub text: String,
    pub bytes: u32,
    pub count: u32,
}

/// `201` of `POST /:scope/:id/comment-pictures` (body: raw image bytes).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentPictureResponse {
    pub picture_id: String,
    pub width: u32,
    pub height: u32,
}

/// `POST /sessions/:id/chat/turns/:turnId/restore-comments`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreCommentsResponse {
    pub restored: u32,
    pub skipped: u32,
}
