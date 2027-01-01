//! `routes/sessions.ts` — sessions CRUD, chat, transcript, meta, output.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::domain::{
    Attachment, Channel, DraftConfig, Mention, NormalizedEvent, SessionBreakKind, SessionType,
};

/// Re-exported here because it appears in `ResetBody`/`ResetResult`.
pub use crate::domain::CarryOver;

use super::shared::{GlobalDraft, Session};

/// `POST /sessions` — draft mode body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDraftSessionBody {
    /// Advisory target.
    pub target: Option<DraftTarget>,
    pub project_id: Option<String>,
    pub worktree_id: Option<String>,
    pub r#type: SessionType,
    pub state: DraftingState,
    pub draft_prompt: Option<String>,
    pub draft_config: Option<serde_json::Value>,
}

/// `CreateDraftSessionBody.target`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftTarget {
    Worktree,
    Direct,
    Global,
}

/// `CreateDraftSessionBody.state` — always `"drafting"`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftingState {
    Drafting,
}

/// `POST /sessions` — normal mode, worktree arm.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSessionBody {
    pub target: Option<CreateTarget>,
    pub worktree_id: String,
    pub r#type: SessionType,
    /// `.nullish()` — accepts null or undefined.
    pub mode_id: Option<String>,
    pub prompt: Option<String>,
    pub use_tmux: Option<bool>,
    pub channel: Option<Channel>,
    pub name: Option<String>,
    pub source_agent_id: Option<String>,
    pub skip_auto_turn: Option<bool>,
}

/// `POST /sessions` — normal mode, direct arm.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectSessionBody {
    pub target: Option<CreateTarget>,
    pub project_id: String,
    pub r#type: SessionType,
    pub mode_id: Option<String>,
    #[serde(default)]
    pub cli: Option<crate::CliId>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub dir: Option<String>,
    pub prompt: Option<String>,
    pub use_tmux: Option<bool>,
    pub channel: Option<Channel>,
    pub name: Option<String>,
    pub source_agent_id: Option<String>,
    pub skip_auto_turn: Option<bool>,
    /// Terminal-only idempotency guard: when true and the session is a
    /// terminal, return the scope's existing live terminal instead of creating
    /// another. Absent ≡ false. Request-only; never persisted.
    pub only_if_none: Option<bool>,
}

/// `CreateSessionBody` — either a worktree or a direct session body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionBody {
    pub target: Option<CreateTarget>,
    pub worktree_id: Option<String>,
    pub project_id: Option<String>,
    #[serde(default)]
    pub vibe_id: Option<String>,
    pub r#type: SessionType,
    pub mode_id: Option<String>,
    #[serde(default)]
    pub cli: Option<crate::CliId>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub dir: Option<String>,
    pub prompt: Option<String>,
    pub use_tmux: Option<bool>,
    pub channel: Option<Channel>,
    pub name: Option<String>,
    pub source_agent_id: Option<String>,
    pub skip_auto_turn: Option<bool>,
    /// Terminal-only idempotency guard: when true and the session is a
    /// terminal, return the scope's existing live terminal instead of creating
    /// another. Absent ≡ false. Request-only; never persisted.
    pub only_if_none: Option<bool>,
    /// The account to run under (id, label or `"system"`); the server resolves
    /// it. Absent = the CLI's default account.
    #[serde(default)]
    pub account_id: Option<String>,
    /// Optional permission choice for the new agent session.
    #[serde(default)]
    pub permission_choice: Option<crate::PermissionChoice>,
    /// Optional space to auto-join when the session is created.
    #[serde(default)]
    pub space_id: Option<String>,
}

/// `CreateSessionBody.target`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateTarget {
    Worktree,
    Direct,
    Vibe,
}

/// `GET /worktrees/:worktreeId/next-terminal-name` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NextTerminalName {
    pub name: String,
}

/// `GET /sessions/:id/output` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOutput {
    pub id: String,
    pub output: String,
}

/// One session that satisfied a `GET /sessions/wait` request.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitMatch {
    pub id: String,
    pub name: Option<String>,
    /// Lifecycle state snake_case, or `"deleted"` for a `session:deleted`.
    pub state: String,
    /// Tail of the session's output (up to 50 lines); empty when unavailable.
    pub output_tail: String,
}

