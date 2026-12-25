//! Shared comment threads: wire types, limits, [`CommentError`] and the
//! [`CommentSends`] seam (`vst-review` implements it; `vst-agents` and
//! `vst-routes` only see the trait). No I/O lives here.
//!
//! A thread is one pin; a message is one piece of text in it. Messages never
//! leave: sending moves `state` from `draft` to `sending` to `sent`.
//! `web-ui/src/api/types.ts` mirrors these types 1:1.

use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_with::skip_serializing_none;

use crate::artifacts::{ScopeKey, ScopeKind};
use crate::comment_anchor::{AnchorState, DiffScope, DiffSide, LineSpan, PathKind};

/// Boxed future returned by the object-safe comment seam.
pub type AsyncResult<T> = Pin<Box<dyn Future<Output = T> + Send>>;

// ── Limits ────────────────────────────────────────────────────────────────────

/// Draft messages per scope.
pub const MAX_COMMENT_DRAFTS: usize = 500;
/// Messages per thread.
pub const MAX_THREAD_MESSAGES: usize = 100;
/// Message text, bytes.
pub const MAX_COMMENT_TEXT_BYTES: usize = 8192;
/// Quoted text, bytes.
pub const MAX_COMMENT_QUOTE_BYTES: usize = 2048;
/// Comments in one send.
pub const MAX_SEND_COMMENTS: usize = 200;
/// Rendered block of a Rich Chat send, bytes.
pub const RICH_COMMENT_BLOCK_MAX_BYTES: usize = 131_072;
/// Uploaded picture, bytes.
pub const MAX_COMMENT_PICTURE_BYTES: usize = 10 * 1024 * 1024;
/// Characters of the thread's first message kept in `SentComment::reply_to`.
pub const REPLY_TO_CHARS: usize = 200;
/// `author` and `resolved_by` value of the user (anything else is a session id).
pub const USER_AUTHOR: &str = "user";

// ── Targets ───────────────────────────────────────────────────────────────────

/// What a thread is pinned to (the `targetKind` column).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    Text,
    Page,
    Video,
    Device,
}

/// Where a text comment was picked.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TextSurface {
    Diff,
    File,
    Markdown,
    HtmlSource,
    /// Picked on rendered HTML.
    Html,
}

/// The diff a `diff` comment was made on.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextDiff {
    pub scope: DiffScope,
    pub side: DiffSide,
    pub base_sha: Option<String>,
    pub old: Option<LineSpan>,
    pub new: Option<LineSpan>,
}

/// A quote in a file.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextTarget {
    pub surface: TextSurface,
    pub path: String,
    pub path_kind: PathKind,
    pub lines: Option<LineSpan>,
    pub diff: Option<TextDiff>,
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
    /// Index among duplicates of the quote at creation time.
    pub occurrence: u32,
}

/// 0-1 coordinates of the upright picture; no `w`/`h` = a point.
#[skip_serializing_none]
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Region {
    pub x: f64,
    pub y: f64,
    pub w: Option<f64>,
    pub h: Option<f64>,
}

/// Picture pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PictureSize {
    pub w: u32,
    pub h: u32,
}

/// The UI element under a region pick.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TargetElement {
    pub name: String,
    pub role: Option<String>,
    pub selector: Option<String>,
    pub id: Option<String>,
    pub file: Option<String>,
    pub line: Option<u32>,
    pub snippet: Option<String>,
}

/// A spot on a page, video or device (which one is the [`CommentTarget`] tag).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionTarget {
    /// What the threads of one surface share, per kind:
    /// - `page`: the address as scheme + host + port + path, without query or
    ///   fragment (localhost as is); a file-backed page uses the file's path, as
    ///   a video does.
    /// - `video`: the repo-relative path or the absolute artifact path, with
    ///   `path_kind` saying which.
    /// - `device`: the device id.
    ///
    /// (A text thread has no such field: its key is the current file path.)
    pub key: String,
    /// Only when `key` is a file.
    pub path_kind: Option<PathKind>,
    /// Absent = all of it.
    pub region: Option<Region>,
    pub size: Option<PictureSize>,
    /// Video only.
    pub time_ms: Option<u64>,
    /// Text selected on a page.
    pub quote: Option<String>,
    pub element: Option<TargetElement>,
    /// File-backed only: set by the daemon on create from size+mtime.
    pub source_tag: Option<String>,
}

/// Where a thread is pinned, tagged by `kind`. A target that does not decode (a
/// newer kind or surface) reads as [`Unknown`](Self::Unknown): listed, never sent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", remote = "Self")]
pub enum CommentTarget {
    Text(TextTarget),
    Page(RegionTarget),
    Video(RegionTarget),
    Device(RegionTarget),
    Unknown,
}

