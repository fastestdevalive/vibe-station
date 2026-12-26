//! Domain types — mirrors `daemon/src/types.ts`.
//! Wire shape is byte-identical to the TS definitions: every struct uses
//! `#[serde(rename_all = "camelCase")]`, every id newtype is
//! `#[serde(transparent)]`, and optional fields use `skip_serializing_if`.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

/// Opaque, wire-facing id newtypes. All serialize as the bare string.
macro_rules! id_newtype {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl From<String> for $name {
            fn from(s: String) -> Self {
                Self(s)
            }
        }
        impl From<&str> for $name {
            fn from(s: &str) -> Self {
                Self(s.to_string())
            }
        }
        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }
        impl std::fmt::Display for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

/// A CLI harness identifier (`agent-plugins/registry.ts` `CliId`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliId {
    Claude,
    Cursor,
    Opencode,
    Agy,
    Codex,
    Pi,
    Omp,
    Grok,
}

impl CliId {
    /// Every CLI, in registry order. Keep in step with the enum: adding a
    /// variant makes `as_str` fail to compile; add it here too.
    pub const ALL: [CliId; 8] = [
        CliId::Claude,
        CliId::Cursor,
        CliId::Opencode,
        CliId::Agy,
        CliId::Codex,
        CliId::Pi,
        CliId::Omp,
        CliId::Grok,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            CliId::Claude => "claude",
            CliId::Cursor => "cursor",
            CliId::Opencode => "opencode",
            CliId::Agy => "agy",
            CliId::Codex => "codex",
            CliId::Pi => "pi",
            CliId::Omp => "omp",
            CliId::Grok => "grok",
        }
    }
}

impl std::fmt::Display for CliId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Error returned when parsing an unrecognized CLI identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParseCliIdError;

impl std::fmt::Display for ParseCliIdError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("unknown cli identifier")
    }
}

impl std::error::Error for ParseCliIdError {}

impl std::str::FromStr for CliId {
    type Err = ParseCliIdError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "claude" => Ok(CliId::Claude),
            "cursor" => Ok(CliId::Cursor),
            "opencode" => Ok(CliId::Opencode),
            "agy" => Ok(CliId::Agy),
            "codex" => Ok(CliId::Codex),
            "pi" => Ok(CliId::Pi),
            "omp" => Ok(CliId::Omp),
            "grok" => Ok(CliId::Grok),
            _ => Err(ParseCliIdError),
        }
    }
}

id_newtype!(
    /// A session's opaque id.
    SessionId
);
id_newtype!(
    /// A worktree's opaque id.
    WorktreeId
);
id_newtype!(
    /// A project's opaque id.
    ProjectId
);
id_newtype!(
    /// A mode's opaque id.
    ModeId
);
id_newtype!(
    /// A queued chat turn's id.
    TurnId
);
id_newtype!(
    /// A WS connection's opaque id.
    ConnectionId
);

/// Agent-activity lifecycle axis. Mirrors `LifecycleState` in types.ts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleState {
    NotStarted,
    Working,
    Idle,
    WaitingForHuman,
    Done,
    Exited,
    Drafting,
}

/// Persisted `SessionLifecycle.reason` of the stale-needs-you demotion
/// (`waiting_for_human` -> `idle`). A free-text reason, not a state value.
/// One constant for every writer (`vst-lifecycle` tmux poller, `vst-agents`
/// Rich Chat) and the daemon sweeper that requests it.
pub const STALE_LIFECYCLE_REASON: &str = "stale";

/// A session's lifecycle sub-object.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLifecycle {
    pub state: LifecycleState,
    pub reason: Option<String>,
    /// ISO8601.
    pub last_transition_at: String,
}

/// Forge that produced a PR/MR status. Wire values are `github` / `gitlab`.
/// Absent on rows written before the field existed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForgeProvider {
    Github,
    Gitlab,
}

impl ForgeProvider {
    /// Every supported forge, in registry/display order.
    pub const ALL: [Self; 2] = [Self::Github, Self::Gitlab];

    /// Wire and DB value (equals the serde string).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Gitlab => "gitlab",
        }
    }

    /// Inverse of [`Self::as_str`]; unknown strings are `None`.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|forge| forge.as_str() == s)
    }

    /// Human-readable name used in messages and logs.
    #[must_use]
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Github => "GitHub",
            Self::Gitlab => "GitLab",
        }
    }
}

/// VCS-outcome axis for a session's branch — orthogonal to `LifecycleState`.
/// Mirrors `PrStatus` in types.ts.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrStatus {
    pub state: PrState,
    /// Present iff a PR exists (`state != "none"`).
    pub number: Option<i64>,
    /// Present iff a PR exists.
    pub url: Option<String>,
    /// ISO8601 — when this status was last checked.
    pub checked_at: String,
    /// Set on `no_credentials`/`error` results.
    pub error: Option<String>,
    /// Categorized error kind for PR status failures.
    pub error_kind: Option<PrErrorKind>,
    /// The branch `prPoller` queried the forge for (D20).
    pub pr_branch: Option<String>,
    /// ISO8601 — set when the shown value went stale (the poller failed
    /// transiently and kept the last-known value). Absent means fresh.
    #[serde(default)]
    pub stale_since: Option<String>,
    /// Forge that owns this status. Absent on older rows; the UI may then
    /// fall back to the request URL.
    #[serde(default)]
    pub provider: Option<ForgeProvider>,
}

/// The `state` discriminator of `PrStatus`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrState {
    None,
    Draft,
    Open,
    Merged,
    Closed,
}

/// Categorized error kind for PR status failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrErrorKind {
    NoCredentials,
    Auth,
    NotFound,
    Transient,
    /// The remote is not on a forge host this poller can query (e.g. a
    /// GitHub Enterprise host) — a permanent, visible state, never a transient
    /// retry.
    Unsupported,
}

/// `agent` | `terminal`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionType {
    Agent,
    Terminal,
}

/// How a session's `name` was set: `auto` = heuristic, `user` = explicit
/// rename, `agent` = set by the agent via `vst agent name`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionNameSource {
    Auto,
    User,
    Agent,
}