/// `GET /sessions/wait` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitResult {
    pub matched: Vec<WaitMatch>,
    pub timed_out: bool,
}

/// `PATCH /sessions/:id/draft` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchDraftBody {
    pub draft_prompt: Option<String>,
    pub draft_config: Option<serde_json::Value>,
}

/// `POST /sessions/:id/start` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartDraftBody {
    pub draft_prompt: String,
    pub draft_config: DraftConfig,
    pub skip_auto_turn: Option<bool>,
    /// Comment threads to carry into the first turn (an empty `draftPrompt` is
    /// allowed when present).
    #[serde(default)]
    pub thread_ids: Option<Vec<String>>,
}

/// `POST /sessions/:id/start` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartDraftResult {
    pub ok: bool,
    /// Present when a new worktree was created, or when promoting into an
    /// already-existing worktree (entryPoint "tab", or "worktree" with an
    /// existing choice) — the caller navigates off this response
    /// synchronously and must not have to wait on the `session:updated`/
    /// `worktree:created` WS broadcasts to learn which worktree it landed in.
    pub worktree_id: Option<String>,
    /// The full serialized worktree record, present only when a brand-new
    /// worktree was created by this call. The web-ui registers it in its
    /// store immediately off this response rather than depending on the
    /// `worktree:created` broadcast racing its own navigation.
    pub worktree: Option<serde_json::Map<String, serde_json::Value>>,
    /// The account the promoted session runs under (absent = System login),
    /// so the requester need not wait for a reload to learn it.
    #[serde(default)]
    pub account_id: Option<String>,
}

/// `PATCH /sessions/:id/pin` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinBody {
    pub pinned: bool,
}

/// `PATCH /sessions/:id/pin` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinResult {
    pub ok: bool,
    pub pinned_at: Option<String>,
}

/// `PATCH /sessions/:id/rename` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameSessionBody {
    pub name: String,
}

/// `PATCH /sessions/:id/rename` success (empty name → null).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameSessionResult {
    pub ok: bool,
    pub name: Option<String>,
}

/// `PATCH /sessions/:id/reorder` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderSessionBody {
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
}

/// `PATCH /sessions/:id/reorder` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderSessionResult {
    pub ok: bool,
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
}

/// How a reset treats a running turn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WhenBusy {
    /// Stop the running turn first (default).
    #[default]
    Stop,
    /// Let the running turn (and its queue) finish first.
    Wait,
}

/// What a reset does with messages queued behind the running turn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueuedPolicy {
    /// Hand them to the replacement agent (default).
    #[default]
    Carry,
    /// Discard them.
    Drop,
}

/// `POST /sessions/:id/reset` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetBody {
    pub handoff: Option<bool>,
    pub prompt: Option<String>,
    pub handoff_text: Option<String>,
    pub mode_id: Option<String>,
    #[serde(default)]
    pub cli: Option<crate::CliId>,
    #[serde(default)]
    pub model: Option<String>,
    pub channel: Option<Channel>,
    /// `"none" | "summary" | "transcript"`; wins over `handoff`/`handoffText`.
    pub carry_over: Option<CarryOver>,
    /// `"stop" | "wait"` (default `stop`).
    pub when_busy: Option<WhenBusy>,
    /// `"carry" | "drop"` (default `carry`; only meaningful with `whenBusy=stop`).
    pub queued: Option<QueuedPolicy>,
    /// Switch this session to another account (id, label or `"system"`). When
    /// present and different from the session's, `breakKind` becomes `switch`.
    #[serde(default)]
    pub account_id: Option<String>,
}

/// `PATCH /sessions/:id/mode` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSessionModeBody {
    pub mode_id: Option<String>,
}

/// `PATCH /sessions/:id/mode` success response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSessionModeResult {
    pub ok: bool,
    pub session: Session,
    pub applies_on_next_spawn: bool,
}

/// `PATCH /sessions/:id/parent` request body.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSessionParentBody {
    pub parent_session_id: Option<String>,
}

/// `PATCH /sessions/:id/parent` success response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSessionParentResult {
    pub ok: bool,
    pub session: Session,
}

