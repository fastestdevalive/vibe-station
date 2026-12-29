//! WebSocket protocol — mirrors `daemon/src/ws/protocol.ts`.
//! `ClientMessage` and `ServerMessage` are tagged unions on `type` that
//! reproduce the zod `discriminatedUnion("type", ...)` shapes byte-identically.
//!
//! Note: for internally-tagged enums serde does NOT inherit `rename_all` from
//! the enum level for variant *fields*, so each field-bearing variant carries
//! its own `#[serde(rename_all = "camelCase")]`.

use serde::{Deserialize, Serialize};

use crate::domain::{Channel, LifecycleState, NormalizedEvent, PrStatus, SessionMeta};
use crate::limits::LimitsSnapshot;
use crate::rest::mcp::McpStatus;
use crate::rest::settings::{FileScrollMap, MarkdownStyle};
use crate::rest::update::UpdateStatus;

/// Client-to-server message. Tagged on `type`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ClientMessage {
    #[serde(rename = "subscribe")]
    Subscribe {
        #[serde(rename = "sessionIds")]
        session_ids: Vec<String>,
    },
    #[serde(rename = "unsubscribe")]
    Unsubscribe {
        #[serde(rename = "sessionIds")]
        session_ids: Vec<String>,
    },
    #[serde(rename = "session:open", rename_all = "camelCase")]
    SessionOpen {
        session_id: String,
        cols: i64,
        rows: i64,
    },
    #[serde(rename = "session:input", rename_all = "camelCase")]
    SessionInput { session_id: String, data: String },
    #[serde(rename = "session:resize", rename_all = "camelCase")]
    SessionResize {
        session_id: String,
        cols: i64,
        rows: i64,
    },
    #[serde(rename = "session:close", rename_all = "camelCase")]
    SessionClose { session_id: String },
    #[serde(rename = "file:watch", rename_all = "camelCase")]
    FileWatch {
        worktree_id: String,
        path: String,
        #[serde(default)]
        scope: WatchScope,
    },
    #[serde(rename = "file:unwatch", rename_all = "camelCase")]
    FileUnwatch {
        worktree_id: String,
        path: String,
        #[serde(default)]
        scope: WatchScope,
    },
    #[serde(rename = "tree:watch", rename_all = "camelCase")]
    TreeWatch {
        worktree_id: String,
        path: Option<String>,
        #[serde(default)]
        scope: WatchScope,
    },
    #[serde(rename = "tree:unwatch", rename_all = "camelCase")]
    TreeUnwatch {
        worktree_id: String,
        path: Option<String>,
        #[serde(default)]
        scope: WatchScope,
    },
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "chat:open", rename_all = "camelCase")]
    ChatOpen {
        session_id: String,
        since_seq: Option<i64>,
    },
    #[serde(rename = "chat:close", rename_all = "camelCase")]
    ChatClose { session_id: String },
    #[serde(rename = "debug:log")]
    DebugLog {
        entries: Vec<serde_json::Map<String, serde_json::Value>>,
    },
    /// Register / clear the in-app browser pane a connection has focused.
    #[serde(rename = "browser:pane-focus", rename_all = "camelCase")]
    BrowserPaneFocus {
        target_id: String,
        scope_kind: crate::artifacts::ScopeKind,
        scope_id: String,
        active: bool,
        /// Only refresh the target's idle timer; focus is unchanged.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        keepalive: bool,
    },
}

/// Focus update delivered to the `BrowserFocusHook` on `DispatchContext`.
/// `target_id.is_empty() && !active` clears every focus entry of the connection
/// (used on WS disconnect).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserFocusUpdate {
    pub target_id: String,
    pub scope_kind: crate::artifacts::ScopeKind,
    pub scope_id: String,
    pub active: bool,
    pub keepalive: bool,
}

impl BrowserFocusUpdate {
    pub fn clear_connection() -> Self {
        Self {
            target_id: String::new(),
            scope_kind: crate::artifacts::ScopeKind::Worktree,
            scope_id: String::new(),
            active: false,
            keepalive: false,
        }
    }
}