impl SessionNameSource {
    /// A name someone chose on purpose (the user, or the agent via
    /// `vst agent name`): never overwritten by a heuristic or a stale copy.
    #[must_use]
    pub fn is_explicit(self) -> bool {
        matches!(self, Self::User | Self::Agent)
    }
}

/// Execution channel for a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Tmux,
    Pty,
    Json,
}

/// Provider (CLI harness) that produced a normalized event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NormalizedEventProvider {
    Claude,
    Cursor,
    Opencode,
    Agy,
    Codex,
    Pi,
    Omp,
    Grok,
}

/// Provider-agnostic chat event kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NormalizedEventKind {
    SessionInit,
    User,
    Thinking,
    Text,
    ToolUse,
    ToolResult,
    Usage,
    Result,
    Error,
    Status,
    ModeUpdate,
    CommandsUpdate,
    MessageGenerated,
    SessionBreak,
    /// Harness task-lifecycle signal (claude: whitelisted raw SDK `task_*` message).
    /// Persisted + broadcast, never rendered; consumed only by the task registry.
    TaskSignal,
    /// A todo/plan snapshot from any harness (`plan_entries`; empty = cleared).
    /// Persisted + broadcast, never rendered as a row; see `crate::plan`.
    Plan,
    /// The divider card left by a Revert (`revert_card`). Never sent to the agent.
    Revert,
}

/// Whether a forked or reverted chat's memory is the harness's own copy, or
/// rebuilt from a transcript file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatMemory {
    Exact,
    Approximate,
}

/// Which part of a turn a Fork keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkInclude {
    /// Everything before the turn's user message.
    Before,
    /// The turn's reply too.
    Through,
}

/// What a `revert` event shows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertCard {
    pub revert_id: String,
    /// ISO8601 time of the message the chat was reverted to before.
    pub reverted_to: String,
    pub messages_removed: u32,
    pub files_reverted: u32,
    pub memory: ChatMemory,
}

/// What kind of session break a `session_break` event represents.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionBreakKind {
    Reset,
    Switch,
}

/// How much of the previous chat a reset/switch carries into the replacement.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CarryOver {
    /// Fully clear: no transcript copy, no break card. Wire value `"none"`
    /// (the variant name is `Nothing` for readability in Rust).
    #[default]
    #[serde(rename = "none")]
    Nothing,
    /// Carry the rows and a summary written by the old agent.
    Summary,
    /// Carry the rows and link a Markdown export of the old chat.
    Transcript,
    /// Carry the rows and keep the model's own context: the CLI's native
    /// session store was moved into the new account folder and the replacement
    /// resumes the same native chat id (no summary text). Wire value `"native"`.
    #[serde(rename = "native")]
    Native,
}

/// Token / cost usage numbers, normalized across harnesses.
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageInfo {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_create_tokens: i64,
    pub total_tokens: i64,
    /// When the harness reports the model's context window.
    pub context_window: Option<i64>,
    /// When the harness reports per-turn/cumulative cost.
    pub cost_usd: Option<f64>,
    pub model: String,
}

/// A file attached to a user message.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// uploadId
    pub id: String,
    /// sanitized filename
    pub name: String,
    /// absolute path under sessionDataDir (NOT the checkout)
    pub path: String,
    pub size: i64,
    pub mime: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MentionKind {
    File,
    Agent,
    Worktree,
    Project,
    /// Any kind this build does not know (e.g. written by a newer daemon, then
    /// rolled back). Never produced by us; lets stored history still load.
    /// `validate_mentions` rejects it on the send path.
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mention {
    pub kind: MentionKind,
    pub id: String,
    pub label: String,
}

/// Live text/attachments for a queued or held (editing) turn — the daemon's
/// source of truth while the turn hasn't run yet (its transcript event doesn't
/// exist until it does). Surfaced on `SessionMeta.queued_turns`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTurnMeta {
    pub turn_id: String,
    pub message: String,
    pub attachments: Option<Vec<Attachment>>,
    pub mentions: Option<Vec<Mention>>,
    /// The comments this turn carries.
    #[serde(default)]
    pub comments: Option<crate::comment_threads::SentComments>,
    /// The sender's `clientMessageId` for this turn, when it supplied one.
    #[serde(default)]
    pub client_message_id: Option<String>,
}

/// Normalized non-text content block (acp-normalize-superset, Gap 1).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedContentBlock {
    pub r#type: ContentBlockType,
    /// `type:"text"` only.
    pub text: Option<String>,
    /// `type:"image"|"audio"|"resource_link"`.
    pub mime_type: Option<String>,
    /// base64, `type:"image"|"audio"` only.
    pub data: Option<String>,
    /// `type:"resource_link"`, or `type:"resource"`'s nested `resource.uri`.
    pub uri: Option<String>,
    /// `type:"resource_link"` only.
    pub name: Option<String>,
}

/// Discriminator for `NormalizedContentBlock`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContentBlockType {
    Text,
    Image,
    Audio,
    Resource,
    ResourceLink,
}

/// A structured file-edit diff from a `ToolCallContent` entry (Gap 2).
///
/// A whole-file diff (some agents send the full `oldText`/`newText` for every
/// edit) is trimmed server-side by `vst-diff`'s `trim_tool_diffs` into ONE
/// `ToolDiff` per changed hunk; each carries the 1-based line numbers its slice
/// starts at. Absent starts mean "this diff is the whole file from line 1"
/// (new-file Write, small snippet, or an untrimmed row written by an older
/// daemon) — the UI is the only place that resolves that fallback.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDiff {
    /// absolute file path
    pub path: String,
    /// absent ⇒ new file
    pub old_text: Option<String>,
    pub new_text: String,
    /// 1-based line in the ORIGINAL old file where `old_text` starts; set only
    /// on a trimmed hunk (absent ⇒ 1).
    #[serde(default)]
    pub old_start: Option<u32>,
    /// 1-based line in the ORIGINAL new file where `new_text` starts; set only
    /// on a trimmed hunk (absent ⇒ 1).
    #[serde(default)]
    pub new_start: Option<u32>,
}