/// Which hand-over the reset actually chose.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountSwitchHandover {
    /// The CLI's own session store crossed accounts and the model kept context.
    Native,
    /// Rows carried, the model starts empty (Markdown export of the old chat).
    Transcript,
    /// Nothing carried.
    Fresh,
}

/// `ResetResult.accountSwitch` — present only for an account switch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSwitchInfo {
    /// `null` = the old account was the System login.
    pub from_account_id: Option<String>,
    /// `null` = the new account is the System login.
    pub to_account_id: Option<String>,
    pub handover: AccountSwitchHandover,
}

/// `POST /sessions/:id/reset` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetResult {
    pub ok: bool,
    pub archived_session_id: String,
    pub new_session_id: String,
    /// Which carry mode was applied (`none` when nothing was copied).
    #[serde(default)]
    pub carry_over: CarryOver,
    /// `"reset" | "switch"`; absent when `carryOver` is `none`.
    pub break_kind: Option<SessionBreakKind>,
    /// Present only when this reset switched accounts.
    #[serde(default)]
    pub account_switch: Option<AccountSwitchInfo>,
}

/// `POST /sessions/:id/reset/cancel` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelResetResult {
    pub ok: bool,
    /// `false` when no reset is in flight or it already passed its point of no return.
    pub cancelled: bool,
}

/// `POST /sessions/:id/handoff` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffResult {
    pub ok: bool,
    pub handoff_summary: Option<String>,
}

/// `POST /sessions/:id/send` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputBody {
    pub data: String,
    pub send_enter: Option<bool>,
    pub attachment_ids: Option<Vec<String>>,
    pub queue: Option<bool>,
}

/// `POST /sessions/:id/chat` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBody {
    pub message: String,
    pub attachment_ids: Option<Vec<String>>,
    pub queue: Option<bool>,
    pub mentions: Option<Vec<Mention>>,
    /// Comment threads to send with this turn (`message` may be empty when
    /// present).
    #[serde(default)]
    pub thread_ids: Option<Vec<String>>,
    /// Client-minted idempotency/echo key (1..=64 chars, opaque). A repeat of
    /// the same (session, id) returns the original result and never enqueues
    /// again; the id is echoed on the turn's `user` event and `queuedTurns[]`.
    #[serde(default)]
    pub client_message_id: Option<String>,
    /// "Enter is send now": steer when eligible, otherwise interrupt the active
    /// turn and run the new turn immediately. Forced FIFO when `queue` is true,
    /// or when the turn is silent / carries comments.
    #[serde(default)]
    pub send_now: Option<bool>,
}

/// `POST /sessions/:id/chat` success (202) — `EnqueueChatResult`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueChatResult {
    pub turn_id: String,
    pub queue_position: i64,
    pub delivery: Option<Delivery>,
}

/// `EnqueueChatResult.delivery`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Delivery {
    Queued,
    Steered,
}

/// `POST /sessions/:id/chat/queue/:turnId/edit` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditQueuedResult {
    pub turn_id: String,
    pub message: String,
    pub attachments: Vec<Attachment>,
    pub queue_index: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<Mention>>,
    /// The comments the queued turn carries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comments: Option<crate::comment_threads::SentComments>,
}

/// `POST /sessions/:id/chat/queue/:turnId/resubmit` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResubmitBody {
    pub edited: bool,
    pub message: Option<String>,
    pub attachment_ids: Option<Vec<String>>,
    pub mentions: Option<Vec<Mention>>,
    /// Keep the queued turn's comments (default true); `false` makes them
    /// drafts again.
    #[serde(default)]
    pub keep_comments: Option<bool>,
}

/// `POST /sessions/:id/chat/queue/:turnId/resubmit|promote` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnActionResult {
    pub ok: bool,
    pub turn_id: String,
}

/// `POST /sessions/:id/chat/fork` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkBody {
    pub turn_id: String,
    pub message: String,
    pub attachment_ids: Option<Vec<String>>,
}

/// `PATCH /sessions/:id/chat/model` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchModelBody {
    /// `.nullable()` — required, may be null.
    pub model: Option<String>,
}

/// `PATCH /sessions/:id/chat/model` success.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchModelResult {
    pub ok: bool,
    pub model: Option<String>,
}