/// Server-to-client message. Tagged on `type`.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ServerMessage {
    #[serde(rename = "session:created", rename_all = "camelCase")]
    SessionCreated {
        session_id: String,
        worktree_id: Option<String>,
        project_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        vibe_id: Option<String>,
        session_type: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        snapshot: Option<SessionCreatedSnapshot>,
        /// Present (as JSON null) even when unset, so the client can tell
        /// "this daemon supports the field" from "old daemon, absent".
        parent_session_id: Option<String>,
    },
    #[serde(rename = "session:state", rename_all = "camelCase")]
    SessionState {
        session_id: String,
        state: LifecycleState,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "session:activity", rename_all = "camelCase")]
    SessionActivity {
        session_id: String,
        last_activity_at: String,
        /// First line of the agent's latest message: absent = unchanged,
        /// `""` = cleared. Never logged.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_line: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_tool: Option<crate::activity::ToolActivity>,
        /// Present when an agent turn just ended (bypasses the 5 s throttle).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_turn_ended_at: Option<String>,
    },
    #[serde(rename = "session:viewed", rename_all = "camelCase")]
    SessionViewed {
        session_id: String,
        last_viewed_at: String,
    },
    #[serde(rename = "session:opened", rename_all = "camelCase")]
    SessionOpened { session_id: String },
    #[serde(rename = "session:output", rename_all = "camelCase")]
    SessionOutput { session_id: String, chunk: String },
    #[serde(rename = "session:exited", rename_all = "camelCase")]
    SessionExited {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        exit_code: Option<i64>,
    },
    #[serde(rename = "session:resumed", rename_all = "camelCase")]
    SessionResumed {
        session_id: String,
        restored_from_history: bool,
    },
    #[serde(rename = "session:deleted", rename_all = "camelCase")]
    SessionDeleted { session_id: String },
    #[serde(rename = "session:updated", rename_all = "camelCase")]
    SessionUpdated {
        session_id: String,
        /// Tri-state: `None` = no change (key omitted), `Some(Some(ts))` =
        /// pinned, `Some(None)` = cleared (serializes `"pinnedAt": null`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pinned_at: Option<Option<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        channel: Option<Channel>,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        archived_at: Option<String>,
        #[serde(
            skip_serializing_if = "Option::is_none",
            with = "crate::serde_ext::compact_f64_opt"
        )]
        sort_order: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pr: Option<PrStatus>,
        #[serde(skip_serializing_if = "Option::is_none")]
        superseded_by: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        is_main: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_session_id: Option<Option<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        draft_prompt: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        draft_config: Option<serde_json::Value>,
        /// Tri-state: `None` = no change (key omitted), `Some(Some(id))` =
        /// updated mode, `Some(None)` = cleared (serializes `"modeId": null`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode_id: Option<Option<String>>,
        /// Tri-state: `None` = no change (key omitted), `Some(Some(icon))` =
        /// updated icon, `Some(None)` = cleared (serializes `"modeIcon": null`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode_icon: Option<Option<String>>,
    },
    #[serde(rename = "session:error", rename_all = "camelCase")]
    SessionError {
        session_id: String,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<SessionErrorReason>,
    },
    #[serde(rename = "file:open", rename_all = "camelCase")]
    FileOpen { worktree_id: String, path: String },
    #[serde(rename = "file:changed", rename_all = "camelCase")]
    FileChanged { worktree_id: String, path: String },
    #[serde(rename = "file:deleted", rename_all = "camelCase")]
    FileDeleted { worktree_id: String, path: String },
    #[serde(rename = "tree:changed", rename_all = "camelCase")]
    TreeChanged {
        worktree_id: String,
        path: String,
        kind: TreeChangeKind,
        #[serde(skip_serializing_if = "Option::is_none")]
        from: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        to: Option<String>,
    },
    #[serde(rename = "project:created")]
    ProjectCreated {
        project: serde_json::Map<String, serde_json::Value>,
    },
    #[serde(rename = "project:deleted", rename_all = "camelCase")]
    ProjectDeleted { project_id: String },
    #[serde(rename = "project:updated")]
    ProjectUpdated {
        project: serde_json::Map<String, serde_json::Value>,
    },
    #[serde(rename = "worktree:created")]
    WorktreeCreated {
        worktree: serde_json::Map<String, serde_json::Value>,
    },
    #[serde(rename = "worktree:deleted", rename_all = "camelCase")]
    WorktreeDeleted { worktree_id: String },
    #[serde(rename = "worktree:updated")]
    WorktreeUpdated {
        worktree: serde_json::Map<String, serde_json::Value>,
    },
    #[serde(rename = "session:permissions")]
    SessionPermissions(crate::SessionPermissions),
    /// One worktree's cached diffstat changed — see
    /// `ServerEvent::WorktreeDiffStat`. Client keeps the higher `rev`.
    #[serde(rename = "worktree:diffstat", rename_all = "camelCase")]
    WorktreeDiffStat {
        worktree_id: String,
        insertions: u64,
        deletions: u64,
        state: crate::rest::worktrees::DiffStatState,
        rev: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        hint: Option<String>,
    },
    /// Worktree head/base moved — see `ServerEvent::WorktreeHead`.
    #[serde(rename = "worktree:head", rename_all = "camelCase")]
    WorktreeHead {
        worktree_id: String,
        head_sha: Option<String>,
        base_sha: Option<String>,
        rev: u64,
    },
    #[serde(rename = "orderedList:updated", rename_all = "camelCase")]
    OrderedListUpdated {
        scope_key: String,
        item_ids: Vec<String>,
        updated_at: String,
    },
    #[serde(rename = "folder:changed", rename_all = "camelCase")]
    FolderChanged {
        folder: crate::rest::folders::Folder,
    },
    #[serde(rename = "base:layout", rename_all = "camelCase")]
    BaseLayout {
        base_kind: crate::rest::layouts::BaseKind,
        base_id: String,
        dir: String,
        rev: i64,
        client_id: String,
    },
    #[serde(rename = "mode:created")]
    ModeCreated {
        mode: serde_json::Map<String, serde_json::Value>,
    },
    #[serde(rename = "mode:updated")]
    ModeUpdated {
        mode: serde_json::Map<String, serde_json::Value>,
    },
    #[serde(rename = "mode:deleted", rename_all = "camelCase")]
    ModeDeleted { mode_id: String },
    /// The user's theme / markdown style changed. Narrow payload — never the
    /// full `Settings` struct (which carries `cliToken`/`tauriToken`).
    ///
    /// `markdown_style` deliberately has NO `skip_serializing_if`: the client
    /// (`useMarkdownStyle.ts`'s `boot()`) distinguishes "field present" (a
    /// real value, including a `null` reset echo) from "field absent" (a
    /// theme-only change that didn't touch markdown_style) via `"markdownStyle"
    /// in ev`. Skipping serialization on `None` would omit the field on a
    /// reset exactly the same way as an unrelated theme-only change, so a
    /// "Reset to theme" commit's own echo — and any other open tab's live
    /// sync — would silently fail to clear the override. `theme_id` keeps
    /// `skip_serializing_if` since it's always `Some` in practice (the
    /// config always has a themeId after first boot) and has no reset case.
    #[serde(rename = "settings:updated", rename_all = "camelCase")]
    SettingsThemeUpdated {
        #[serde(skip_serializing_if = "Option::is_none")]
        theme_id: Option<String>,
        markdown_style: Option<MarkdownStyle>,
        #[serde(skip_serializing_if = "Option::is_none")]
        file_scroll_map: Option<FileScrollMap>,
        #[serde(skip_serializing_if = "Option::is_none")]
        compact_tool_blocks: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enter_is_send_now: Option<bool>,
    },
    #[serde(rename = "oobe:state-updated", rename_all = "camelCase")]
    OobeStateUpdated { completed: bool },
    #[serde(rename = "limits:updated", rename_all = "camelCase")]
    LimitsUpdated { limits: LimitsSnapshot },
    #[serde(rename = "update:available", rename_all = "camelCase")]
    UpdateAvailable { status: UpdateStatus },
    #[serde(rename = "update:progress", rename_all = "camelCase")]
    UpdateProgress { status: UpdateStatus },
    #[serde(rename = "update:installed", rename_all = "camelCase")]
    UpdateInstalled { status: UpdateStatus },
    #[serde(rename = "update:changed", rename_all = "camelCase")]
    UpdateChanged { status: UpdateStatus },
    #[serde(rename = "daemon:restarting")]
    DaemonRestarting,
    #[serde(rename = "chat:replay", rename_all = "camelCase")]
    ChatReplay {
        session_id: String,
        events: Vec<NormalizedEvent>,
        #[serde(skip_serializing_if = "Option::is_none")]
        oldest_seq: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        has_more: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        next_seq: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        turns_before: Option<i64>,
    },
    #[serde(rename = "session:message", rename_all = "camelCase")]
    SessionMessage {
        session_id: String,
        event: Box<NormalizedEvent>,
    },
    #[serde(rename = "session:meta", rename_all = "camelCase")]
    SessionMetaEvent {
        session_id: String,
        meta: Box<SessionMeta>,
    },
    /// Scheduled-send state only (pending / failed / sent-turn ids), each
    /// authoritative — see `ServerEvent::SessionScheduledChanged`.
    #[serde(rename = "session:scheduled", rename_all = "camelCase")]
    SessionScheduled {
        session_id: String,
        scheduled_sends: Vec<crate::domain::ScheduledMessageMeta>,
        scheduled_failed: Vec<crate::domain::ScheduledFailedMeta>,
        scheduled_turn_ids: Vec<String>,
        /// Recently pasted terminal rows; absent = keep what you have.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scheduled_sent: Option<Vec<crate::domain::ScheduledSentMeta>>,
    },
    /// Background-task snapshot for a session — see
    /// `ServerEvent::SessionTasksChanged`. Client drops `rev <=` current.
    #[serde(rename = "session:tasks", rename_all = "camelCase")]
    SessionTasks {
        session_id: String,
        rev: u64,
        tasks: Vec<crate::domain::TaskSummary>,
    },
    /// A scope's draft text changed — see `ServerEvent::DraftTextChanged`.
    /// Client keeps the higher `revision` and ignores its own `clientId`.
    #[serde(rename = "draft-text:changed", rename_all = "camelCase")]
    DraftText {
        scope: String,
        text: String,
        revision: u64,
        updated_at: String,
        client_id: Option<String>,
    },
    /// Shared dashboard grouping changed — see `ServerEvent::DashboardGroupingChanged`.
    #[serde(rename = "dashboard-grouping:changed", rename_all = "camelCase")]
    DashboardGrouping {
        grouping: crate::dashboard_grouping::DashboardGrouping,
        revision: u64,
        updated_at: String,
        client_id: Option<String>,
    },
    /// Shared dashboard layout changed — see `ServerEvent::DashboardLayoutChanged`.
    #[serde(rename = "dashboard-layout:changed", rename_all = "camelCase")]
    DashboardLayout {
        expanded_worktrees: Vec<String>,
        hidden_direct_agent_projects: Vec<String>,
        hide_direct_agents_on_home: bool,
        revision: u64,
        updated_at: String,
        client_id: Option<String>,
    },
    /// Revert or Undo changed which rows a chat has — see
    /// `ServerEvent::SessionHistoryChanged`.
    #[serde(rename = "session:history_changed", rename_all = "camelCase")]
    SessionHistoryChanged {
        session_id: String,
        removed_turn_ids: Vec<String>,
        /// Rows came back: load the chat again.
        reload: bool,
    },
    #[serde(rename = "remote:connected", rename_all = "camelCase")]
    RemoteConnected { session: RemoteSession },
    #[serde(rename = "remote:disconnected", rename_all = "camelCase")]
    RemoteDisconnected { token_id: String, connections: i64 },
    /// The device list changed.
    #[serde(rename = "devices:changed")]
    DevicesChanged { list: crate::devices::DeviceList },
    /// The daemon's machine identity changed.
    #[serde(rename = "machine:updated", rename_all = "camelCase")]
    MachineUpdated { machine: crate::machine::Machine },
    /// A paired device's identity changed. Carries the full identity: an
    /// omitted field means the row no longer has that value.
    #[serde(rename = "auth:session_updated", rename_all = "camelCase")]
    AuthSessionUpdated {
        token_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client: Option<crate::machine::ClientInfo>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_name: Option<String>,
    },
    #[serde(rename = "navigate", rename_all = "camelCase")]
    Navigate {
        #[serde(skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        dir: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        space_id: Option<String>,
        new_window: bool,
    },
    #[serde(rename = "openFiles:changed", rename_all = "camelCase")]
    OpenFilesChanged {
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        paths: Vec<String>,
        /// The UI client that made the change; absent = the CLI.
        #[serde(skip_serializing_if = "Option::is_none")]
        client_id: Option<String>,
    },
    #[serde(rename = "artifact:upserted", rename_all = "camelCase")]
    ArtifactUpserted {
        scope_kind: crate::artifacts::ScopeKind,
        scope_id: String,
        rev: u64,
        rows: Vec<crate::artifacts::ArtifactUpsert>,
    },
    #[serde(rename = "artifact:removed", rename_all = "camelCase")]
    ArtifactRemoved {
        scope_kind: crate::artifacts::ScopeKind,
        scope_id: String,
        rev: u64,
        ids: Vec<String>,
        reason: crate::artifacts::ArtifactRemoveReason,
    },
    /// Comment threads of a scope changed: whole threads (coalesced ~250 ms).
    #[serde(rename = "comment-threads:changed", rename_all = "camelCase")]
    CommentThreadsChanged {
        scope_kind: crate::artifacts::ScopeKind,
        scope_id: String,
        upserted: Vec<crate::comment_threads::CommentThread>,
        deleted: Vec<String>,
    },
    #[serde(rename = "terminal-delivery:updated", rename_all = "camelCase")]
    TerminalDeliveryUpdated {
        delivery: crate::terminal_delivery::TerminalDelivery,
    },
    /// Account-related messages map from `ServerEvent::Account*`; see below.
    /// An agent browser command for the focused in-app browser pane.
    #[serde(rename = "browser:command", rename_all = "camelCase")]
    BrowserCommand {
        request_id: String,
        target_id: String,
        command: String,
        args: serde_json::Value,
    },
    /// An agent opened a browser target in the UI (`vst browser open`).
    #[serde(rename = "browser:open")]
    BrowserOpen(crate::rest::browser::BrowserOpen),
    /// An account was added or changed (upsert: add, rename, default flip,
    /// auth/limit change).
    #[serde(rename = "account:updated", rename_all = "camelCase")]
    AccountUpdated {
        account: crate::accounts::AccountSummary,
    },
    /// An account was removed.
    #[serde(rename = "account:removed", rename_all = "camelCase")]
    AccountRemoved { cli: String, account_id: String },
    /// An account's "limited" state changed; `limited: None` = cleared and
    /// `account_id: None` = the CLI's System login.
    #[serde(rename = "account:limited", rename_all = "camelCase")]
    AccountLimited {
        cli: String,
        account_id: Option<String>,
        limited: Option<crate::accounts::AccountLimited>,
    },
    /// A sign-in attempt changed state. `message` = the vendor's last line,
    /// capped at 200 chars; never a credential.
    #[serde(rename = "account:signin", rename_all = "camelCase")]
    AccountSignin {
        attempt_id: String,
        cli: String,
        account_id: String,
        state: crate::accounts::SignInState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        email: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plan: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    /// A Vibe was created or updated.
    #[serde(rename = "vibe:upserted", rename_all = "camelCase")]
    VibeUpserted { vibe: crate::rest::vibes::Vibe },
    /// A Vibe was deleted.
    #[serde(rename = "vibe:deleted", rename_all = "camelCase")]
    VibeDeleted { vibe_id: String },
    /// A Vibe's memory file was modified outside the API.
    #[serde(rename = "vibe:external", rename_all = "camelCase")]
    VibeExternal {
        vibe_id: String,
        file: String,
        changed_lines: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous: Option<String>,
    },
    /// A Space was created or updated.
    #[serde(rename = "space:upserted", rename_all = "camelCase")]
    SpaceUpserted { space: crate::rest::spaces::Space },
    /// A Space was deleted.
    #[serde(rename = "space:deleted", rename_all = "camelCase")]
    SpaceDeleted { space_id: String },
    /// A Space's resolved members changed.
    #[serde(rename = "space:members", rename_all = "camelCase")]
    SpaceMembers {
        space_id: String,
        rev: i64,
        members: Vec<crate::rest::spaces::SpaceMember>,
    },
    /// The event fan-out dropped events (receiver lagged): every client must
    /// refetch whatever it has loaded.
    #[serde(rename = "ws:resync")]
    WsResync,
    #[serde(rename = "pong")]
    Pong,
    #[serde(rename = "system:error")]
    SystemError { message: String },
    #[serde(rename = "mcp:changed", rename_all = "camelCase")]
    McpChanged { status: Box<McpStatus> },
}