/// ACP `ToolKind` union, verbatim (Gap 4).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpToolKind {
    Read,
    Edit,
    Delete,
    Move,
    Search,
    Execute,
    Think,
    Fetch,
    SwitchMode,
    Other,
}

/// ACP `ToolCallStatus` (Gap 5).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

/// Which catalog a slash command came from. `None` = the CLI's own agent
/// commands; the client adds its own `"vibe-station"` group.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommandGroup {
    Skill,
    Agent,
}

/// A slash command / skill catalog entry.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub name: String,
    pub description: String,
    pub argument_hint: Option<String>,
    /// Set by the daemon (`skill`/`agent`); absent for CLI-native commands.
    pub group: Option<CommandGroup>,
}

/// `tool_call`/`tool_call_update.locations` (Gap 3).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolLocation {
    pub path: String,
    pub line: Option<i64>,
}

/// One normalized chat event — the single shape the UI renders and the
/// transcript persists. Mirrors `NormalizedEvent` in types.ts.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedEvent {
    pub id: String,
    pub session_id: String,
    /// ISO8601, stamped by the daemon.
    pub ts: String,
    pub provider: NormalizedEventProvider,
    pub kind: NormalizedEventKind,
    pub role: Option<Role>,
    /// user | text | thinking | error
    pub text: Option<String>,
    /// tool_use
    pub tool_name: Option<String>,
    /// tool_use | tool_result
    pub tool_id: Option<String>,
    /// tool_use
    pub tool_input: Option<serde_json::Value>,
    pub tool_result: Option<ToolResult>,
    /// usage | result
    pub usage: Option<UsageInfo>,
    pub model: Option<String>,
    /// set on user + every event of that turn
    pub turn_id: Option<String>,
    /// Durable, per-session monotonic storage cursor.
    pub log_seq: Option<i64>,
    /// on user events (echoed for replay)
    pub attachments: Option<Vec<Attachment>>,
    /// Mentions on user events (echoed for replay).
    pub mentions: Option<Vec<Mention>>,
    /// Marks a superseding `user` event (queue-edit).
    pub edited: Option<bool>,
    /// Marks a superseding `user` event (queue-cancel).
    pub cancelled: Option<bool>,
    /// Marks a row truncated by an edit-a-sent-message fork.
    pub superseded: Option<bool>,
    /// Harness chat/session id (Decision 10).
    pub agent_chat_id: Option<String>,
    /// Non-text content blocks (Gap 1).
    pub blocks: Option<Vec<NormalizedContentBlock>>,
    /// Structured file-edit diffs (Gap 2).
    pub tool_diffs: Option<Vec<ToolDiff>>,
    /// tool call locations (Gap 3).
    pub tool_locations: Option<Vec<ToolLocation>>,
    /// tool call kind, structural (Gap 4).
    pub tool_kind: Option<AcpToolKind>,
    /// ACP ToolCallStatus (Gap 5).
    pub tool_status: Option<ToolStatus>,
    /// mode_update only.
    pub mode_id: Option<String>,
    /// commands_update only.
    pub commands: Option<Vec<Command>>,
    /// message_generated only.
    pub subagent_id: Option<String>,
    /// message_generated only.
    pub subagent_name: Option<String>,
    /// message_generated only.
    pub subagent_state: Option<LifecycleState>,
    /// True for a silent notice-turn user event.
    pub silent: Option<bool>,
    /// session_break only: "reset" | "switch".
    pub break_kind: Option<SessionBreakKind>,
    /// session_break only: CLI of the session being replaced.
    pub from_provider: Option<String>,
    /// session_break only: CLI of the replacement session.
    pub to_provider: Option<String>,
    /// session_break only: how much history was carried (`summary`/`transcript`).
    pub carry_over: Option<CarryOver>,
    /// session_break only: display name of the mode being replaced.
    pub from_mode: Option<String>,
    /// session_break only: display name of the replacement mode.
    pub to_mode: Option<String>,
    /// session_break only: display name of the account being replaced.
    #[serde(default)]
    pub from_account: Option<String>,
    /// session_break only: display name of the replacement's account.
    #[serde(default)]
    pub to_account: Option<String>,
    /// Tool events only: the originating tool call id of the subagent
    /// (`Task`/`Agent`) this nested event ran under. Harness-specific
    /// (Claude: `_meta.claudeCode.parentToolUseId`); absent for top-level calls.
    pub parent_tool_use_id: Option<String>,
    /// task_signal only: harness-specific task lifecycle payload (claude: whitelisted raw SDK message).
    pub task_signal: Option<serde_json::Value>,
    /// plan only: the full entry list (`Some(vec![])` = cleared). `text` is
    /// `Plan updated · {done} of {total}`; `parent_tool_use_id` marks a subagent plan.
    #[serde(default)]
    pub plan_entries: Option<Vec<crate::plan::PlanEntryRecord>>,
    /// user only, read-only: the comments of a turn from before comment threads.
    #[serde(default)]
    pub review: Option<crate::review_legacy::ReviewRecord>,
    /// user only: the comments this turn carried (`None` on cancelled rows).
    #[serde(default)]
    pub comments: Option<crate::comment_threads::SentComments>,
    /// user only: the sender's `clientMessageId` for this turn (echo; absent
    /// when the sender supplied none).
    #[serde(default)]
    pub client_message_id: Option<String>,
    /// Permission card answer outcome (`Status` kind only).
    #[serde(default)]
    pub permission: Option<crate::PermissionOutcomeLine>,
    /// text only: the harness's own id of this assistant message.
    pub native_message_id: Option<String>,
    /// user only: the id of the running turn this message was steered into.
    pub steered_into: Option<String>,
    /// revert only.
    pub revert_card: Option<RevertCard>,
}