/// `PATCH /sessions/:id/channel` request body.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchChannelBody {
    pub channel: Channel,
    #[serde(default)]
    pub mode_id: Option<String>,
}

/// `PATCH /sessions/:id/channel` success.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchChannelResult {
    pub ok: bool,
    pub channel: Channel,
    pub history_imported: bool,
}

/// `GET /sessions/:id/transcript` with no query (or `limit` only) — tail page.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPage {
    pub events: Vec<NormalizedEvent>,
    pub oldest_seq: Option<i64>,
    pub has_more: bool,
    pub turns_before: Option<i64>,
}

/// A matched slice inside a highlighted snippet.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetSegment {
    pub text: String,
    pub hit: Option<bool>,
}

/// A single occurrence match in the session transcript.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSearchMatch {
    pub seq: i64,
    pub turn_id: Option<String>,
    /// 1-based turn number of the match; 0 means before the first turn.
    pub turn_index: i64,
    pub kind: String,
    pub occurrence: u32,
    pub ts: Option<String>,
    pub snippet: Option<Vec<SnippetSegment>>,
}

/// `GET /sessions/:id/transcript/search` page.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSearchPage {
    pub query: String,
    /// Matches after the request cursor (all matches when none), capped at the search max; not just this page.
    pub total: usize,
    pub total_capped: bool,
    pub matches: Vec<TranscriptSearchMatch>,
    pub next_cursor: Option<String>,
    pub indexed_through_seq: Option<i64>,
    pub backfilling: bool,
    pub turn_count: i64,
}

/// `GET /sessions/:id/transcript?aroundSeq=` page.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptAroundPage {
    pub events: Vec<NormalizedEvent>,
    pub oldest_seq: Option<i64>,
    pub has_more: bool,
    pub turns_before: i64,
}

/// Per-turn counts in a whole-chat outline row.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptOutlineCounts {
    /// Distinct tool calls in the turn.
    pub tools: u32,
    /// Tool calls that write files.
    pub edits: u32,
    /// Failed tool calls and error rows.
    pub errors: u32,
}

/// One user turn of an outline window.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptOutlineTurn {
    /// First seq of the turn.
    pub seq: i64,
    /// `turn_id`, or `seq:<seq>` for a row without one.
    pub turn_key: String,
    /// Sanitized first line of the prompt, at most 80 characters.
    pub label: String,
    /// Timestamp of the turn's user row, when it has one.
    pub ts: Option<String>,
    pub counts: TranscriptOutlineCounts,
}

/// `GET /sessions/:id/transcript/outline`: fixed-size bucketed counts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptOutlineSummary {
    /// False while the index is still being built; the other fields are then empty.
    pub ready: bool,
    /// User turns in the whole session.
    pub total_turns: i64,
    /// Changes when already-served turns may differ (fork), not on append.
    pub revision: String,
    /// Turns per bucket: `max(1, ceil(total_turns / 1000))`.
    pub bucket_size: i64,
    /// Per bucket: distinct top-level tool calls.
    pub tools: Vec<u32>,
    /// Per bucket: top-level tool calls that write files.
    pub edits: Vec<u32>,
    /// Per bucket: failed top-level tool calls and error rows.
    pub errors: Vec<u32>,
}

/// `GET /sessions/:id/transcript/outline/window`: turns by index range.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptOutlineWindow {
    pub ready: bool,
    pub total_turns: i64,
    pub revision: String,
    /// Index of `turns[0]`.
    pub from: i64,
    pub turns: Vec<TranscriptOutlineTurn>,
}

/// `GET /sessions/:id/transcript?since=` — delta page.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SincePage {
    pub events: Vec<NormalizedEvent>,
    pub next_seq: Option<i64>,
    pub has_more: bool,
}

/// `GET /sessions/:id/transcript?all=1` — full event list.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllEvents {
    pub events: Vec<NormalizedEvent>,
}

/// A session create/other response — either a full session or a global draft.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SessionOrDraft {
    Session(Session),
    GlobalDraft(GlobalDraft),
}

/// `POST /sessions` / `GET /sessions` element. (A `Session` or `GlobalDraft`.)
pub type SessionListItem = SessionOrDraft;

