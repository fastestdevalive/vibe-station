//! `events::{ServerEvent, Broadcaster}` — the cycle breaker.
//!
//! The daemon's dependency graph was corrected to avoid a `vst-lifecycle` ↔
//! `vst-ws` cycle: every crate that needs to **emit** a broadcast
//! (`vst-lifecycle`, `vst-agents`, `vst-git`) takes a `Broadcaster` as a
//! constructor argument instead of depending on `vst-ws`. Only `vst-ws` owns
//! the **receiver** side and fans `ServerEvent`s out to WS connections (as
//! `ServerMessage`, via `From`).
//!
//! See `.vibekit/feature-plans/pending/daemon-rust-port/arch-daemon-rust-port.md`
//! Entities & Modules dependency-graph correction note.

use serde::{Deserialize, Serialize};

use crate::domain::{LifecycleState, PrStatus};
use crate::limits::LimitsSnapshot;
use crate::rest::mcp::McpStatus;
use crate::rest::settings::{FileScrollMap, MarkdownStyle};
use crate::rest::update::UpdateStatus;

/// A broadcastable daemon event. This is the *internal* event the daemon
/// fans out; `vst-ws` maps it to `crate::ws::ServerMessage` for the wire.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ServerEvent {
    /// A session was created.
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
        /// The full serialized session, mirroring TS's `snapshot:
        /// serializeSession(...)` on every `session:created` broadcast.
        /// Every frontend listener (`TabsStrip.tsx`, `useServerSync.ts`)
        /// gates on `if (!ev.snapshot) return`, so a `None` here makes the
        /// event a silent no-op client-side — this was the root cause of
        /// "draft tabs created in an already-open worktree don't appear
        /// until refresh" (bug #3, live-reproduced against :7141: the
        /// draft POST succeeded but zero WS frames reached the page).
        #[serde(skip_serializing_if = "Option::is_none")]
        snapshot: Option<crate::ws::SessionCreatedSnapshot>,
        /// Present (as JSON null) even when unset, matching
        /// `ServerMessage::SessionCreated`'s field of the same name.
        parent_session_id: Option<String>,
    },
    /// A session's lifecycle state changed.
    #[serde(rename = "session:state", rename_all = "camelCase")]
    SessionState {
        session_id: String,
        state: LifecycleState,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// A session's last-activity timestamp / last tool changed (throttled by
    /// `vst-activity`; broadcast only on real change).
    #[serde(rename = "session:activity", rename_all = "camelCase")]
    SessionActivity {
        session_id: String,
        last_activity_at: String,
        /// Reserved, no longer written (never emitted).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_line: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_tool: Option<crate::activity::ToolActivity>,
        /// Present when an agent turn just ended (bypasses the 5 s throttle).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_turn_ended_at: Option<String>,
    },
    /// A session's `lastViewedAt` timestamp advanced.
    #[serde(rename = "session:viewed", rename_all = "camelCase")]
    SessionViewed {
        session_id: String,
        last_viewed_at: String,
    },
    /// A session's metadata changed (non-lifecycle).
    #[serde(rename = "session:updated", rename_all = "camelCase")]
    SessionUpdated {
        session_id: String,
        /// Tri-state: `None` = no change (key omitted), `Some(Some(ts))` =
        /// pinned, `Some(None)` = cleared (serializes `"pinnedAt": null`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pinned_at: Option<Option<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        channel: Option<crate::domain::Channel>,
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
        pr: Option<Box<PrStatus>>,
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
        draft_config: Option<Box<serde_json::Value>>,
        /// Tri-state: `None` = no change (key omitted), `Some(Some(id))` =
        /// updated mode, `Some(None)` = cleared (serializes `"modeId": null`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode_id: Option<Option<String>>,
        /// Tri-state: `None` = no change (key omitted), `Some(Some(icon))` =
        /// updated icon, `Some(None)` = cleared (serializes `"modeIcon": null`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode_icon: Option<Option<String>>,
    },
    /// A session was deleted.
    #[serde(rename = "session:deleted", rename_all = "camelCase")]
    SessionDeleted { session_id: String },
    /// A project was created.
    #[serde(rename = "project:created")]
    ProjectCreated {
        project: serde_json::Map<String, serde_json::Value>,
    },
    /// A project was deleted.
    #[serde(rename = "project:deleted", rename_all = "camelCase")]
    ProjectDeleted { project_id: String },
    /// A project was updated.
    #[serde(rename = "project:updated")]
    ProjectUpdated {
        project: serde_json::Map<String, serde_json::Value>,
    },
    /// A worktree was created.
    #[serde(rename = "worktree:created")]
    WorktreeCreated {
        worktree: serde_json::Map<String, serde_json::Value>,
    },
    /// A worktree was deleted.
    #[serde(rename = "worktree:deleted", rename_all = "camelCase")]
    WorktreeDeleted { worktree_id: String },
    /// A worktree was updated.
    #[serde(rename = "worktree:updated")]
    WorktreeUpdated {
        worktree: serde_json::Map<String, serde_json::Value>,
    },
    /// The device list changed (a device appeared, went, or changed state).
    #[serde(rename = "devices:changed")]
    DevicesChanged { list: crate::devices::DeviceList },
    /// A session's permission snapshot changed (`session:permissions`).
    #[serde(rename = "session:permissions")]
    SessionPermissions(crate::SessionPermissions),
    /// One worktree's cached diffstat changed (`vst-diffstat`). Broadcast only
    /// on a real change; `rev` is monotonic per worktree.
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
    /// A worktree's checked-out head or its base-branch tip changed
    /// (`vst-diffstat` `HeadTracker`). Worktree scope only; `rev` is monotonic.
    #[serde(rename = "worktree:head", rename_all = "camelCase")]
    WorktreeHead {
        worktree_id: String,
        head_sha: Option<String>,
        base_sha: Option<String>,
        rev: u64,
    },
    /// An ordered list was updated.
    #[serde(rename = "orderedList:updated", rename_all = "camelCase")]
    OrderedListUpdated {
        scope_key: String,
        item_ids: Vec<String>,
        updated_at: String,
    },
    /// A folder's metadata (pin, hide, sortOrder, sessionCount) changed.
    #[serde(rename = "folder:changed", rename_all = "camelCase")]
    FolderChanged {
        folder: crate::rest::folders::Folder,
    },
    /// A base layout was created or updated.
    #[serde(rename = "base:layout", rename_all = "camelCase")]
    BaseLayout {
        base_kind: crate::rest::layouts::BaseKind,
        base_id: String,
        dir: String,
        rev: i64,
        client_id: String,
    },
    /// A mode was created.
    #[serde(rename = "mode:created")]
    ModeCreated {
        mode: serde_json::Map<String, serde_json::Value>,
    },
    /// A mode was updated.
    #[serde(rename = "mode:updated")]
    ModeUpdated {
        mode: serde_json::Map<String, serde_json::Value>,
    },
    /// A mode was deleted.
    #[serde(rename = "mode:deleted", rename_all = "camelCase")]
    ModeDeleted { mode_id: String },
    /// An agent-initiated file open (D4).
    #[serde(rename = "file:open", rename_all = "camelCase")]
    FileOpen { worktree_id: String, path: String },
    /// Navigate to a project, worktree, folder, or space (vst open / vst space open).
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
    /// The durable open-file set changed (worktree- or project-scoped). Carries
    /// the FULL updated list so a client can replace its cached array, not
    /// apply a diff. Distinct from the one-shot `FileOpen` signal above.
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
    /// The user's theme / markdown style changed.
    ///
    /// Narrow payload only — deliberately NOT the full `Settings` struct,
    /// which carries `cli_token`/`tauri_token`/`pid`/`port` that must never
    /// reach every connected (possibly remote, token-scoped) client.
    #[serde(rename = "settings:updated", rename_all = "camelCase")]
    SettingsThemeUpdated {
        #[serde(skip_serializing_if = "Option::is_none")]
        theme_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        markdown_style: Option<MarkdownStyle>,
        #[serde(skip_serializing_if = "Option::is_none")]
        file_scroll_map: Option<FileScrollMap>,
        #[serde(skip_serializing_if = "Option::is_none")]
        compact_tool_blocks: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enter_is_send_now: Option<bool>,
    },
    /// OOBE onboarding state changed.
    #[serde(rename = "oobe:state-updated", rename_all = "camelCase")]
    OobeStateUpdated { completed: bool },
    /// A session's scheduled-send state changed (scheduled / cancelled /
    /// delivered / failed / retried / dismissed). Deliberately NOT a full
    /// `SessionMeta`: a snapshot of turn state taken here could arrive after a
    /// fresher live `session:meta` and overwrite it. Carries only the
    /// store-backed fields, each authoritative (empty = cleared).
    #[serde(rename = "session:scheduled-changed", rename_all = "camelCase")]
    SessionScheduledChanged {
        session_id: String,
        scheduled_sends: Vec<crate::domain::ScheduledMessageMeta>,
        scheduled_failed: Vec<crate::domain::ScheduledFailedMeta>,
        scheduled_turn_ids: Vec<String>,
        /// Recently pasted terminal rows; `None` = keep what you have.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scheduled_sent: Option<Vec<crate::domain::ScheduledSentMeta>>,
    },
    /// A session's background-task list changed. Full snapshot (replace, not
    /// diff); `rev` is monotonic per session (`max(prev + 1, unix_ms)`) so a
    /// client drops any snapshot with `rev <=` the one it holds.
    #[serde(rename = "session:tasks-changed", rename_all = "camelCase")]
    SessionTasksChanged {
        session_id: String,
        rev: u64,
        tasks: Vec<crate::domain::TaskSummary>,
    },
    /// Revert or Undo changed which rows a chat has: drop the rows of
    /// `removed_turn_ids`; `reload` when rows came back.
    #[serde(rename = "session:history_changed", rename_all = "camelCase")]
    SessionHistoryChanged {
        session_id: String,
        removed_turn_ids: Vec<String>,
        reload: bool,
    },
    /// A scope's draft text changed. Sent only on a real change (including
    /// `text: ""`); clients keep the highest `revision` and ignore their own
    /// `client_id` echo. Bodies are never logged.
    #[serde(rename = "draft-text:changed", rename_all = "camelCase")]
    DraftTextChanged {
        scope: String,
        text: String,
        revision: u64,
        updated_at: String,
        client_id: Option<String>,
    },
    /// The shared dashboard grouping changed. Sent only on a real change;
    /// clients keep the highest `revision` and ignore their own `client_id`.
    #[serde(rename = "dashboard-grouping:changed", rename_all = "camelCase")]
    DashboardGroupingChanged {
        grouping: crate::dashboard_grouping::DashboardGrouping,
        revision: u64,
        updated_at: String,
        client_id: Option<String>,
    },
    /// The shared dashboard layout changed. Sent only on a real change;
    /// clients keep the highest `revision` and ignore their own `client_id`.
    #[serde(rename = "dashboard-layout:changed", rename_all = "camelCase")]
    DashboardLayoutChanged {
        expanded_worktrees: Vec<String>,
        hidden_direct_agent_projects: Vec<String>,
        hide_direct_agents_on_home: bool,
        revision: u64,
        updated_at: String,
        client_id: Option<String>,
    },
    /// Cached harness limits changed (or the pinned slots changed). Full
    /// snapshot, replace-not-diff.
    #[serde(rename = "limits:updated", rename_all = "camelCase")]
    LimitsUpdated { limits: LimitsSnapshot },
    /// Artifact rows were added or changed in a scope (batched by
    /// `vst-artifacts`, at most 200 rows per event).
    #[serde(rename = "artifact:upserted", rename_all = "camelCase")]
    ArtifactUpserted {
        scope_kind: crate::artifacts::ScopeKind,
        scope_id: String,
        rev: u64,
        rows: Vec<crate::artifacts::ArtifactUpsert>,
    },
    /// Artifact rows left a scope's list.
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
    /// A Terminal comment delivery changed state (global, not subscription-gated).
    #[serde(rename = "terminal-delivery:updated", rename_all = "camelCase")]
    TerminalDeliveryUpdated {
        delivery: crate::terminal_delivery::TerminalDelivery,
    },
    /// A newer release was found (fires only when the actionable version
    /// differs from the previous one).
    #[serde(rename = "update:available", rename_all = "camelCase")]
    UpdateAvailable { status: UpdateStatus },
    /// Install progress changed.
    #[serde(rename = "update:progress", rename_all = "camelCase")]
    UpdateProgress { status: UpdateStatus },
    /// An install completed (fires once per install).
    #[serde(rename = "update:installed", rename_all = "camelCase")]
    UpdateInstalled { status: UpdateStatus },
    /// Any other update-snapshot change (skip, check result, autoCheck,
    /// rollback), propagated across tabs.
    #[serde(rename = "update:changed", rename_all = "camelCase")]
    UpdateChanged { status: UpdateStatus },
    /// The daemon is about to restart.
    #[serde(rename = "daemon:restarting")]
    DaemonRestarting,
    /// An agent browser command for the focused in-app browser pane.
    /// `command` is the bridge command name (`click`, `snapshot`, ...), `args`
    /// its JSON arguments object (camelCase fields, e.g. `{"refId":"e12"}`).
    #[serde(rename = "browser:command", rename_all = "camelCase")]
    BrowserCommand {
        /// The one WS connection that runs it. Never on the wire.
        #[serde(skip)]
        conn_id: String,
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
    /// The MCP server's status, apps or pending requests changed (full
    /// snapshot, replace-not-diff).
    #[serde(rename = "mcp:changed", rename_all = "camelCase")]
    McpChanged { status: Box<McpStatus> },
}

impl ServerEvent {
    /// `session:updated` carrying only a name change (every other field "no change").
    #[must_use]
    pub fn session_renamed(session_id: &str, name: Option<String>) -> Self {
        Self::SessionUpdated {
            session_id: session_id.to_string(),
            pinned_at: None,
            channel: None,
            name,
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: None,
            parent_session_id: None,
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
            mode_id: None,
            mode_icon: None,
        }
    }
}

/// Sender-side handle for broadcasting `ServerEvent`s.
///
/// The canonical handle convention for `vst-types::events`: a
/// `tokio::sync::broadcast::Sender<ServerEvent>` wrapped in a newtype,
/// `#[derive(Clone)]`. Constructed by taking dependencies as handles — never
/// reached for via a global `static`/`OnceLock`.
///
/// Only `vst-ws` owns the receiver side (a `tokio::sync::broadcast::Receiver`)
/// and fans events out to WS connections.
#[derive(Clone, Debug)]
pub struct Broadcaster(pub tokio::sync::broadcast::Sender<ServerEvent>);

impl Broadcaster {
    /// Create a broadcaster with the given channel capacity.
    pub fn new(capacity: usize) -> Self {
        let (tx, _rx) = tokio::sync::broadcast::channel(capacity);
        Self(tx)
    }

    /// Broadcast an event to all receivers (best-effort).
    pub fn send(&self, event: ServerEvent) {
        let _ = self.0.send(event);
    }

    /// Subscribe to the broadcast stream.
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<ServerEvent> {
        self.0.subscribe()
    }

    /// The number of live receivers.
    pub fn receiver_count(&self) -> usize {
        self.0.receiver_count()
    }
}

impl From<Broadcaster> for tokio::sync::broadcast::Sender<ServerEvent> {
    fn from(b: Broadcaster) -> Self {
        b.0
    }
}

impl AsRef<tokio::sync::broadcast::Sender<ServerEvent>> for Broadcaster {
    fn as_ref(&self) -> &tokio::sync::broadcast::Sender<ServerEvent> {
        &self.0
    }
}