impl Default for NormalizedEvent {
    /// Convenience all-`None` constructor; the provider/kind are overwritten
    /// by callers (used by `vst-agents`' parser event builders). Purely
    /// additive — does not change the wire shape.
    fn default() -> Self {
        NormalizedEvent {
            id: String::new(),
            session_id: String::new(),
            ts: String::new(),
            provider: NormalizedEventProvider::Claude,
            kind: NormalizedEventKind::User,
            role: None,
            text: None,
            tool_name: None,
            tool_id: None,
            tool_input: None,
            tool_result: None,
            usage: None,
            model: None,
            turn_id: None,
            log_seq: None,
            attachments: None,
            mentions: None,
            edited: None,
            cancelled: None,
            superseded: None,
            agent_chat_id: None,
            blocks: None,
            tool_diffs: None,
            tool_locations: None,
            tool_kind: None,
            tool_status: None,
            mode_id: None,
            commands: None,
            subagent_id: None,
            subagent_name: None,
            subagent_state: None,
            silent: None,
            break_kind: None,
            from_provider: None,
            to_provider: None,
            carry_over: None,
            from_mode: None,
            to_mode: None,
            from_account: None,
            to_account: None,
            parent_tool_use_id: None,
            task_signal: None,
            plan_entries: None,
            review: None,
            comments: None,
            client_message_id: None,
            permission: None,
            native_message_id: None,
            steered_into: None,
            revert_card: None,
        }
    }
}

/// Kind of a background task shown in the task tray. `Monitor` is reserved:
/// the vendored adapter emits nothing detectable for it yet (plan K2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskKind {
    Command,
    Monitor,
    Subagent,
}

/// Lifecycle of a tracked background task. `Stale` = no end signal observed
/// (ended or unknown); never a fake `Done`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskState {
    Running,
    Done,
    Failed,
    Stopped,
    Stale,
}

/// Where a task's output comes from: a host file tail, the nested-event
/// ring of a subagent, or nothing readable.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskOutputKind {
    File,
    Events,
    None,
}

/// One background task as pushed in a `session:tasks` snapshot.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSummary {
    /// Command: background task id; Subagent: its `tool_use` id.
    pub id: String,
    /// Originating tool call id (dedupe only).
    pub tool_id: String,
    pub kind: TaskKind,
    /// Display label, at most 200 chars.
    pub label: String,
    pub state: TaskState,
    /// "Turn ended" | "Agent restarted" | "No end signal from the agent" | failure text.
    pub reason: Option<String>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub last_activity_at: Option<String>,
    pub output_kind: TaskOutputKind,
    pub output_rev: u64,
    /// `File` output only.
    pub output_path: Option<String>,
    pub can_stop: bool,
}

/// Body of `GET /api/sessions/:id/tasks/:taskId/output`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskOutput {
    /// Last <= 200 lines (lossy UTF-8) of a command's output file, or a
    /// subagent's nested-call lines (oldest first).
    pub lines: Vec<String>,
    /// Older output exists that was not returned.
    pub truncated: bool,
    /// Size of the output file in bytes (`File` only).
    pub total_bytes: Option<u64>,
    pub output_kind: TaskOutputKind,
    /// Host path of the output file (`File` only).
    pub path: Option<String>,
    /// Subagent only: the final message, once the subagent finished.
    pub final_text: Option<String>,
}

/// `user` | `assistant`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    User,
    Assistant,
}

/// `tool_result` payload.
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub content: Option<String>,
    pub is_error: Option<bool>,
}

/// Derived turn state driving the composer status indicator.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnState {
    Idle,
    Queued,
    Thinking,
    Responding,
    Tool,
    Error,
}

/// A pending scheduled send, surfaced in `SessionMeta`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledMessageMeta {
    pub id: String,
    pub message: String,
    pub attachments: Option<Vec<Attachment>>,
    pub fire_at: String, // ISO-8601 UTC
    /// `"json"` | `"tmux"`; absent = legacy row (behaves as json).
    #[serde(default)]
    pub channel: Option<String>,
    /// Where the row is in its life; absent from older daemons (= `scheduled`).
    #[serde(default)]
    pub phase: Option<ScheduledPhase>,
    /// Number of comments the row's send holds, when there are any.
    #[serde(default)]
    pub comment_count: Option<u32>,
    /// `"schedule"` | `"immediate"`; absent = `"schedule"`.
    #[serde(default)]
    pub origin: Option<String>,
}

/// Where a pending scheduled row is: waiting for its time, held by a terminal
/// delivery job until the agent is ready, or mid-paste.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledPhase {
    Scheduled,
    Waiting,
    Pasting,
}

/// A scheduled send that could not be delivered, surfaced in `SessionMeta` so
/// the UI can offer Retry / Dismiss instead of the message vanishing silently.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledFailedMeta {
    pub id: String,
    pub message: String,
    pub attachments: Option<Vec<Attachment>>,
    pub fire_at: String, // ISO-8601 UTC
    pub failure_reason: String,
    #[serde(default)]
    pub channel: Option<String>,
    /// `FailureKind::as_str` value; absent = legacy failure.
    #[serde(default)]
    pub failure_kind: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
    /// Number of comments the row's send holds (a failed row keeps them).
    #[serde(default)]
    pub comment_count: Option<u32>,
}

/// A terminal scheduled message that was pasted recently, shown briefly as
/// "pasted at 3:00 PM". Only terminal-pasted rows (no Rich Chat turn) appear.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledSentMeta {
    pub id: String,
    pub message: String,
    pub fire_at: String, // ISO-8601 UTC
    pub sent_at: String, // ISO-8601 UTC
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
}