/// `PATCH /sessions/:id/delink` success — an empty object.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelinkResult {}

/// `POST /sessions/:id/start` with a new worktree — the session the promoted
/// worktree session belongs to.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSessionPromotionResult {
    pub ok: bool,
}

/// `POST /sessions/:id/chat/stop` or `/sessions/:id/chat/stop/:turnId` result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopTurnResult {
    pub ok: bool,
    pub stopped: bool,
}

/// Body for `POST /sessions/:id/schedule`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateScheduledMessageBody {
    pub message: String,
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    pub fire_at: String, // ISO-8601 UTC
    /// Comment threads to schedule with the message (the message may be empty
    /// when present).
    #[serde(default)]
    pub thread_ids: Vec<String>,
}

/// Response for `POST /sessions/:id/schedule`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateScheduledMessageResponse {
    pub id: String,
    pub fire_at: String,
}

/// Body for `POST /sessions/:id/schedule/:msgId/edit` (reschedule).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditScheduledMessageBody {
    pub fire_at: String, // ISO-8601 / RFC 3339
}

/// `GET /sessions/:id/schedule` response: the session's whole scheduled-send
/// state (same lists the `session:scheduled` event carries).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSnapshotDto {
    pub scheduled_sends: Vec<crate::domain::ScheduledMessageMeta>,
    pub scheduled_failed: Vec<crate::domain::ScheduledFailedMeta>,
    pub scheduled_sent: Vec<crate::domain::ScheduledSentMeta>,
}

/// A row from `scheduled_messages`.
#[derive(Debug, Clone)]
pub struct ScheduledMessageRow {
    pub id: String,
    pub session_id: String,
    pub message: String,
    pub attachments: Option<String>, // JSON blob
    pub fire_at: String,
    pub created_at: String,
    pub updated_at: String,
    pub status: String,
    pub sent_at: Option<String>,
    pub sent_turn_id: Option<String>,
    pub failure_reason: Option<String>,
    /// Set while a delivery is in flight (claimed by the poller / "send now").
    pub claimed_at: Option<String>,
    /// `'json'` | `'tmux'`; `None` = legacy row, behaves as json.
    pub channel: Option<String>,
    /// Terminal rows only: `'waiting'` | `'pasting'`; `None` = not delivering.
    pub delivery_phase: Option<String>,
    /// `FailureKind::as_str` value of a failed row; `None` = legacy.
    pub failure_kind: Option<String>,
    /// Created with comments, which live on their threads (`sendId` = row id):
    /// if the send holds none any more, the row fails instead of going out bare.
    pub with_comments: bool,
    /// `'schedule'` (or `None`) | `'immediate'`.
    pub origin: Option<String>,
}

/// `POST /sessions/:id/viewed` response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionViewedResponse {
    pub ok: bool,
    pub last_viewed_at: String,
}

/// `POST /sessions/:id/undone` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUndoneResponse {
    pub ok: bool,
    pub session: Session,
}

/// Record of an agent that another agent spawned, kept after the child session
/// is deleted. Absent values are `null`, never omitted.
///
/// Who spawned it, when and where is fixed at creation (sessionId, spawnedBy, spawnedAt, createdNewWorktree,
/// projectId, vibeId, worktreeId). The other fields follow the live session until endedAt is set.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnRecord {
    pub session_id: String,
    /// The creator; never changes on detach / re-parent.
    pub spawned_by: String,
    /// ISO8601.
    pub spawned_at: String,
    pub name: Option<String>,
    pub name_source: Option<String>,
    pub mode_icon: Option<String>,
    pub cli: Option<String>,
    pub channel: Option<String>,
    pub is_main: bool,
    pub project_id: Option<String>,
    pub vibe_id: Option<String>,
    pub worktree_id: Option<String>,
    pub dir: Option<String>,
    pub worktree_name: Option<String>,
    pub branch: Option<String>,
    /// Replacement session after a reset / switch.
    pub superseded_by: Option<String>,
    pub created_new_worktree: bool,
    /// Set once the session row is gone. ISO8601.
    pub ended_at: Option<String>,
}

/// `GET /sessions/:id/spawns` response, `spawnedAt` ascending.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnsResponse {
    pub spawns: Vec<SpawnRecord>,
}