/// `session:error` reason classification.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionErrorReason {
    Gone,
    Transient,
}

/// `tree:changed` kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TreeChangeKind {
    Added,
    Deleted,
    Renamed,
}

/// `file:watch`/`tree:watch` scope — which id namespace `worktree_id` (kept
/// as the field name for wire back-compat) actually indexes into.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WatchScope {
    #[default]
    Worktree,
    Project,
    Vibe,
}

/// The `session` payload of `remote:connected`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSession {
    pub token_id: String,
    pub scope: String,
    pub connections: i64,
    pub issued_at: i64,
    pub last_seen_at: i64,
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<crate::machine::ClientInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// The snapshot carried by `session:created`.
///
/// IMPORTANT: despite `daemon/src/ws/protocol.ts`'s `SessionCreatedSnapshot`
/// zod schema declaring only the narrower field set this struct used to
/// mirror, the ACTUAL runtime object TS sends on the wire is
/// `serializeSession(...)`'s full return value — the complete `Session`
/// shape, extra fields and all. That schema is a lax `z.object({...})`
/// (no `.strict()`) used only as an outbound TS type; nothing on the send
/// path ever calls `.parse()` on it to strip anything, and the client's own
/// type for this field is `snapshot?: Session`
/// (`web-ui/src/api/types.ts`) — the FULL type, not the narrower one. So
/// the narrower Rust struct this used to be was a real, load-bearing wire
/// gap, not a faithful port of TS's declared type: any field TS's real
/// object carries but this struct didn't declare could never reach the
/// client at all, because Rust's serde serialization is strict — unlike
/// TS, it cannot silently pass through a field that isn't in the struct.
///
/// Concretely confirmed missing: `sortOrder`. `TabsStrip.tsx`'s
/// `session:created` handler sorts its local tab list by
/// `a.sortOrder ?? 0` — a `session:created` snapshot missing `sortOrder`
/// defaulted to `0`, sorting BEFORE every real (`Date.now()`-based)
/// existing session and landing brand-new tabs at the far LEFT of the tab
/// strip instead of the right, where the "+" button that created them
/// lives. Fixed by widening this struct to carry the same full field set
/// `Session` does (see `From<&Session>`/`From<&GlobalDraft>` below) —
/// don't narrow it again without checking every field the client's
/// `Session` type declares is still covered.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCreatedSnapshot {
    pub id: String,
    pub worktree_id: Option<String>,
    pub project_id: Option<String>,
    #[serde(default)]
    pub vibe_id: Option<String>,
    pub is_main: bool,
    pub r#type: crate::domain::SessionType,
    pub mode_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode_icon: Option<String>,
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name_source: Option<crate::domain::SessionNameSource>,
    pub tmux_name: String,
    pub use_tmux: Option<bool>,
    pub channel: Option<Channel>,
    pub state: SnapshotLifecycleState,
    pub lifecycle_state: SnapshotLifecycleState,
    pub created_at: String,
    pub pinned_at: Option<String>,
    pub archived_at: Option<String>,
    /// Present so freshly-created sessions sort correctly wherever a
    /// client orders by `sortOrder` off a `session:created` snapshot
    /// instead of a REST-fetched `Session` — see this struct's doc
    /// comment for the exact bug this fixes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort_order: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub carry_over: Option<crate::domain::CarryOver>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr: Option<PrStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_config: Option<crate::domain::DraftConfig>,
    /// The account the session runs under; absent = the CLI's System login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Number of pending approval requests for this session.
    #[serde(default)]
    pub pending_approvals: usize,
    /// Scope-relative working directory (`""` = scope root; Vibe chats always `""`).
    #[serde(default)]
    pub dir: String,
    /// Harness identifier (`null` for terminals, blank drafts, or legacy rows).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<crate::domain::CliId>,
    /// Model override chosen for this session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_override: Option<String>,
    /// ISO8601 — last time an agent turn ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_ended_at: Option<String>,
    /// ISO8601 — last time the user viewed this session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_viewed_at: Option<String>,
}