/// Cross-harness session meta feeding the composer status bar.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub session_id: String,
    pub channel: Channel,
    pub mode_id: Option<String>,
    pub mode_name: Option<String>,
    pub cli: String,
    pub model: Option<String>,
    pub turn_state: TurnState,
    /// pending turns behind the active one
    pub queue_depth: i64,
    /// Runnable queued turnIds in FIFO order.
    pub queued_turn_ids: Vec<String>,
    /// turnIds withdrawn into the editing hold.
    pub editing_turn_ids: Vec<String>,
    /// Live text/attachments for each queued or held turn (turnId -> text lookup).
    pub queued_turns: Vec<QueuedTurnMeta>,
    pub usage: Option<UsageInfo>,
    /// Absolute working directory for the session.
    pub cwd: Option<String>,
    /// True when the connection supports mid-turn steering.
    pub can_steer: Option<bool>,
    /// Latest commands_update catalog (full-replace).
    pub commands: Option<Vec<Command>>,
    /// Active notice slot (pending or running).
    pub notice_slot: Option<NoticeSlot>,
    /// The currently active turn id, if any.
    pub active_turn_id: Option<String>,
    /// True when the user has explicitly overridden the mode's default model via
    /// the model switcher. When true the UI renders the mode label differently
    /// (e.g. "via <mode>") to signal that the active model no longer matches the
    /// mode's configured default.
    pub model_overridden: Option<bool>,
    /// Pending scheduled sends for this session (wall-clock deferred messages).
    pub scheduled_sends: Option<Vec<ScheduledMessageMeta>>,
    /// turnIds of messages that were fired from scheduled sends (for UI badge).
    pub scheduled_turn_ids: Option<Vec<String>>,
    /// Scheduled sends that failed to deliver (retry / dismiss in the UI).
    pub scheduled_failed: Option<Vec<ScheduledFailedMeta>>,
    /// Derived plan projection (`crate::plan::plan_projection`); `None` = no plan.
    #[serde(default)]
    pub plan: Option<crate::plan::SessionPlan>,
    /// What can be reverted; `None` = this daemon takes no file checkpoints.
    #[serde(default)]
    pub revert: Option<RevertMeta>,
    /// Whether this chat's memory is the harness's own.
    #[serde(default)]
    pub chat_memory: Option<ChatMemory>,
}

/// `SessionMeta.revert`.
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertMeta {
    /// Messages from this `logSeq` on can be reverted to; `None` = none can.
    pub from_seq: Option<i64>,
    /// Why older messages cannot.
    pub off_reason: Option<RevertOffReason>,
    /// The revert that can still be undone.
    pub undo_revert_id: Option<String>,
}

/// Why a message is too far back to revert to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevertOffReason {
    FolderTooLarge,
    GitMissing,
    TimedOut,
    Failed,
    Interrupted,
    /// The turn is older than file checkpoints, or was not run in Rich Chat.
    OlderChat,
}

impl From<crate::checkpoints::CheckpointOff> for RevertOffReason {
    fn from(off: crate::checkpoints::CheckpointOff) -> Self {
        use crate::checkpoints::CheckpointOff as Off;
        match off {
            Off::FolderTooLarge => Self::FolderTooLarge,
            Off::GitMissing => Self::GitMissing,
            Off::TimedOut => Self::TimedOut,
            Off::Failed => Self::Failed,
            Off::Interrupted => Self::Interrupted,
        }
    }
}

/// The `noticeSlot` sub-object of `SessionMeta`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeSlot {
    pub children: std::collections::BTreeMap<String, String>,
    pub running: bool,
}

/// Client-authored configuration for a `"drafting"` session.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftConfig {
    pub entry_point: DraftEntryPoint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vibe_id: Option<String>,
    pub mode_id: Option<String>,
    #[serde(default)]
    pub cli: Option<CliId>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub dir: Option<String>,
    pub channel: Option<Channel>,
    /// Whether `channel` was set by an explicit user choice (rather than a
    /// scaffold/autosave echo) — the web-ui reads this to decide whether the
    /// mode-follow effect may override the channel (plan Decision 5/B1).
    pub channel_explicit: Option<bool>,
    // worktree / global-with-worktree
    pub worktree_choice: Option<WorktreeChoice>,
    pub existing_worktree_id: Option<String>,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub use_tmux: Option<bool>,
    /// Account picked in the composer (id, label or `"system"`); the daemon
    /// resolves it at promotion and stamps `SessionRecord.account_id`.
    #[serde(default)]
    pub account_id: Option<String>,
    // global entry point
    pub use_worktree: Option<bool>,
    #[serde(default)]
    pub permission_choice: Option<crate::PermissionChoice>,
    #[serde(default)]
    pub space_id: Option<String>,
}

/// `DraftConfig.entryPoint`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftEntryPoint {
    Worktree,
    Direct,
    Tab,
    Global,
    Vibe,
}

/// `DraftConfig.worktreeChoice`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeChoice {
    New,
    Existing,
}

/// Owning home of a session: a registered project or a Vibe.
/// Serializes flattened into `SessionRecord` as `{"projectId": "..."}` or
/// `{"vibeId": "..."}`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum HomeId {
    #[serde(rename = "projectId")]
    Project(String),
    #[serde(rename = "vibeId")]
    Vibe(String),
}

impl HomeId {
    pub fn project_id(&self) -> Option<&str> {
        match self {
            HomeId::Project(id) => Some(id),
            HomeId::Vibe(_) => None,
        }
    }

    pub fn vibe_id(&self) -> Option<&str> {
        match self {
            HomeId::Vibe(id) => Some(id),
            HomeId::Project(_) => None,
        }
    }

    pub fn id(&self) -> &str {
        match self {
            HomeId::Project(id) | HomeId::Vibe(id) => id,
        }
    }

    /// Lock key for `ProjectMutex` / store per-home locks.
    /// Project ids never contain `:`, so `vibe:<id>` cannot collide.
    pub fn lock_key(&self) -> String {
        match self {
            HomeId::Project(id) => id.clone(),
            HomeId::Vibe(id) => format!("vibe:{id}"),
        }
    }

    /// Permission base id for `permissionLevels`: `Some(worktree_id)` for
    /// worktree sessions, `Some("vibe:<id>")` for Vibe chats, `None` for
    /// direct project sessions.
    #[must_use]
    pub fn permission_base_id(&self, worktree_id: Option<&str>) -> Option<String> {
        match self {
            HomeId::Project(_) => worktree_id.map(str::to_string),
            HomeId::Vibe(id) => Some(format!("vibe:{id}")),
        }
    }

    pub fn is_project(&self) -> bool {
        matches!(self, HomeId::Project(_))
    }