impl Serialize for CommentTarget {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // The derived (inherent) function, via `remote = "Self"`.
        CommentTarget::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for CommentTarget {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        Ok(CommentTarget::deserialize(value).unwrap_or(CommentTarget::Unknown))
    }
}

impl CommentTarget {
    /// `None` for [`Unknown`](Self::Unknown).
    pub fn kind(&self) -> Option<TargetKind> {
        match self {
            Self::Text(_) => Some(TargetKind::Text),
            Self::Page(_) => Some(TargetKind::Page),
            Self::Video(_) => Some(TargetKind::Video),
            Self::Device(_) => Some(TargetKind::Device),
            Self::Unknown => None,
        }
    }

    /// The key the thread gets at creation: file path, page address or device id.
    pub fn key(&self) -> Option<&str> {
        match self {
            Self::Text(t) => Some(&t.path),
            Self::Page(r) | Self::Video(r) | Self::Device(r) => Some(&r.key),
            Self::Unknown => None,
        }
    }
}

// ── Threads and messages ──────────────────────────────────────────────────────

/// Where the target is now (written only by re-anchor).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Anchor {
    pub state: AnchorState,
    pub reason: Option<String>,
    pub lines: Option<LineSpan>,
    pub moved_from: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageState {
    Draft,
    Sending,
    Sent,
}

/// What became of the Rich Chat turn that carried a user message. A turn that
/// was stopped, failed, said nothing, or cannot be told has no value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommentTurnState {
    Running,
    /// Ended normally with text in the chat.
    Answered,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommentTurn {
    pub state: CommentTurnState,
    /// The transcript `logSeq` of the turn's user row, to load and jump to it.
    pub seq: i64,
}

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentMessage {
    pub id: String,
    /// `"user"` or the agent's session id.
    pub author: String,
    pub text: String,
    pub state: MessageState,
    /// This agent message resolved the thread (its note).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub resolves: bool,
    /// Draft: the session it will go to; absent = detached.
    pub attached_to: Option<String>,
    pub send_id: Option<String>,
    pub sent_to: Option<String>,
    pub turn_id: Option<String>,
    pub sent_at: Option<String>,
    /// Never stored: read from the transcript when a thread goes to a client,
    /// on the unanswered sent comment of an open thread only.
    #[serde(default)]
    pub turn: Option<CommentTurn>,
    pub created_at: String,
    pub updated_at: String,
}

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentThread {
    /// Client-made (creation is idempotent by it).
    pub id: String,
    pub scope_kind: ScopeKind,
    pub scope_id: String,
    pub number: u32,
    /// Current file path, page address or device id.
    pub key: String,
    pub target: CommentTarget,
    pub anchor: Option<Anchor>,
    pub picture_id: Option<String>,
    pub resolved_at: Option<String>,
    /// `"user"` or a session id.
    pub resolved_by: Option<String>,
    /// By `sentAt`, unsent last, insertion order breaking ties.
    pub messages: Vec<CommentMessage>,
    pub created_at: String,
    pub updated_at: String,
}

/// What a turn keeps in the transcript (user row and queued turn, field `comments`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentComments {
    pub send_id: String,
    /// Branch or project name: the block header. (`name` in the first builds.)
    #[serde(alias = "name")]
    pub scope_name: String,
    pub items: Vec<SentComment>,
}

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentComment {
    pub thread_id: String,
    pub message_id: String,
    pub number: u32,
    pub key: String,
    pub target: CommentTarget,
    pub text: String,
    pub anchor: Option<Anchor>,
    pub picture_id: Option<String>,
    /// Start of the thread's first message, on a reply.
    pub reply_to: Option<String>,
}

// ── Errors ────────────────────────────────────────────────────────────────────