/// `SessionCreatedSnapshot` lifecycle — accepts `needs_review` as input only.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotLifecycleState {
    NotStarted,
    Working,
    Idle,
    WaitingForHuman,
    NeedsReview,
    Done,
    Exited,
    Drafting,
}

impl From<LifecycleState> for SnapshotLifecycleState {
    fn from(s: LifecycleState) -> Self {
        match s {
            LifecycleState::NotStarted => SnapshotLifecycleState::NotStarted,
            LifecycleState::Working => SnapshotLifecycleState::Working,
            LifecycleState::Idle => SnapshotLifecycleState::Idle,
            LifecycleState::WaitingForHuman => SnapshotLifecycleState::WaitingForHuman,
            LifecycleState::Done => SnapshotLifecycleState::Done,
            LifecycleState::Exited => SnapshotLifecycleState::Exited,
            LifecycleState::Drafting => SnapshotLifecycleState::Drafting,
        }
    }
}

/// Build the `session:created` wire snapshot from the canonical serialized
/// `Session` (`serialize_session`/`serializeSession`). Every `session:created`
/// emit site should populate `snapshot` from this — a `None` snapshot makes
/// every frontend listener (`TabsStrip.tsx`, `useServerSync.ts`) discard the
/// event outright, since they all gate on `if (!ev.snapshot) return`.
impl From<&crate::rest::shared::Session> for SessionCreatedSnapshot {
    fn from(s: &crate::rest::shared::Session) -> Self {
        SessionCreatedSnapshot {
            id: s.id.clone(),
            worktree_id: s.worktree_id.clone(),
            project_id: s.project_id.clone(),
            vibe_id: s.vibe_id.clone(),
            is_main: s.is_main,
            r#type: s.r#type,
            mode_id: s.mode_id.clone(),
            mode_icon: s.mode_icon.clone(),
            name: s.name.clone(),
            name_source: s.name_source,
            tmux_name: s.tmux_name.clone(),
            use_tmux: Some(s.use_tmux),
            channel: Some(s.channel),
            state: s.state.into(),
            lifecycle_state: s.lifecycle_state.into(),
            created_at: s.created_at.clone(),
            pinned_at: s.pinned_at.clone(),
            archived_at: s.archived_at.clone(),
            sort_order: Some(s.sort_order),
            handoff_summary: s.handoff_summary.clone(),
            carry_over: s.carry_over,
            parent_session_id: s.parent_session_id.clone(),
            superseded_by: s.superseded_by.clone(),
            pr: s.pr.clone(),
            draft_prompt: s.draft_prompt.clone(),
            draft_config: s.draft_config.clone(),
            account_id: s.account_id.clone(),
            pending_approvals: s.pending_approvals,
            dir: s.dir.clone(),
            cli: s.cli,
            model_override: s.model_override.clone(),
            last_turn_ended_at: s.last_turn_ended_at.clone(),
            last_viewed_at: s.last_viewed_at.clone(),
        }
    }
}