    pub fn is_vibe(&self) -> bool {
        matches!(self, HomeId::Vibe(_))
    }
}

/// A stored Vibe record, mirroring `ProjectRecord`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeRecord {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub folder: String,
    pub default_cli: CliId,
    pub default_mode_id: Option<String>,
    pub default_model: Option<String>,
    pub pinned_at: Option<String>,
    pub created_at: String,
    pub last_activity_at: Option<String>,
    #[serde(default)]
    pub chats: Vec<SessionRecord>,
}

/// Resolved home returned by `find_session` / `find_session_cached`.
#[derive(Clone, Debug, PartialEq)]
pub enum SessionHome {
    Project(ProjectRecord),
    Vibe(VibeRecord),
}

impl SessionHome {
    pub fn home_id(&self) -> HomeId {
        match self {
            SessionHome::Project(p) => HomeId::Project(p.id.clone()),
            SessionHome::Vibe(v) => HomeId::Vibe(v.id.clone()),
        }
    }

    pub fn id(&self) -> &str {
        match self {
            SessionHome::Project(p) => &p.id,
            SessionHome::Vibe(v) => &v.id,
        }
    }

    pub fn project(&self) -> Option<&ProjectRecord> {
        match self {
            SessionHome::Project(p) => Some(p),
            SessionHome::Vibe(_) => None,
        }
    }

    pub fn vibe(&self) -> Option<&VibeRecord> {
        match self {
            SessionHome::Vibe(v) => Some(v),
            SessionHome::Project(_) => None,
        }
    }

    pub fn into_project(self) -> Option<ProjectRecord> {
        match self {
            SessionHome::Project(p) => Some(p),
            SessionHome::Vibe(_) => None,
        }
    }

    pub fn into_vibe(self) -> Option<VibeRecord> {
        match self {
            SessionHome::Vibe(v) => Some(v),
            SessionHome::Project(_) => None,
        }
    }
}

/// A stored session record. Mirrors `SessionRecord` in types.ts.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    /// Worktree this session belongs to; absent for a direct session or Vibe chat.
    pub worktree_id: Option<String>,
    /// Owning home (project or Vibe) — always present.
    #[serde(flatten)]
    pub home: HomeId,
    /// True for the single main agent session of a worktree.
    pub is_main: bool,
    /// Fractional display-order rank within its scope.
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
    pub r#type: SessionType,
    pub mode_id: Option<String>,
    /// Icon key of the mode, snapshotted when the session was created so it
    /// survives the mode being edited or deleted.
    pub mode_icon: Option<String>,
    /// The account this session runs under; `None` = the CLI's System login.
    /// Stamped at creation/promotion and persisted in `sessions.accountId`.
    #[serde(default)]
    pub account_id: Option<String>,
    /// User-facing display name.
    pub name: Option<String>,
    /// How `name` was set.
    pub name_source: Option<SessionNameSource>,
    pub tmux_name: String,
    pub use_tmux: bool,
    /// Execution channel.
    pub channel: Option<Channel>,
    pub lifecycle: SessionLifecycle,
    pub transcript_ref: Option<TranscriptRef>,
    /// Identity #1 of two — the NATIVE chat id.
    pub agent_chat_id: Option<String>,
    /// Identity #2 of two — the ACP session id (Option B only).
    pub acp_session_id: Option<String>,
    /// Per-session model override (JSON channel).
    pub model_override: Option<String>,
    /// ISO8601.
    pub pinned_at: Option<String>,
    /// The user's original create-dialog task prompt.
    pub initial_prompt: Option<String>,
    /// Raw draft prompt while in `"drafting"` state.
    pub draft_prompt: Option<String>,
    /// JSON-encoded `DraftConfig` while in `"drafting"` state.
    pub draft_config: Option<DraftConfig>,
    /// ISO8601 — set when retired by reset.
    pub archived_at: Option<String>,
    /// Handoff summary for a retired session.
    pub handoff_summary: Option<String>,
    /// What the reset/switch that retired this session carried into its
    /// replacement. Written in the same locked mutation as `handoff_summary` /
    /// `superseded_by`; absent on records archived before it was recorded.
    #[serde(default)]
    pub carry_over: Option<CarryOver>,
    /// SessionId this session was spawned from.
    pub parent_session_id: Option<String>,
    /// Replacement session's id after a reset.
    pub superseded_by: Option<String>,
    /// VCS status for this session's branch, written only by `prPoller`.
    pub pr: Option<PrStatus>,
    /// ISO8601 — last time the session did something visible. Written only by
    /// `vst-activity`'s `ActivityTracker`.
    #[serde(default)]
    pub last_activity_at: Option<String>,
    /// First plain-text line of the Rich Chat agent's latest message (at most
    /// 200 chars; `""` = cleared). The agent's own reply text: sent only to
    /// authenticated clients, never logged. Same writer.
    #[serde(default)]
    pub last_line: Option<String>,
    /// Tool call the Rich Chat agent most recently made. Same writer.
    #[serde(default)]
    pub last_tool: Option<crate::activity::ToolActivity>,
    /// Scope-relative working directory (`""` = scope root; Vibe chats always `""`).
    #[serde(default)]
    pub dir: String,
    /// Harness identifier (`None` for terminals, blank drafts, or legacy rows).
    #[serde(default)]
    pub cli: Option<CliId>,
    /// ISO8601 — last time an agent turn ended (written by `vst-activity`).
    #[serde(default)]
    pub last_turn_ended_at: Option<String>,
    /// ISO8601 — last time the user viewed this session.
    #[serde(default)]
    pub last_viewed_at: Option<String>,
}

impl SessionRecord {
    /// Replace this record with `src` (a spawn job's clone taken before the
    /// spawn awaited), but keep a name the agent set meanwhile via
    /// `vst agent name` or the user set meanwhile — the clone still carries the
    /// placeholder.
    pub fn overwrite_preserving_explicit_name(&mut self, src: SessionRecord) {
        let kept = self
            .name_source
            .is_some_and(SessionNameSource::is_explicit)
            .then(|| (self.name.take(), self.name_source));
        *self = src;
        if let Some((name, source)) = kept {
            self.name = name;
            self.name_source = source;
        }
    }
}