/// Why a comment call was refused. [`code`](Self::code) is the wire `error`.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum CommentError {
    #[error("comment not found")]
    NotFound,
    #[error("invalid target")]
    InvalidTarget,
    #[error("unknown picture")]
    UnknownPicture,
    #[error("invalid path")]
    InvalidPath,
    #[error("comment id is already in use")]
    IdTaken,
    #[error("comment limit reached")]
    CapReached,
    #[error("comment text too long")]
    TextTooLong,
    #[error("quote too long")]
    QuoteTooLong,
    #[error("the comment is being sent")]
    Sending,
    #[error("the text is empty")]
    EmptyText,
    #[error("the thread is full")]
    ThreadFull,
    #[error("only an agent can reply")]
    AgentOnly,
    #[error("only the user can do this")]
    UserOnly,
    #[error("the thread is outside this session's scope")]
    WrongScope,
    #[error("the comment has not been sent")]
    NotSent,
    #[error("the thread has an unsent comment")]
    HasDraft,
    #[error("comments cannot be attached to this session")]
    CannotAttach,
    #[error("invalid picture")]
    InvalidPicture,
    #[error("picture too large")]
    PictureTooLarge,
    #[error("no such turn")]
    NoSuchTurn,
    #[error("the turn has no comments")]
    NoComments,
    #[error("not available right now")]
    Unavailable,
    /// Some threads no longer have a draft; `remaining` of them do.
    #[error("comments changed ({remaining} remaining)")]
    Changed { remaining: u32 },
    /// `unit` is `"comments"` or `"bytes"`.
    #[error("comments too large (limit {limit} {unit})")]
    TooLarge { limit: u32, unit: &'static str },
    #[error("comments are attached to another session")]
    NotAttached,
    #[error("a delivery is already in flight")]
    DeliveryInFlight,
    #[error("comments are not supported for Vibe sessions")]
    UnsupportedForVibe,
    #[error("store error: {0}")]
    Internal(String),
}

impl CommentError {
    /// The wire `error` code.
    pub fn code(&self) -> &'static str {
        self.code_and_status().0
    }

    /// The HTTP status of the response.
    pub fn status(&self) -> u16 {
        self.code_and_status().1
    }

    fn code_and_status(&self) -> (&'static str, u16) {
        match self {
            Self::NotFound => ("not_found", 404),
            Self::InvalidTarget => ("invalid_target", 400),
            Self::UnknownPicture => ("unknown_picture", 400),
            Self::InvalidPath => ("invalid_path", 422),
            Self::IdTaken => ("id_taken", 409),
            Self::CapReached => ("cap_reached", 409),
            Self::TextTooLong => ("text_too_long", 413),
            Self::QuoteTooLong => ("quote_too_long", 413),
            Self::Sending => ("sending", 409),
            Self::EmptyText => ("empty_text", 400),
            Self::ThreadFull => ("thread_full", 409),
            Self::AgentOnly => ("agent_only", 403),
            Self::UserOnly => ("user_only", 403),
            Self::WrongScope => ("wrong_scope", 403),
            Self::NotSent => ("not_sent", 409),
            Self::HasDraft => ("has_draft", 409),
            Self::CannotAttach => ("cannot_attach", 409),
            Self::InvalidPicture => ("invalid_picture", 400),
            Self::PictureTooLarge => ("picture_too_large", 413),
            Self::NoSuchTurn => ("no_such_turn", 404),
            Self::NoComments => ("no_comments", 404),
            Self::Unavailable => ("unavailable", 409),
            Self::Changed { .. } => ("comments_changed", 409),
            Self::TooLarge { .. } => ("comments_too_large", 413),
            Self::NotAttached => ("not_attached", 403),
            Self::DeliveryInFlight => ("delivery_in_flight", 409),
            Self::UnsupportedForVibe => ("comments_unsupported_for_vibe", 400),
            Self::Internal(_) => ("internal", 500),
        }
    }
}

// ── Sending ───────────────────────────────────────────────────────────────────

/// What [`CommentSends::begin_send`] marks `sending`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BeginSend {
    /// One id per queued turn, scheduled message or Terminal delivery.
    pub send_id: String,
    pub scope: ScopeKey,
    /// The receiver.
    pub session_id: String,
    pub thread_ids: Vec<String>,
    /// Largest rendered block the receiver takes.
    pub max_bytes: usize,
}

/// Cancels a send unless [`disarm`](Self::disarm)ed: held from `begin_send`
/// until the send is handed off (enqueued, or its row inserted), so a dropped
/// request gives the drafts back.
pub struct CancelSendOnDrop {
    sends: std::sync::Arc<dyn CommentSends>,
    send_id: Option<String>,
}

impl CancelSendOnDrop {
    pub fn new(sends: std::sync::Arc<dyn CommentSends>, send_id: impl Into<String>) -> Self {
        Self {
            sends,
            send_id: Some(send_id.into()),
        }
    }

    /// The send now has another owner.
    pub fn disarm(mut self) {
        self.send_id = None;
    }
}

impl Drop for CancelSendOnDrop {
    fn drop(&mut self) {
        if let Some(id) = self.send_id.take() {
            // The verbs run whether or not their future is polled.
            drop(self.sends.cancel_send(&id));
        }
    }
}