/// Same as the `Session` conversion above, for a global (project-less) draft
/// — TS's equivalent emit site casts `serializeGlobalDraft(...)` straight
/// into the `snapshot` field (`snapshot: serialized as never`); `GlobalDraft`
/// shares the same overlapping key set as `Session`; see its doc comment.
impl From<&crate::rest::shared::GlobalDraft> for SessionCreatedSnapshot {
    fn from(s: &crate::rest::shared::GlobalDraft) -> Self {
        SessionCreatedSnapshot {
            id: s.id.clone(),
            worktree_id: s.worktree_id.clone(),
            project_id: s.project_id.clone(),
            vibe_id: s.vibe_id.clone(),
            is_main: s.is_main,
            r#type: s.r#type,
            mode_id: s.mode_id.clone(),
            mode_icon: None,
            name: s.name.clone(),
            name_source: s.name_source,
            tmux_name: s.tmux_name.clone(),
            use_tmux: Some(s.use_tmux),
            channel: Some(s.channel),
            state: s.state.into(),
            lifecycle_state: s.lifecycle_state.into(),
            created_at: s.created_at.clone(),
            pinned_at: s.pinned_at.clone(),
            archived_at: s.archived_at.clone(),
            sort_order: Some(s.sort_order),
            handoff_summary: s.handoff_summary.clone(),
            carry_over: None,
            parent_session_id: None,
            superseded_by: s.superseded_by.clone(),
            pr: s.pr.clone(),
            draft_prompt: s.draft_prompt.clone(),
            draft_config: s.draft_config.clone(),
            account_id: None,
            pending_approvals: 0,
            dir: String::new(),
            cli: None,
            model_override: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_watch_missing_scope_defaults_to_worktree() {
        let msg: ClientMessage =
            serde_json::from_str(r#"{"type":"file:watch","worktreeId":"w","path":"p"}"#)
                .expect("old client message with no scope key must still parse");
        match msg {
            ClientMessage::FileWatch {
                worktree_id,
                path,
                scope,
            } => {
                assert_eq!(worktree_id, "w");
                assert_eq!(path, "p");
                assert_eq!(scope, WatchScope::Worktree);
            }
            other => panic!("expected FileWatch, got {other:?}"),
        }
    }

    #[test]
    fn tree_watch_missing_scope_defaults_to_worktree() {
        let msg: ClientMessage = serde_json::from_str(r#"{"type":"tree:watch","worktreeId":"w"}"#)
            .expect("old client message with no scope key must still parse");
        match msg {
            ClientMessage::TreeWatch {
                worktree_id,
                path,
                scope,
            } => {
                assert_eq!(worktree_id, "w");
                assert_eq!(path, None);
                assert_eq!(scope, WatchScope::Worktree);
            }
            other => panic!("expected TreeWatch, got {other:?}"),
        }
    }

    #[test]
    fn watch_messages_with_explicit_project_scope_parse() {
        let msg: ClientMessage = serde_json::from_str(
            r#"{"type":"file:watch","worktreeId":"w","path":"p","scope":"project"}"#,
        )
        .expect("message with explicit project scope must parse");
        match msg {
            ClientMessage::FileWatch { scope, .. } => {
                assert_eq!(scope, WatchScope::Project);
            }
            other => panic!("expected FileWatch, got {other:?}"),
        }

        let msg: ClientMessage =
            serde_json::from_str(r#"{"type":"tree:watch","worktreeId":"w","scope":"project"}"#)
                .expect("message with explicit project scope must parse");
        match msg {
            ClientMessage::TreeWatch { scope, .. } => {
                assert_eq!(scope, WatchScope::Project);
            }
            other => panic!("expected TreeWatch, got {other:?}"),
        }
    }

    #[test]
    fn worktree_head_serializes_camel_case_with_nulls() {
        let msg = ServerMessage::WorktreeHead {
            worktree_id: "w".into(),
            head_sha: Some("a".repeat(40)),
            base_sha: None,
            rev: 5,
        };
        let json = serde_json::to_value(&msg).expect("serialize");
        assert_eq!(
            json,
            serde_json::json!({
                "type": "worktree:head",
                "worktreeId": "w",
                "headSha": "a".repeat(40),
                "baseSha": null,
                "rev": 5
            })
        );
        let back: ServerMessage = serde_json::from_value(json).expect("round-trip");
        assert_eq!(back, msg);
    }
}