/// Shared `STATUS-INDICATORS.md` / `bucketForRollup` "Needs you" check for a
/// session record.
///
/// Counts active, non-archived, non-superseded agent sessions that are either
/// awaiting approval or `waiting_for_human` without an `open`/`merged` PR.
#[must_use]
pub fn session_needs_you(session: &SessionRecord) -> bool {
    if session.r#type != SessionType::Agent
        || session.superseded_by.is_some()
        || session.archived_at.is_some()
    {
        return false;
    }
    let state = session.lifecycle.state;
    if matches!(state, LifecycleState::Done | LifecycleState::Exited) {
        return false;
    }
    let needs_approval = state == LifecycleState::WaitingForHuman
        && session.lifecycle.reason.as_deref() == Some("approval");
    if needs_approval {
        return true;
    }
    if matches!(
        state,
        LifecycleState::Working | LifecycleState::NotStarted | LifecycleState::Drafting
    ) {
        return false;
    }
    if session
        .pr
        .as_ref()
        .is_some_and(|p| matches!(p.state, PrState::Open | PrState::Merged))
    {
        return false;
    }
    state == LifecycleState::WaitingForHuman
}

/// Transcript reference.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptRef {
    pub kind: TranscriptKind,
    pub path: Option<String>,
}

/// `TranscriptRef.kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TranscriptKind {
    ClaudeJsonl,
    OpencodeSession,
    VstJson,
    None,
}

/// A stored worktree record. Mirrors `WorktreeRecord` in types.ts.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRecord {
    pub id: String,
    /// Cosmetic display name.
    pub name: Option<String>,
    /// How `name` was set (`auto` placeholder, `user` rename, `agent` via
    /// `vst worktree name`). `None` = written before this field existed; see
    /// [`WorktreeRecord::name_state`] for how that case is derived.
    #[serde(default)]
    pub name_source: Option<SessionNameSource>,
    pub branch: String,
    /// True when `branch` was auto-generated as a `wip/<wtId>` placeholder.
    pub branch_is_placeholder: Option<bool>,
    pub base_branch: String,
    pub base_sha: String,
    /// ISO8601.
    pub created_at: String,
    /// ISO8601.
    pub pinned_at: Option<String>,
    /// ISO8601.
    pub hidden_at: Option<String>,
    /// Fractional display-order rank among a project's worktrees.
    #[serde(with = "crate::serde_ext::compact_f64")]
    pub sort_order: f64,
    /// Monotonic counter for default terminal names.
    pub terminal_seq: Option<i64>,
    /// Monotonic high-water counter for agent slots.
    pub agent_seq: Option<i64>,
    /// Whether code navigation (LSP) is enabled.
    pub lsp_enabled: Option<bool>,
    pub sessions: Vec<SessionRecord>,
    /// Durable set of currently-open file paths, relative to the worktree root.
    pub open_files: Vec<String>,
}

/// Whether a worktree's name may still be replaced by its main agent
/// (`vst worktree name`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorktreeNameState {
    /// No name yet, or still the create-time placeholder.
    Auto,
    /// The user named it (create dialog or rename): never overwritten.
    UserNamed,
    /// An agent already named it.
    AgentNamed,
}

impl WorktreeRecord {
    /// Resolve how this worktree's name was set.
    ///
    /// `name_source` decides when present. A record written before that field
    /// existed (`None`) is derived from its main session, whose name was the
    /// same placeholder at create:
    /// - no name → `Auto`;
    /// - name == the main session's name, session still `auto`/unset → `Auto`;
    /// - name == the main session's name, session `agent`-named → `AgentNamed`
    ///   (the earlier combined `vst agent name` renamed both);
    /// - anything else → `UserNamed` (the safe side: never clobber).
    #[must_use]
    pub fn name_state(&self) -> WorktreeNameState {
        match self.name_source {
            Some(SessionNameSource::Auto) => return WorktreeNameState::Auto,
            Some(SessionNameSource::User) => return WorktreeNameState::UserNamed,
            Some(SessionNameSource::Agent) => return WorktreeNameState::AgentNamed,
            None => {}
        }
        if self.name.is_none() {
            return WorktreeNameState::Auto;
        }
        let Some(main) = self.sessions.iter().find(|s| s.is_main) else {
            return WorktreeNameState::UserNamed;
        };
        if main.name != self.name {
            return WorktreeNameState::UserNamed;
        }
        match main.name_source {
            None | Some(SessionNameSource::Auto) => WorktreeNameState::Auto,
            Some(SessionNameSource::Agent) => WorktreeNameState::AgentNamed,
            Some(SessionNameSource::User) => WorktreeNameState::UserNamed,
        }
    }

    /// True while the main agent may still name this worktree.
    #[must_use]
    pub fn is_auto_named(&self) -> bool {
        self.name_state() == WorktreeNameState::Auto
    }
}

/// Identifies which client minted a token.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenScope {
    Cli,
    Tauri,
    Browser,
    Mobile,
}

/// Payload embedded in every vst token.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenPayload {
    pub iat: i64,
    pub scope: TokenScope,
    /// browser only — unix ms at which the token expires
    pub exp: Option<i64>,
    /// browser only — authState.browserEpoch at mint time
    pub epoch: Option<i64>,
}

/// Result of verifying a token.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum VerifyResult {
    Ok { payload: TokenPayload },
    Err { reason: VerifyErrorReason },
}

/// `VerifyResult` error reason.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerifyErrorReason {
    InvalidSignature,
    Expired,
    EpochMismatch,
    Malformed,
    Revoked,
}