/// What `vst-routes` / `vst-agents` may ask of the comments owner. The write
/// verbs run to completion even when the returned future is dropped.
pub trait CommentSends: Send + Sync {
    /// Mark the drafts of these threads `sending`. Refuses if any has no draft, or
    /// (Rich Chat receiver only) is attached to another session. Same `send_id`
    /// again = same answer.
    fn begin_send(&self, req: BeginSend) -> AsyncResult<Result<SentComments, CommentError>>;
    /// `sending -> sent`. The owner retries store errors.
    fn finish_send(
        &self,
        send_id: &str,
        session_id: &str,
        turn_id: Option<&str>,
    ) -> AsyncResult<Result<(), CommentError>>;
    /// `sending -> draft`. Idempotent; the owner retries store errors.
    fn cancel_send(&self, send_id: &str) -> AsyncResult<Result<(), CommentError>>;
    /// A turn of this session ended: what its comments show has changed.
    fn turn_ended(&self, _session_id: &str) -> AsyncResult<()> {
        Box::pin(async {})
    }
    /// A reset replaced the receiving session.
    fn move_send(&self, send_id: &str, session_id: &str) -> AsyncResult<()>;
    /// Fire time: read the rows again.
    fn comments_of_send(&self, send_id: &str) -> AsyncResult<Option<SentComments>>;
    /// The text the agent gets (knows the scope's picture folder).
    fn render_block(&self, scope: &ScopeKey, comments: &SentComments) -> AsyncResult<String>;
    /// Deleted: cancel its sends, detach its drafts.
    fn session_gone(&self, session_id: &str) -> AsyncResult<()>;
    /// Terminal switch, hidden worktree: detach its drafts.
    fn session_detached(&self, session_id: &str) -> AsyncResult<()>;
    /// Reset: drafts follow a Rich Chat replacement, else detach.
    fn session_replaced(&self, old: &str, new: &str) -> AsyncResult<()>;
    /// Delete the scope's threads, messages and pictures.
    fn scope_gone(&self, scope: ScopeKey) -> AsyncResult<()>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn round_trip(v: &Value) -> CommentTarget {
        let target: CommentTarget = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(&serde_json::to_value(&target).unwrap(), v);
        target
    }

    #[test]
    fn every_target_kind_round_trips() {
        for surface in ["diff", "file", "markdown", "html-source", "html"] {
            let t = round_trip(&json!({
                "kind": "text", "surface": surface, "path": "a.rs", "pathKind": "repo",
                "lines": {"start": 1, "end": 2},
                "diff": {"scope": "local", "side": "new", "baseSha": "abc", "new": {"start": 1, "end": 2}},
                "quote": "q", "prefix": "", "suffix": "", "occurrence": 0
            }));
            assert_eq!(t.kind(), Some(TargetKind::Text));
            assert_eq!(t.key(), Some("a.rs"));
        }
        for (kind, expected) in [
            ("page", TargetKind::Page),
            ("video", TargetKind::Video),
            ("device", TargetKind::Device),
        ] {
            let t = round_trip(&json!({
                "kind": kind, "key": "k", "pathKind": "artifact",
                "region": {"x": 0.25, "y": 0.5, "w": 0.125, "h": 0.5},
                "size": {"w": 800, "h": 600}, "timeMs": 1500, "quote": "q",
                "element": {"name": "Save", "role": "button", "selector": "#save", "id": "save",
                            "file": "a.tsx", "line": 3, "snippet": "<button>"},
                "sourceTag": "10:20"
            }));
            assert_eq!(t.kind(), Some(expected));
            assert_eq!(t.key(), Some("k"));
        }
    }

    #[test]
    fn newer_kind_or_surface_reads_as_unknown_without_failing_the_list() {
        for bad in [
            json!({"kind": "hologram", "key": "k"}),
            json!({"kind": "text", "surface": "pdf", "path": "a", "pathKind": "repo",
                   "quote": "", "prefix": "", "suffix": "", "occurrence": 0}),
        ] {
            let sent: SentComments = serde_json::from_value(json!({
                "sendId": "s", "scopeName": "main", "items": [{
                    "threadId": "t", "messageId": "m", "number": 1, "key": "k",
                    "target": bad, "text": "x"
                }]
            }))
            .unwrap();
            assert_eq!(sent.items[0].target, CommentTarget::Unknown);
            assert_eq!(
                serde_json::to_value(&sent.items[0].target).unwrap(),
                json!({"kind": "unknown"})
            );
        }
    }
}