/// A stored project record. Mirrors `ProjectRecord` in types.ts.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub id: String,
    pub absolute_path: String,
    pub prefix: String,
    /// Whether this project is a git repository.
    pub is_git: bool,
    /// Default branch for git projects.
    pub default_branch: Option<String>,
    /// ISO8601.
    pub created_at: String,
    /// When true, hidden from sidebar/dashboard.
    pub hidden: Option<bool>,
    /// Direct (no-worktree) sessions.
    pub direct_sessions: Vec<SessionRecord>,
    /// Monotonic counter for direct session slots.
    pub direct_session_seq: Option<i64>,
    pub worktrees: Vec<WorktreeRecord>,
    /// Monotonic high-water mark for worktree numbers.
    pub next_worktree_num: Option<i64>,
    /// Whether code navigation (LSP) is enabled.
    pub lsp_enabled: Option<bool>,
    /// Durable set of currently-open file paths, relative to the project root.
    pub open_files: Vec<String>,
    /// Custom project icon (`file:<path>`, relative to project root).
    #[serde(default)]
    pub icon: Option<String>,
    /// Placeholder icon key when no `icon` is set.
    #[serde(default)]
    pub icon_placeholder: Option<String>,
    /// ISO8601 — set when the project is pinned.
    #[serde(default)]
    pub pinned_at: Option<String>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// A pre-existing `SessionRecord` JSON (copied from the shape
    /// `vst-store/tests/project_store.rs` writes) without any account field.
    const LEGACY_SESSION: &str = r#"{
        "id": "vs-1-a-1",
        "worktreeId": "vs-1",
        "projectId": "vibe-station",
        "isMain": true,
        "sortOrder": 0,
        "type": "agent",
        "modeId": "m1",
        "tmuxName": "vs-1-a-1-pane",
        "useTmux": true,
        "lifecycle": {
            "state": "idle",
            "lastTransitionAt": "2024-01-01T00:00:00.000Z"
        },
        "lastActivityAt": "2024-01-01T00:05:00.000Z"
    }"#;

    #[test]
    fn session_record_without_account_id_deserializes() {
        let record: SessionRecord = serde_json::from_str(LEGACY_SESSION).unwrap();
        assert_eq!(record.account_id, None, "absent = System login");
        let wire = serde_json::to_value(&record).unwrap();
        assert!(
            wire.get("accountId").is_none(),
            "None must stay omitted (`skip_serializing_none`)"
        );
        let mut with_account = record.clone();
        with_account.account_id = Some("acc_1a2b3c4d".into());
        assert_eq!(
            serde_json::to_value(&with_account).unwrap()["accountId"],
            json!("acc_1a2b3c4d")
        );
    }

    #[test]
    fn carry_over_native_serde() {
        assert_eq!(
            serde_json::to_value(CarryOver::Native).unwrap(),
            json!("native")
        );
        assert_eq!(
            serde_json::from_value::<CarryOver>(json!("native")).unwrap(),
            CarryOver::Native
        );
        assert_eq!(
            serde_json::to_value(CarryOver::Nothing).unwrap(),
            json!("none")
        );
        assert_eq!(
            serde_json::to_value(CarryOver::Summary).unwrap(),
            json!("summary")
        );
        assert_eq!(
            serde_json::to_value(CarryOver::Transcript).unwrap(),
            json!("transcript")
        );
        assert_eq!(CarryOver::default(), CarryOver::Nothing);
    }

    fn legacy_session(name: &str, source: Option<SessionNameSource>) -> SessionRecord {
        let mut r: SessionRecord = serde_json::from_str(LEGACY_SESSION).unwrap();
        r.name = Some(name.into());
        r.name_source = source;
        r
    }

    #[test]
    fn overwrite_preserving_explicit_name_keeps_explicit_names() {
        // User-named target keeps its name even when the stale clone differs.
        let mut user = legacy_session("User chosen name", Some(SessionNameSource::User));
        let stale = legacy_session("placeholder words", Some(SessionNameSource::Auto));
        user.overwrite_preserving_explicit_name(stale);
        assert_eq!(user.name.as_deref(), Some("User chosen name"));
        assert_eq!(user.name_source, Some(SessionNameSource::User));

        // Agent-named target keeps its name too.
        let mut agent = legacy_session("Agent picked title", Some(SessionNameSource::Agent));
        let stale = legacy_session("placeholder words", Some(SessionNameSource::Auto));
        agent.overwrite_preserving_explicit_name(stale);
        assert_eq!(agent.name.as_deref(), Some("Agent picked title"));
        assert_eq!(agent.name_source, Some(SessionNameSource::Agent));
    }

    #[test]
    fn overwrite_preserving_explicit_name_takes_src_for_placeholder() {
        // Auto placeholder target is overwritten by the clone.
        let mut auto = legacy_session("placeholder words", Some(SessionNameSource::Auto));
        let src = legacy_session("resumed name", Some(SessionNameSource::User));
        auto.overwrite_preserving_explicit_name(src);
        assert_eq!(auto.name.as_deref(), Some("resumed name"));
        assert_eq!(auto.name_source, Some(SessionNameSource::User));

        // No source at all is likewise overwritten.
        let mut none = legacy_session("placeholder words", None);
        let src = legacy_session("resumed name", None);
        none.overwrite_preserving_explicit_name(src);
        assert_eq!(none.name.as_deref(), Some("resumed name"));
    }
}

#[cfg(test)]
mod forge_provider_tests {
    use super::ForgeProvider;

    #[test]
    fn all_lists_every_variant() {
        // Exhaustive: a new variant does not compile until it is chained here.
        let next = |forge| match forge {
            ForgeProvider::Github => Some(ForgeProvider::Gitlab),
            ForgeProvider::Gitlab => None,
        };
        let chain: Vec<_> =
            std::iter::successors(Some(ForgeProvider::Github), |&forge| next(forge)).collect();
        assert_eq!(chain, ForgeProvider::ALL);
    }

    #[test]
    fn as_str_matches_serde_and_parse_round_trips() {
        for forge in ForgeProvider::ALL {
            let wire = serde_json::to_value(forge).expect("serialize");
            assert_eq!(wire, serde_json::Value::String(forge.as_str().into()));
            assert_eq!(ForgeProvider::parse(forge.as_str()), Some(forge));
        }
        assert_eq!(ForgeProvider::parse("bitbucket"), None);
    }
}
