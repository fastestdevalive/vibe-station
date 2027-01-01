#![forbid(unsafe_code)]

//! Server assembly, Axum routing, auth & loopback middleware, static file serving, and WebSocket upgrade.
//! Ports `daemon/src/server.ts` and `daemon/src/ws/server.ts`.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};

use crate::origin_policy::{host_name_allowed, OriginPolicy};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use tokio::sync::{mpsc, watch};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::identity_routes::{auth_error, client_hints};
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_diffstat::DiffStatPollerHandle;
use vst_git::paths::Paths;
use vst_harness_limits::LimitsHandle;
use vst_lifecycle::pr_poller::PrPollerHandle;
use vst_lifecycle::subagent_notify::{
    NotifyDeps, PillPayload, SessionLookup, SubagentNotifyHandle,
};
use vst_lsp::{LspManager, WorkspaceKey};
use vst_machine::MachineHandle;
use vst_proc::tmux::Tmux;
use vst_routes::attachments::{
    AttachmentRouteError, AttachmentRoutes, UploadPart, MAX_BODY_BYTES, MAX_FILE_BYTES,
};
use vst_routes::auth::{
    extract_token_id_from_auth, parse_cookie_value, verify_token, AuthRoutes, AuthState,
    PersistEpochFn, COOKIE_NAME,
};
use vst_routes::folders::{FolderRouteError, FolderRoutes};
use vst_routes::fs::FsRoutes;
use vst_routes::health::HealthRoutes;
use vst_routes::layouts::{LayoutRouteError, LayoutRoutes};
use vst_routes::limits::LimitsRoutes;
use vst_routes::lsp::{lsp_err_to_response, LspRoutes};
use vst_routes::mobile_auth::{MobileAuthRouteError, MobileAuthRoutes, OneTimeCodeStore};
use vst_routes::modes::{json_unsupported_cli, ModeRouteError, ModeRoutes};
use vst_routes::oobe::{OobeRouteError, OobeRoutes};
use vst_routes::open::{OpenRouteError, OpenRoutes};
use vst_routes::ordered_lists::OrderedListsRoutes;
use vst_routes::projects::{ProjectRouteError, ProjectRoutes};
use vst_routes::sessions::{
    find_session_context, ChannelError, ChatRouteError, CreateError, DeleteError, DoneError,
    DraftError, HandoffRouteError, MutateError, ResetError, ResumeError, SessionContext,
    SessionRoutes, StartError, TranscriptError, TranscriptQuery, TranscriptResponse,
    WaitRouteError, WaitSessionsParams,
};
use vst_routes::settings::{SettingsRouteError, SettingsRoutes};
use vst_routes::skills::SkillsRoutes;
use vst_routes::spaces::{SpaceRouteError, SpaceRoutes};
use vst_routes::tailscale::{TailscaleRouteError, TailscaleRoutes};
use vst_routes::vibes::{VibeRouteError, VibeRoutes};
use vst_routes::worktrees::{DiffResponse, WorktreeRouteError, WorktreeRoutes};
use vst_store::StoreHandle;
use vst_types::domain::{TokenPayload, TokenScope, VerifyResult};
use vst_types::events::Broadcaster;
use vst_types::limits::{LimitsRefreshResult, LimitsSnapshot, PutLimitSlotsBody};
use vst_types::rest::attachments::{AttachmentsResult, DeleteAttachmentResult};
use vst_types::rest::auth::{AuthSessionsResult, OkResult, RevokeBrowserResult};
use vst_types::rest::doctor::DoctorReport;
use vst_types::rest::lsp::{
    LspDefinitionResponse, LspHoverResponse, LspLanguageSurveyResponse, LspOutlineResponse,
    LspPositionRequest, LspReferencesResponse, LspRestartRequest, LspStatusResponse,
    LspStatusesResponse,
};
use vst_types::rest::modes::{
    CliModels, CreateModeBody, DeleteModeResult, SupportedCli, UpdateModeBody,
};
use vst_types::rest::oobe::{
    CompleteOobeResult, ConfirmStep1Body, ConfirmStep1Result, ConfirmStep2Result,
    DetectAndBundleResult, OobeStateResponse, StarterBundleResult,
};
use vst_types::rest::open::{OpenBody, OpenResult};
use vst_types::rest::ordered_lists::{OrderedList, PutOrderedListBody, PutOrderedListResult};
use vst_types::rest::projects::{
    BranchesResult, CreateNewProjectBody, CreateNewProjectResult, CreateProjectBody, GitInitResult,
    OpenFilesBody, OpenFilesResult, PatchProjectBody, PatchProjectResult, PostProjectIconBody,
    TreeEntry,
};
use vst_types::rest::sessions::{
    CancelResetResult, ChatBody, CreateScheduledMessageBody, DelinkResult, EditQueuedResult,
    EditScheduledMessageBody, EnqueueChatResult, HandoffResult, InputBody, PatchChannelBody,
    PatchChannelResult, PatchDraftBody, PatchModelBody, PatchModelResult, PatchSessionModeBody,
    PatchSessionModeResult, PatchSessionParentBody, PatchSessionParentResult, PinBody, PinResult,
    RenameSessionBody, RenameSessionResult, ReorderSessionBody, ReorderSessionResult, ResetBody,
    ResubmitBody, SessionListItem, SessionOrDraft, SessionOutput, SpawnsResponse, StartDraftBody,
    StartDraftResult, StopTurnResult, TurnActionResult, WaitResult,
};
use vst_types::rest::settings::{PatchSettingsBody, PatchSettingsResult, Settings};
use vst_types::rest::shared::{Mode, Project, Worktree};
use vst_types::rest::skills::SkillsResult;
use vst_types::rest::tailscale::{
    TailscaleQr, TailscaleServeDisableResult, TailscaleServeEnableResult, TailscaleStatus,
    TailscaleUpResult,
};
use vst_types::rest::worktrees::{
    ChangedPath, CommitsResult, CreateWorktreeBody, DiffStat, DiskUsage, FileListResult,
    FileSearchResult, OpenFileBody, OpenFilesBody as WorktreeOpenFilesBody,
    OpenFilesResult as WorktreeOpenFilesResult, PatchWorktreeResult, PatchWorktreeToggleBody,
    PrLookupResult, RenameWorktreeBody, RenameWorktreeResult, ReorderWorktreeBody,
    ReorderWorktreeResult, ResolveLinkBody, ResolveLinkResult, ResolveRefsBody, ResolveRefsResult,
    SearchResult, SubmodulesResult, WorktreeDoneResult, WorktreeOrderBody, WorktreeOrderResult,
};
use vst_types::ws::ServerMessage;
use vst_types::ws::{ClientMessage, WatchScope};
use vst_types::Machine;
use vst_ws::broadcaster::{close_auth_expired, spawn_event_fanout, WsHub};
use vst_ws::connection::{WsConnection, WsSink};
use vst_ws::handlers::file_watch::{release_connection_file_watches, WatcherRegistry};
use vst_ws::handlers::session_open::DirectStreamRegistry;
use vst_ws::handlers::tree_watch::release_connection_tree_watches;
use vst_ws::server::{dispatch, send_parse_error, DispatchContext};

/// Options to build the Axum web application.
#[derive(Clone)]
pub struct BuildServerOptions {
    pub port: u16,
    pub auth_state: Option<AuthState>,
    pub no_auth: bool,
    /// Live network-access state: gates the LAN QR flow and (Phase 3) the
    /// peer-gate middleware + WebSocket cut-off when a disable lands.
    pub network: crate::network::NetworkControl,
    /// Notified by `POST /api/daemon/stop` to trigger the same graceful
    /// shutdown sequence a SIGINT/SIGTERM does (see `run.rs`'s signal task).
    pub stop_requested: Arc<tokio::sync::Notify>,
    pub dist_path: Option<PathBuf>,
    pub persist_epoch: Option<PersistEpochFn>,
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    pub tmux: Tmux,
    pub started_at: Instant,
    pub version: String,
    pub paths: Paths,
    pub limits: LimitsHandle,
    pub update: Arc<crate::update::UpdateService>,
}

/// A poller hint fired by `POST /api/worktrees/:id/focus` (one closure per
/// poller that reacts to "the user opened this worktree").
pub type FocusHint = Arc<dyn Fn(&str) + Send + Sync>;

/// Shared application state accessible to Axum request handlers and middleware.
#[derive(Clone)]
pub struct AppState {
    pub port: u16,
    pub auth_state: Option<AuthState>,
    pub no_auth: bool,
    /// Live network-access state (see `BuildServerOptions::network`).
    pub network: crate::network::NetworkControl,
    pub origin_policy: OriginPolicy,
    /// See `BuildServerOptions::stop_requested` doc comment.
    pub stop_requested: Arc<tokio::sync::Notify>,
    pub dist_path: Option<PathBuf>,
    pub persist_epoch: Option<PersistEpochFn>,
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    pub tmux: Tmux,
    pub started_at: Instant,
    pub version: String,
    pub paths: Paths,
    pub update: Arc<crate::update::UpdateService>,
    pub ws_hub: Arc<WsHub>,
    /// This machine's identity. Changes broadcast `machine:updated`; only
    /// `run.rs` starts host detection.
    pub machine: MachineHandle,
    pub code_store: OneTimeCodeStore,
    /// Short-lived permissions to stream one video (`media_routes.rs`).
    pub media_tickets: vst_routes::media_tickets::MediaTickets,
    /// Artifacts owner (`vst-artifacts`); `run.rs` starts it and installs it as
    /// the Rich Chat capture sink.
    pub artifacts: vst_artifacts::ArtifactsHandle,
    /// File snapshots around Rich Chat turns, for Revert; `run.rs` installs it
    /// on the registry.
    pub checkpoints: vst_checkpoints::CheckpointService,
    /// Wallpaper catalog + image cache owner (`vst-wallpapers`); serves the
    /// bundled CC0 catalog and same-origin image bytes.
    pub wallpapers: vst_wallpapers::WallpaperHandle,
    /// In-app browser targets & listeners (`vst-browser`).
    pub browser: crate::browser_routes::BrowserRouteState,
    /// Devices owner (`vst-devices`); `run.rs` starts its poller.
    pub devices: vst_devices::DeviceService,
    /// Follows session events for `devices`; see `watch_device_sessions`.
    device_watcher: Option<tokio::task::AbortHandle>,
    /// Comments owner (`vst-review`); `run.rs` starts its event loops.
    pub review: vst_review::ReviewHandle,
    /// Draft-text owner (server-owned composer draft text). Built here so the
    /// routes reach it; `run.rs` starts its `SessionDeleted` subscriber.
    pub draft_text: crate::draft_text::DraftTextHandle,
    /// Self-name owner (an agent naming its own session/worktree). Built here
    /// so the route reaches it; no background task to start.
    pub self_name: crate::self_name::SelfNameHandle,
    pub dashboard_grouping: crate::dashboard_grouping::DashboardGroupingHandle,
    pub dashboard_layout: crate::dashboard_layout::DashboardLayoutHandle,

    /// The accounts registry (`vst-accounts`). `run.rs` builds it and calls
    /// [`AppState::install_accounts`] before serving; `None` means every
    /// session is the System login (tests, single-account daemons).
    pub accounts: Option<vst_accounts::AccountsHandle>,

    /// The MCP server (`crate::mcp`). `run.rs` builds it after
    /// [`AppState::install_accounts`]; `None` here and in most tests.
    pub mcp: Option<Arc<crate::mcp::McpHandle>>,

    /// The PR-status poller (sole writer of `session.pr`). Built here so
    /// `run.rs` can start it off the state and the focus route can hint it.
    pub pr_poller: Arc<PrPollerHandle>,
    /// The forge providers, shared by the poller, the `/pr` route and doctor.
    pub scm: Arc<vst_scm::Multi>,
    /// The diffstat poller (cached worktree diffstats). Built here so `run.rs`
    /// can start it off the state and the focus route can hint it.
    pub diffstat_poller: Arc<DiffStatPollerHandle>,
    /// Focus hints fired by `POST /api/worktrees/:id/focus` — one closure per
    /// poller that reacts to "the user opened this worktree".
    pub focus_hints: Arc<Vec<FocusHint>>,

    // Routes
    pub health_routes: HealthRoutes,
    pub open_routes: OpenRoutes,
    pub project_routes: ProjectRoutes,
    pub worktree_routes: WorktreeRoutes,
    pub folder_routes: FolderRoutes,
    pub layout_routes: LayoutRoutes,
    pub space_routes: SpaceRoutes,
    pub vibe_routes: VibeRoutes,
    pub session_routes: SessionRoutes,
    pub attachment_routes: AttachmentRoutes,
    pub mode_routes: ModeRoutes,
    pub settings_routes: SettingsRoutes,
    pub oobe_routes: OobeRoutes,
    pub skills_routes: SkillsRoutes,
    pub ordered_lists_routes: OrderedListsRoutes,
    pub limits_routes: LimitsRoutes,
    pub fs_routes: FsRoutes,
    pub auth_routes: Option<AuthRoutes>,
    pub mobile_auth_routes: MobileAuthRoutes,
    pub tailscale_routes: TailscaleRoutes,
    pub lsp_routes: LspRoutes,

    // Dispatch context for WS
    pub dispatch_ctx: DispatchContext,

    /// Open port tunnels and what their checks remember.
    pub(crate) forward: Arc<crate::browser_forward::ForwardRegistry>,
}

/// Implementation of `vst_ws::connection::WsSink` over Axum's `WebSocket`.
pub struct AxumWsSink {
    tx: mpsc::UnboundedSender<WsCommand>,
    buffered_amount: Arc<AtomicUsize>,
    ready_state: Arc<AtomicU8>,
    closed: Arc<std::sync::Mutex<Option<(u16, String)>>>,
}

pub(crate) enum WsCommand {
    Text(String),
    Ping,
    Close(u16, String),
}

impl AxumWsSink {
    pub(crate) fn new(
        tx: mpsc::UnboundedSender<WsCommand>,
        buffered_amount: Arc<AtomicUsize>,
        ready_state: Arc<AtomicU8>,
        closed: Arc<std::sync::Mutex<Option<(u16, String)>>>,
    ) -> Self {
        Self {
            tx,
            buffered_amount,
            ready_state,
            closed,
        }
    }
}

impl WsSink for AxumWsSink {
    fn ready_state(&self) -> u8 {
        self.ready_state.load(Ordering::SeqCst)
    }

    fn buffered_amount(&self) -> usize {
        self.buffered_amount.load(Ordering::SeqCst)
    }

    fn send_text(&self, text: String) {
        if self.ready_state() == 1 {
            let len = text.len();
            self.buffered_amount.fetch_add(len, Ordering::SeqCst);
            let _ = self.tx.send(WsCommand::Text(text));
        }
    }

    fn close(&self, code: u16, reason: &str) {
        if self.ready_state.swap(2, Ordering::SeqCst) == 1 {
            *self.closed.lock().unwrap() = Some((code, reason.to_string()));
            let _ = self.tx.send(WsCommand::Close(code, reason.to_string()));
        }
    }

    fn ping(&self) {
        if self.ready_state() == 1 {
            let _ = self.tx.send(WsCommand::Ping);
        }
    }

    fn closed_state(&self) -> Option<(u16, String)> {
        self.closed.lock().unwrap().clone()
    }
}

/// The label a parent sees for a child in its wake-up notice. Every worktree's
/// main agent is called "Main", so one spawned with `vst worktree create` also
/// carries its worktree's name.
fn notice_name(
    home: &vst_types::SessionHome,
    session: &vst_types::SessionRecord,
) -> Option<String> {
    let worktree = home.project().and_then(|project| {
        project
            .worktrees
            .iter()
            .find(|w| session.is_main && w.sessions.iter().any(|s| s.id == session.id))
    });
    Some(qualify_name(
        session.name.clone()?,
        worktree.and_then(|w| w.name.as_deref()),
    ))
}

fn qualify_name(name: String, worktree_name: Option<&str>) -> String {
    match worktree_name {
        Some(wt) if wt != name => format!("{name} ({wt})"),
        _ => name,
    }
}

#[cfg(test)]
mod notice_name_tests {
    use super::qualify_name;

    #[test]
    fn main_agent_notice_names_its_worktree() {
        assert_eq!(
            qualify_name("Main".into(), Some("Draft tab polish")),
            "Main (Draft tab polish)"
        );
        assert_eq!(qualify_name("slug".into(), Some("slug")), "slug");
        assert_eq!(qualify_name("Review".into(), None), "Review");
    }
}

struct ProductionNotifyDeps {
    store: StoreHandle,
    json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    /// Live mirror of the global `enterIsSendNow` setting; promoted notices
    /// interrupt the parent's active turn only when this is on.
    enter_is_send_now: Arc<AtomicBool>,
}

impl NotifyDeps for ProductionNotifyDeps {
    fn lookup(&self, id: &str) -> Option<SessionLookup> {
        let (home, session) = self.store.find_session_cached(id)?;
        let name = notice_name(&home, &session);
        Some(SessionLookup {
            id: session.id,
            channel: session.channel.unwrap_or(vst_types::Channel::Tmux),
            parent_session_id: session.parent_session_id,
            name,
            archived_at: session.archived_at,
            superseded_by: session.superseded_by,
            lifecycle_state: Some(session.lifecycle.state),
        })
    }

    fn populate_notice_slot(&self, parent: &str, child_id: &str, child_name: &str) -> bool {
        if let Some(agent) = self.json_registry.get(parent) {
            agent.populate_notice_slot(child_id.to_string(), child_name.to_string())
        } else {
            false
        }
    }

    fn promote_notice_slot(&self, parent: &str) {
        if !self.enter_is_send_now.load(Ordering::SeqCst) {
            return;
        }
        if let Some(agent) = self.json_registry.get(parent) {
            agent.promote_notice_slot();
        }
    }

    fn emit_pill(
        &self,
        parent: &str,
        payload: PillPayload,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        let agent = self.json_registry.get(parent);
        Box::pin(async move {
            if let Some(agent) = agent {
                agent.emit_system_event(vst_agents::json_agent_session::EmitSystemEventPayload {
                    subagent_id: payload.subagent_id,
                    subagent_name: payload.subagent_name,
                    subagent_state: payload.subagent_state,
                    text: payload.text,
                });
            }
        })
    }

    fn prune_notice_slot_child(&self, parent: &str, child: &str) {
        if let Some(agent) = self.json_registry.get(parent) {
            agent.prune_notice_slot_child(child);
        }
    }
}

#[cfg(test)]
mod notify_listener_tests;
#[cfg(test)]
mod remote_parts_tests;
mod spa_cache;
mod tasks_route;
mod transcript_outline_route;
mod transcript_search_route;

fn spawn_subagent_notify_listener(
    handle: SubagentNotifyHandle,
    broadcaster: Broadcaster,
    deps: Arc<dyn NotifyDeps>,
    enter_is_send_now: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut rx = broadcaster.subscribe();
        let mut last_states = std::collections::HashMap::<String, vst_types::LifecycleState>::new();
        loop {
            let event = match rx.recv().await {
                Ok(e) => e,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            match event {
                vst_types::events::ServerEvent::SessionState {
                    session_id,
                    state,
                    reason,
                } => {
                    // A never-prompted json session settling into "ready", or an
                    // out-of-band `background` window opening/settling, isn't a
                    // subagent finishing — record it, but don't wake the parent.
                    // (`subagent-notice` is NOT silent: its grandparent notice
                    // is intended.)
                    if reason
                        .as_deref()
                        .is_some_and(vst_agents::json_agent_chat::is_silent_state_reason)
                    {
                        if reason.as_deref() != Some(vst_agents::json_agent_chat::APPROVAL_REASON) {
                            last_states.insert(session_id, state);
                        }
                        continue;
                    }
                    let prev = last_states
                        .get(&session_id)
                        .copied()
                        .unwrap_or(vst_types::LifecycleState::Working);
                    if prev != state {
                        last_states.insert(session_id.clone(), state);
                        handle.note_subagent_state_change(&session_id, prev, state, deps.as_ref());
                    }
                }
                vst_types::events::ServerEvent::SessionDeleted { session_id, .. } => {
                    last_states.remove(&session_id);
                    handle.forget_subagent_notify(&session_id);
                }
                vst_types::events::ServerEvent::SettingsThemeUpdated {
                    enter_is_send_now: Some(v),
                    ..
                } => {
                    enter_is_send_now.store(v, Ordering::SeqCst);
                }
                _ => {}
            }
        }
    })
}

/// How often the auth-expiry sweep checks open WS connections for expired
/// tokens. A socket opened just before its token expired would otherwise stay
/// fully live (terminal/agent panes keep streaming) because the WS layer is
/// only authenticated at connect time. The sweep closes such sockets with the
/// same 4401 code as a revoke so the client drops to its login screen.
const AUTH_EXPIRY_SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

/// Spawn a background task that periodically walks open WS connections and
/// actively closes any whose token has passed `token_expires_at`, using the
/// shared auth-expired close codepath (`WsHub::close_expired_auth` →
/// `close_auth_expired`, code 4401). Runs for the lifetime of the process,
/// consistent with the other fan-out/listener tasks spawned in `build_state`.
fn spawn_auth_expiry_sweep(hub: Arc<WsHub>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(AUTH_EXPIRY_SWEEP_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let closed = hub.close_expired_auth(now_ms);
            if closed > 0 {
                tracing::info!("[auth] closed {closed} expired WS connection(s) with 4401");
            }
        }
    });
}

/// Opt-in `VST_BROWSER_PORT_RANGE=start-end` for browser listeners (the Docker
/// sandbox publishes exactly that window). Unset: ephemeral ports.
fn browser_port_range() -> Option<vst_browser::PortRange> {
    let value = std::env::var("VST_BROWSER_PORT_RANGE").ok()?;
    if value.trim().is_empty() {
        return None;
    }
    let range = vst_browser::PortRange::parse(&value);
    if range.is_none() {
        tracing::warn!("ignoring invalid VST_BROWSER_PORT_RANGE (expected start-end)");
    }
    range
}

/// Forwards each device-list change to every client as `devices:changed`.
fn spawn_device_events(devices: &vst_devices::DeviceService, broadcaster: Broadcaster) {
    let mut changes = devices.subscribe();
    tokio::spawn(async move {
        while changes.changed().await.is_ok() {
            let list = changes.borrow_and_update().clone();
            broadcaster.send(vst_types::events::ServerEvent::DevicesChanged { list });
        }
    });
}

/// Build all of the daemon's shared application state — every service, route
/// handler bundle, the WS `DispatchContext`, and `WorktreeRoutes`.
///
/// Extracted from `build_app` so tests can obtain an `AppState` (and therefore
/// `dispatch_ctx`/`worktree_routes`) directly, which `build_app`'s
/// `.with_state(state)` otherwise consumes and never returns.
pub fn build_state(opts: BuildServerOptions) -> AppState {
    let ws_hub = Arc::new(WsHub::new());
    spawn_event_fanout(ws_hub.clone(), opts.broadcaster.clone());
    spawn_auth_expiry_sweep(ws_hub.clone());

    {
        // harness-limits "any client?" gate (see Decision 8)
        let hub = ws_hub.clone();
        opts.limits
            .bind_client_counter(Arc::new(move || hub.connection_count()));
    }

    let code_store = OneTimeCodeStore::new();

    // The callback runs under the machine's update lock: broadcast only, never
    // change the machine from here.
    let machine = {
        let hub = ws_hub.clone();
        MachineHandle::load(
            opts.paths.vst_home(),
            Arc::new(move |machine: &Machine| {
                hub.broadcast_all(&ServerMessage::MachineUpdated {
                    machine: machine.clone(),
                });
            }),
        )
    };

    let devices = {
        let machine = machine.clone();
        vst_devices::DeviceService::new(vst_devices::ServiceConfig {
            data_dir: opts.paths.vst_home().clone(),
            fake: std::env::var("VST_FAKE_DEVICES").is_ok_and(|v| v == "1"),
            machine: Arc::new(move || machine.get().name),
            android: vst_devices::android::AndroidOptions::default(),
        })
    };
    spawn_device_events(&devices, opts.broadcaster.clone());

    // PR-status poller: built here (not in `run.rs`) so the focus route and
    // `AppState` can reach the same handle `run.rs` starts. Hooks are bound
    // here like `limits.bind_client_counter` above — no new
    // `BuildServerOptions` field, so every test's struct literal stays valid.
    let scm = Arc::new(vst_scm::Multi::from_env());
    let pr_poller = Arc::new(PrPollerHandle::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
        scm.clone(),
    ));

    // Draft-text owner: built here off the same store/broadcaster (no new
    // `BuildServerOptions` field, so every test's struct literal stays valid).
    let dashboard_grouping = crate::dashboard_grouping::DashboardGroupingHandle::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
    );
    let dashboard_layout = crate::dashboard_layout::DashboardLayoutHandle::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
    );
    let draft_text =
        crate::draft_text::DraftTextHandle::new(opts.store.clone(), opts.broadcaster.clone());
    // Self-name owner: same store/broadcaster, no background task.
    let self_name =
        crate::self_name::SelfNameHandle::new(opts.store.clone(), opts.broadcaster.clone());

    // Diffstat poller: built here off the same store/broadcaster/paths.
    let hub_for_ds = ws_hub.clone();
    let diffstat_poller = Arc::new(
        DiffStatPollerHandle::new(
            opts.store.clone(),
            opts.broadcaster.clone(),
            opts.paths.clone(),
        )
        .with_client_count(Arc::new(move || hub_for_ds.connection_count())),
    );

    // Bind connection observer so diffstat poller knows when WS client count changes
    {
        let ds = diffstat_poller.clone();
        ws_hub.bind_connection_observer(Arc::new(move |count| {
            ds.note_clients_changed(count);
        }));
    }

    // Tree change hook for opened worktrees (fire ONLY for worktree scope in tree_watch)
    let tree_hook: Arc<dyn Fn(&str) + Send + Sync> = {
        let ds = diffstat_poller.clone();
        Arc::new(move |worktree_id: &str| {
            ds.mark_dirty(worktree_id);
        })
    };

    let focus_hints: Arc<Vec<FocusHint>> = {
        let poller = pr_poller.clone();
        let ds = diffstat_poller.clone();
        Arc::new(vec![
            Arc::new(move |_worktree_id: &str| {
                poller.hint_worktree();
            }),
            Arc::new(move |worktree_id: &str| {
                ds.hint_focus(worktree_id);
            }),
        ])
    };

    let health_routes = HealthRoutes::new(
        opts.version.clone(),
        opts.port as i64,
        opts.started_at,
        opts.update.boot_id().to_string(),
    )
    .with_machine_id(machine.id());
    let open_routes = OpenRoutes::new(opts.store.clone(), opts.broadcaster.clone())
        .with_paths(opts.paths.clone());
    // Shared with the WS `DispatchContext` below (same `Arc`) — `spawn_terminal`
    // (and any other `use_tmux: false` spawn path) populates this from here, and
    // `session:open`'s WS handler reads it from there. Without sharing the SAME
    // instance, a plain ("useTmux" unchecked) terminal session can never attach.
    let direct_streams: DirectStreamRegistry =
        Arc::new(std::sync::Mutex::new(std::collections::HashMap::new()));

    let subagent_notify = vst_lifecycle::subagent_notify::SubagentNotifyHandle::new();
    // One instance of the live per-session state, for every route that spawns or
    // deletes sessions.
    let live = vst_routes::session_teardown::LiveSessions::new(
        direct_streams.clone(),
        subagent_notify.clone(),
    );
    let mut project_routes = ProjectRoutes::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
        opts.json_registry.clone(),
        opts.tmux.clone(),
        opts.port,
        live.clone(),
    )
    .with_paths(opts.paths.clone())
    .with_scm(scm.clone());
    let artifacts = vst_artifacts::ArtifactsHandle::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
        Arc::new(vst_artifacts::StoreResolver::new(
            opts.store.clone(),
            opts.paths.vst_home().clone(),
        )),
    );
    project_routes = project_routes.with_artifacts(artifacts.clone());
    let mut review = vst_review::ReviewHandle::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
        artifacts.clone(),
    );
    // The one bounded `notify` watcher for commented files and git state; a
    // failure to create it only turns live re-anchoring off.
    match vst_fswatch::path_watcher::PathWatcher::native() {
        Ok(watcher) => {
            review = review.with_watcher(
                watcher,
                Arc::new(vst_artifacts::StoreResolver::new(
                    opts.store.clone(),
                    opts.paths.vst_home().clone(),
                )),
            );
        }
        Err(e) => {
            tracing::warn!(
                "[vst] comment file watcher unavailable, anchors update on restart only: {e}"
            );
        }
    }
    // Rich Chat sends, queued-turn cancels and scheduled fires reach the comments
    // owner only through this `vst-types` seam (no `vst-agents` edge).
    opts.json_registry
        .set_comment_sends(Arc::new(review.clone()));
    let worktree_routes = WorktreeRoutes::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
        opts.json_registry.clone(),
        opts.tmux.clone(),
        opts.port,
        scm.clone(),
        live.clone(),
    );
    let ds_for_routes = diffstat_poller.clone();
    let mut worktree_routes = worktree_routes
        .with_artifacts(artifacts.clone())
        .with_diffstats_fn(Arc::new(move || {
            let ds = ds_for_routes.clone();
            Box::pin(async move { ds.snapshot().await })
        }));
    worktree_routes.paths = opts.paths.clone();
    project_routes = project_routes.with_file_search(worktree_routes.file_search.clone());

    let enter_is_send_now = Arc::new(AtomicBool::new(
        vst_routes::settings::load_enter_is_send_now(&opts.paths),
    ));
    let notify_deps: Arc<dyn NotifyDeps> = Arc::new(ProductionNotifyDeps {
        store: opts.store.clone(),
        json_registry: opts.json_registry.clone(),
        enter_is_send_now: enter_is_send_now.clone(),
    });
    subagent_notify.set_deps(notify_deps.clone());
    spawn_subagent_notify_listener(
        subagent_notify.clone(),
        opts.broadcaster.clone(),
        notify_deps,
        enter_is_send_now,
    );
    let attachment_registry = vst_ws::state::attachment_registry::AttachmentRegistry::new();
    let model_catalog = vst_routes::model_catalog::ModelCatalog::default();
    let json_unsupported = Arc::new(json_unsupported_cli);

    // The single Terminal delivery owner. The comments owner gets its outcomes
    // (finishing or cancelling a row's send) and its paste body (the comment
    // block, read from the send at fire time); it gets the handle for sends.
    let terminal_delivery = vst_routes::terminal_delivery::build_terminal_delivery(
        opts.store.clone(),
        opts.broadcaster.clone(),
        Arc::new(opts.tmux.clone()),
        Some(review.terminal_observer()),
    )
    .with_paste_body(review.paste_body());
    // Worktree / project deletes purge schedule rows too: they go through the
    // handle so each removed session's jobs stop and its outcome is reported.
    project_routes = project_routes.with_terminal_delivery(terminal_delivery.clone());
    worktree_routes = worktree_routes.with_terminal_delivery(terminal_delivery.clone());
    review.attach_terminal(vst_review::TerminalWiring {
        delivery: terminal_delivery.clone(),
        resolver: vst_routes::terminal_delivery::target_resolver(opts.store.clone()),
    });

    let session_routes = SessionRoutes {
        store: opts.store.clone(),
        broadcaster: opts.broadcaster.clone(),
        json_registry: opts.json_registry.clone(),
        live: live.clone(),
        tmux: opts.tmux.clone(),
        daemon_port: opts.port,
        json_unsupported,
        attachment_registry: attachment_registry.clone(),
        model_catalog: model_catalog.clone(),
        handoff_timeout: vst_routes::sessions::DEFAULT_HANDOFF_TIMEOUT,
        reset_cancels: Default::default(),
        terminal_delivery: terminal_delivery.clone(),

        accounts: None,
    };

    let attachment_routes =
        AttachmentRoutes::new(opts.store.clone(), opts.paths.clone(), attachment_registry);
    let mode_routes = ModeRoutes::new(opts.store.clone(), opts.broadcaster.clone())
        .with_model_catalog(model_catalog)
        .with_paths(opts.paths.clone());
    let settings_routes = SettingsRoutes::with_store(
        opts.paths.clone(),
        opts.broadcaster.clone(),
        opts.store.clone(),
    );
    let oobe_routes = OobeRoutes::new(
        mode_routes.clone(),
        settings_routes.clone(),
        opts.broadcaster.clone(),
        opts.paths.clone(),
    );
    // Reads the shared skill catalog singleton (seeded from user settings at
    // startup, see `main.rs`'s "Skill catalog" block) — no path config here.
    let skills_routes = SkillsRoutes::new();
    let ordered_lists_routes =
        OrderedListsRoutes::new(opts.store.clone(), opts.broadcaster.clone());
    let folder_routes = FolderRoutes::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
        opts.paths.clone(),
    );
    let layout_routes = LayoutRoutes::new(opts.store.clone(), opts.broadcaster.clone());
    let limits_routes = LimitsRoutes::new(opts.limits.clone(), opts.store.clone());
    let fs_routes = FsRoutes::new();

    let auth_routes = if let Some(ref auth_state) = opts.auth_state {
        let persist = opts
            .persist_epoch
            .clone()
            .unwrap_or_else(|| Arc::new(|_| Box::pin(async { Ok(()) })));
        Some(AuthRoutes::new(auth_state.clone(), persist).with_ws_hub(ws_hub.clone()))
    } else {
        None
    };

    let mobile_auth_routes = MobileAuthRoutes::new(
        opts.auth_state.clone(),
        code_store.clone(),
        opts.port,
        opts.no_auth,
    )
    .with_network_flag(opts.network.flag())
    .with_store(opts.store.clone())
    .with_ws_hub(ws_hub.clone())
    .with_machine(machine.clone());

    let tailscale_routes =
        TailscaleRoutes::new(code_store.clone(), opts.port).with_machine(machine.clone());
    let lsp_manager = LspManager::new(opts.paths.vst_home().clone());
    let lsp_routes = LspRoutes::new(opts.store.clone(), opts.paths.clone(), lsp_manager);

    let paths_for_ws = opts.paths.clone();
    let store_for_ws = opts.store.clone();
    let vibes_root = std::env::var_os("VST_VIBES_ROOT")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join("vibes")))
        .unwrap_or_else(|| opts.paths.vst_home().join("vibes-folders"));
    let vibes_root_for_ws = vibes_root.clone();
    let worktree_path_resolver = Arc::new(move |id: &str, scope: WatchScope| {
        let projects = || futures::executor::block_on(store_for_ws.get_all_projects());
        match scope {
            WatchScope::Vibe => {
                futures::executor::block_on(store_for_ws.get_vibe(id)).and_then(|vibe| {
                    vst_vibes::folder_guard::canonical_vibe_root(
                        &vibes_root_for_ws,
                        std::path::Path::new(&vibe.folder),
                    )
                })
            }
            WatchScope::Project => projects()
                .into_iter()
                .find(|p| p.id == id)
                .map(|p| PathBuf::from(&p.absolute_path)),
            WatchScope::Worktree => {
                for p in projects() {
                    for w in p.worktrees {
                        if w.id == id {
                            return Some(paths_for_ws.worktree_path(&p.id, &w.id));
                        }
                    }
                }
                None
            }
        }
    });

    let watchers: WatcherRegistry = Arc::new(std::sync::Mutex::new(Default::default()));

    let page_files: Arc<dyn vst_browser::PageFileReader> = Arc::new(
        crate::browser_routes::DaemonPageFileReader::new(artifacts.clone()),
    );
    let browser_registry = Arc::new(
        vst_browser::BrowserRegistry::new(opts.network.subscribe(), page_files)
            .with_broadcaster(opts.broadcaster.clone())
            .with_daemon_port(opts.port)
            .with_port_range(browser_port_range())
            .with_tailscale_port(Arc::new(
                vst_lifecycle::tailscale_serve::TailscaleServePorts,
            )),
    );
    browser_registry.spawn_sweeper();

    let dispatch_ctx = DispatchContext {
        hub: ws_hub.clone(),
        store: opts.store.clone(),
        json_registry: opts.json_registry.clone(),
        broadcaster: opts.broadcaster.clone(),
        daemon_port: opts.port,
        // SAME `Arc` as `session_routes.direct_streams` above — see its comment.
        direct_streams: direct_streams.clone(),
        watchers,
        resolve_worktree_root: worktree_path_resolver,
        // SAME `Arc<FileSearchIndex>` as `worktree_routes.file_search` (Decision 4):
        // the WS layer (tree_watch's on_changed/on_deleted) and the HTTP layer
        // (WorktreeRoutes::file_search) must observe the same index instance.
        file_search: worktree_routes.file_search.clone(),
        tree_change_hook: Some(tree_hook),
        browser_focus_hook: Some(browser_registry.focus_hook()),
    };

    // Wallpaper catalog + image cache: the bundled snapshot is parsed at boot
    // (no network here); the fetcher is bounded and only ever reads URLs that
    // are already in that catalog.
    let wallpaper_catalog =
        vst_wallpapers::Catalog::bundled().expect("bundled wallpaper catalog is valid");
    let wallpapers = vst_wallpapers::WallpaperHandle::with_catalog(
        opts.paths.vst_home().join("cache").join("wallpapers"),
        Arc::new(vst_wallpapers::ReqwestFetcher::new(
            vst_wallpapers::FetchPolicy {
                allowed_hosts: wallpaper_catalog.hosts(),
                https_only: true,
                timeout: std::time::Duration::from_secs(15),
            },
        )),
        wallpaper_catalog,
    );

    let vibe_service = vst_vibes::VibeService::new(
        opts.store.clone(),
        opts.broadcaster.clone(),
        vibes_root.clone(),
        opts.paths.vst_home().join("vibes"),
    );
    let space_routes = SpaceRoutes::new(opts.store.clone(), opts.broadcaster.clone());
    let vibe_routes = VibeRoutes {
        service: vibe_service,
        store: opts.store.clone(),
        broadcaster: opts.broadcaster.clone(),
        json_registry: opts.json_registry.clone(),
        live: live.clone(),
        tmux: opts.tmux.clone(),
        paths: vst_agents::paths::Paths::with_home(opts.paths.vst_home().clone()),
        artifacts: Some(artifacts.clone()),
        terminal_delivery: Some(terminal_delivery),
    };
    let origin_policy = OriginPolicy::from_env();
    let browser = crate::browser_routes::BrowserRouteState {
        registry: browser_registry,
        artifacts: artifacts.clone(),
        store: opts.store.clone(),
        paths: opts.paths.clone(),
        broadcaster: opts.broadcaster.clone(),
        ws_hub: ws_hub.clone(),
        pending_opens: Default::default(),
        origin_policy: origin_policy.clone(),
        no_auth: opts.no_auth,
        vibes_root,
    };

    let checkpoints =
        vst_checkpoints::CheckpointService::new(opts.store.clone(), opts.paths.vst_home());
    let mut state = AppState {
        port: opts.port,
        auth_state: opts.auth_state,
        no_auth: opts.no_auth,
        network: opts.network,
        origin_policy,
        stop_requested: opts.stop_requested,
        dist_path: opts
            .dist_path
            .map(|p| std::fs::canonicalize(&p).unwrap_or(p)),
        persist_epoch: opts.persist_epoch,
        store: opts.store,
        broadcaster: opts.broadcaster,
        json_registry: opts.json_registry,
        tmux: opts.tmux,
        started_at: opts.started_at,
        version: opts.version,
        paths: opts.paths,
        update: opts.update,
        ws_hub,
        machine,
        code_store,
        media_tickets: Default::default(),
        artifacts,
        checkpoints,
        wallpapers,
        browser,
        devices,
        device_watcher: None,
        review,
        draft_text,
        self_name,
        dashboard_grouping,
        dashboard_layout,
        accounts: None,
        mcp: None,
        pr_poller,
        scm: scm.clone(),
        diffstat_poller,
        focus_hints,
        health_routes,
        open_routes,
        project_routes,
        worktree_routes,
        folder_routes,
        layout_routes,
        space_routes,
        vibe_routes,
        session_routes,
        attachment_routes,
        mode_routes,
        settings_routes,
        oobe_routes,
        skills_routes,
        ordered_lists_routes,
        limits_routes,
        fs_routes,
        auth_routes,
        mobile_auth_routes,
        tailscale_routes,
        lsp_routes,
        dispatch_ctx,
        forward: Default::default(),
    };

    state.watch_device_sessions();
    state
}

impl axum::extract::FromRef<AppState> for crate::browser_routes::BrowserRouteState {
    fn from_ref(state: &AppState) -> Self {
        state.browser.clone()
    }
}

impl AppState {
    /// True when the daemon checks no token at all (`VST_NO_AUTH` sandbox).
    pub(crate) fn auth_is_off(&self) -> bool {
        self.no_auth || self.auth_state.is_none()
    }

    /// Install the accounts registry on every owner that needs it (Decision 11):
    /// `SessionRoutes`/`WorktreeRoutes`/`ProjectRoutes` resolve accounts and
    /// `JsonAgentRegistry` hands the `AccountPort` to Rich Chat sessions.
    ///
    /// Called by `run.rs` after `build_state` and BEFORE `router_from_state`, so
    /// no request is ever served without the registry. Kept off
    /// `BuildServerOptions` so every test's struct literal stays valid.
    pub fn install_accounts(&mut self, accounts: vst_accounts::AccountsHandle) {
        self.json_registry
            .set_account_port(std::sync::Arc::new(accounts.clone()));
        self.session_routes.accounts = Some(accounts.clone());
        self.worktree_routes.accounts = Some(accounts.clone());
        self.project_routes.accounts = Some(accounts.clone());
        self.accounts = Some(accounts);
        // The watcher holds its own clone of `session_routes`.
        self.watch_device_sessions();
    }

    /// Lets go of devices as their sessions end. One watcher, on the current
    /// devices owner.
    fn watch_device_sessions(&mut self) {
        let watcher = crate::device_control::watch_sessions(self);
        if let Some(old) = self.device_watcher.replace(watcher) {
            old.abort();
        }
    }

    /// Replace the devices owner. Integration tests swap in the scripted one.
    #[must_use]
    pub fn with_devices(mut self, devices: vst_devices::DeviceService) -> Self {
        spawn_device_events(&devices, self.broadcaster.clone());
        self.devices = devices;
        self.watch_device_sessions();
        self
    }

    /// Replace the wallpaper owner (catalog + image cache). Integration tests
    /// swap in a fake [`vst_wallpapers::ImageFetcher`] so the routes can be
    /// exercised without touching an upstream CDN.
    #[must_use]
    pub fn with_wallpapers(mut self, wallpapers: vst_wallpapers::WallpaperHandle) -> Self {
        self.wallpapers = wallpapers;
        self
    }
}

/// Build the full Axum router.
pub fn build_app(opts: BuildServerOptions) -> Router {
    router_from_state(build_state(opts))
}

/// Assemble the router around an already-built [`AppState`]. `run.rs` uses this
/// (via `build_state`) so it can start background services off the state's
/// routes; tests keep using [`build_app`], which starts none.
pub fn router_from_state(state: AppState) -> Router {
    // CORS configuration: allow allowed origins, allow headers and methods
    let cors_policy = state.origin_policy.clone();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(
            move |origin: &HeaderValue, parts: &axum::http::request::Parts| {
                origin_header_allowed(&cors_policy, origin, &parts.headers)
            },
        ))
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::HEAD,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            HeaderName::from_static(CSRF_HEADER),
        ]);

    // All REST API routes live under /api so every client — Tauri (absolute
    // URL), browser via Vite proxy (no rewrite needed), Tailscale/LAN/prod
    // (relative /api/…) — uses the same path convention without any
    // prefix-stripping tricks.
    let api = Router::new()
        // Daemon lifecycle
        .route("/daemon/stop", post(handle_daemon_stop))
        // Open
        .route("/open", post(handle_open))
        // Projects
        .route(
            "/projects",
            get(handle_list_projects).post(handle_create_project),
        )
        .route("/projects/create", post(handle_create_new_project))
        .route("/projects/:id/branches", get(handle_list_project_branches))
        .route("/projects/:id/map", get(handle_get_project_map))
        .route(
            "/projects/:id",
            get(handle_get_project)
                .patch(handle_patch_project)
                .delete(handle_delete_project),
        )
        .route(
            "/projects/:id/lsp-enabled",
            patch(handle_patch_project_lsp_enabled),
        )
        .route("/projects/:id/pin", patch(handle_project_pin))
        .route(
            "/projects/:id/icon",
            get(handle_get_project_icon).post(handle_post_project_icon),
        )
        .route("/projects/:id/tree", get(handle_project_tree))
        .route("/projects/:id/file-list", get(handle_project_file_list))
        .route("/projects/:id/file-search", get(handle_project_file_search))
        .route("/projects/:id/search", get(handle_project_search))
        .route("/projects/:id/files/*path", get(handle_project_get_file))
        .route("/projects/:id/stat/*path", get(handle_project_stat))
        .route(
            "/projects/:id/artifacts/:artifact_id/stat",
            get(handle_project_artifact_stat),
        )
        .route(
            "/projects/:id/changed-paths",
            get(handle_project_changed_paths),
        )
        .route("/projects/:id/gutter/*path", get(handle_project_gutter))
        .route("/projects/:id/diff/*path", get(handle_project_diff))
        .route("/projects/:id/commits", get(handle_project_commits))
        .route("/projects/:id/submodules", get(handle_project_submodules))
        .route("/projects/:id/lsp/status", get(handle_project_lsp_status))
        .route(
            "/projects/:id/lsp/restart",
            post(handle_project_lsp_restart),
        )
        .route(
            "/projects/:id/lsp/statuses",
            get(handle_project_lsp_statuses),
        )
        .route(
            "/projects/:id/lsp/definition",
            post(handle_project_lsp_definition),
        )
        .route("/projects/:id/lsp/hover", post(handle_project_lsp_hover))
        .route(
            "/projects/:id/lsp/references",
            post(handle_project_lsp_references),
        )
        .route("/projects/:id/lsp/outline", get(handle_project_lsp_outline))
        .route(
            "/projects/:id/lsp/external-file/:token",
            get(handle_project_lsp_external_file),
        )
        .route("/projects/:id/git-init", post(handle_git_init))
        .route("/projects/:id/folders", get(handle_project_folders))
        .route("/projects/:id/base-order", put(handle_project_base_order))
        .route("/folders/pin", patch(handle_folder_pin))
        .route("/folders/hide", patch(handle_folder_hide))
        .route(
            "/bases/layout",
            get(handle_get_base_layout).put(handle_put_base_layout),
        )
        .route(
            "/projects/:id/open-files",
            get(handle_project_list_open_files)
                .post(handle_project_open_file_durable)
                .delete(handle_project_close_file_durable),
        )
        .route(
            "/projects/:id/resolve-link",
            post(handle_project_resolve_link),
        )
        .route(
            "/projects/:id/resolve-refs",
            post(handle_project_resolve_refs),
        )
        // Worktrees
        .route(
            "/worktrees",
            get(handle_list_worktrees).post(handle_create_worktree),
        )
        .route("/worktrees/disk-usage", get(handle_worktrees_disk_usage))
        .route("/worktrees/diffstats", get(handle_worktrees_diffstats))
        .route("/worktrees/:id/pin", patch(handle_worktree_pin))
        .route("/worktrees/:id/hide", patch(handle_worktree_hide))
        .route(
            "/worktrees/:id/lsp-enabled",
            patch(handle_patch_worktree_lsp_enabled),
        )
        .route("/worktrees/:id/rename", patch(handle_worktree_rename))
        .route(
            "/worktrees/:id/permissions",
            patch(handle_patch_worktree_permissions),
        )
        // Vibes
        .route("/vibes", get(handle_list_vibes).post(handle_create_vibe))
        .route(
            "/vibes/:id",
            get(handle_get_vibe)
                .patch(handle_patch_vibe)
                .delete(handle_delete_vibe),
        )
        .route("/vibes/:id/tree", get(handle_vibe_tree))
        .route("/vibes/:id/files/*path", get(handle_vibe_get_file))
        .route("/vibes/:id/stat/*path", get(handle_vibe_stat))
        .route(
            "/vibes/:id/artifacts/:artifact_id/stat",
            get(handle_vibe_artifact_stat),
        )
        .route("/vibes/:id/resolve-link", post(handle_vibe_resolve_link))
        .route("/vibes/:id/delete-preview", get(handle_vibe_delete_preview))
        .route("/vibes/:id/pin", patch(handle_vibe_pin))
        .route(
            "/vibes/:id/permissions",
            patch(handle_patch_vibe_permissions),
        )
        .route(
            "/vibes/:id/about",
            get(handle_get_vibe_about).put(handle_put_vibe_about),
        )
        .route(
            "/vibes/:id/memory",
            get(handle_list_vibe_memory).post(handle_add_vibe_memory),
        )
        .route(
            "/vibes/:id/memory/:entry_id",
            patch(handle_replace_vibe_memory).delete(handle_delete_vibe_memory),
        )
        .route("/vibes/:id/topics", get(handle_list_vibe_topics))
        .route(
            "/vibes/:id/topics/:name",
            get(handle_get_vibe_topic)
                .put(handle_put_vibe_topic)
                .delete(handle_delete_vibe_topic),
        )
        .route("/vibes/:id/external/keep", post(handle_vibe_external_keep))
        .route(
            "/vibes/:id/external/revert",
            post(handle_vibe_external_revert),
        )
        // Spaces
        .route("/spaces", get(handle_list_spaces).post(handle_create_space))
        .route(
            "/spaces/:id",
            get(handle_get_space)
                .patch(handle_patch_space)
                .delete(handle_delete_space),
        )
        .route("/spaces/:id/pin", patch(handle_pin_space))
        .route("/spaces/:id/members", post(handle_add_space_member))
        .route(
            "/spaces/:id/members/:member_id",
            delete(handle_remove_space_member),
        )
        .route(
            "/spaces/:id/members/order",
            put(handle_reorder_space_members),
        )
        .route("/spaces/:id/open", post(handle_open_space))
        .route("/worktrees/:id/reorder", patch(handle_worktree_reorder))
        .route("/projects/:id/worktree-order", put(handle_worktree_order))
        .route("/worktrees/:id/folders", get(handle_worktree_folders))
        .route("/worktrees/:id/base-order", put(handle_worktree_base_order))
        .route("/worktrees/:id/done", post(handle_worktree_done))
        .route("/worktrees/:id", delete(handle_delete_worktree))
        .route("/worktrees/:id/tree", get(handle_worktree_tree))
        .route("/worktrees/:id/file-list", get(handle_worktree_file_list))
        .route("/worktrees/:id/search", get(handle_worktree_search))
        .route(
            "/worktrees/:id/file-search",
            get(handle_worktree_file_search),
        )
        .route("/worktrees/:id/files/*path", get(handle_worktree_get_file))
        .route("/worktrees/:id/stat/*path", get(handle_worktree_stat))
        .route(
            "/worktrees/:id/artifacts/:artifact_id/stat",
            get(handle_worktree_artifact_stat),
        )
        .route("/worktrees/:id/gutter/*path", get(handle_worktree_gutter))
        .route("/worktrees/:id/diff/*path", get(handle_worktree_diff))
        .route(
            "/worktrees/:id/changed-paths",
            get(handle_worktree_changed_paths),
        )
        .route("/worktrees/:id/diffstat", get(handle_worktree_diffstat))
        .route("/worktrees/:id/commits", get(handle_worktree_commits))
        .route("/worktrees/:id/submodules", get(handle_worktree_submodules))
        .route("/worktrees/:id/pr", get(handle_worktree_pr))
        .route("/worktrees/:id/focus", post(handle_worktree_focus))
        .route("/worktrees/:id/open-file", post(handle_worktree_open_file))
        .route(
            "/worktrees/:id/resolve-link",
            post(handle_worktree_resolve_link),
        )
        .route(
            "/worktrees/:id/resolve-refs",
            post(handle_worktree_resolve_refs),
        )
        .route(
            "/worktrees/:id/pending-file-opens",
            get(handle_worktree_get_pending_file_opens)
                .delete(handle_worktree_delete_pending_file_opens),
        )
        .route("/worktrees/:id/lsp/status", get(handle_worktree_lsp_status))
        .route(
            "/worktrees/:id/lsp/restart",
            post(handle_worktree_lsp_restart),
        )
        .route(
            "/worktrees/:id/lsp/statuses",
            get(handle_worktree_lsp_statuses),
        )
        .route(
            "/worktrees/:id/lsp/definition",
            post(handle_worktree_lsp_definition),
        )
        .route("/worktrees/:id/lsp/hover", post(handle_worktree_lsp_hover))
        .route(
            "/worktrees/:id/lsp/references",
            post(handle_worktree_lsp_references),
        )
        .route(
            "/worktrees/:id/lsp/outline",
            get(handle_worktree_lsp_outline),
        )
        .route(
            "/worktrees/:id/lsp/external-file/:token",
            get(handle_worktree_lsp_external_file),
        )
        .route(
            "/worktrees/:id/open-files",
            get(handle_worktree_list_open_files)
                .post(handle_worktree_open_file_durable)
                .delete(handle_worktree_close_file_durable),
        )
        // Sessions
        .route(
            "/sessions",
            get(handle_list_sessions).post(handle_create_session),
        )
        .route("/sessions/wait", get(handle_wait_sessions))
        .route(
            "/sessions/:id",
            get(handle_get_session).delete(handle_delete_session),
        )
        .route("/sessions/:id/output", get(handle_session_output))
        .route("/sessions/:id/spawns", get(handle_session_spawns))
        .route("/sessions/:id/draft", patch(handle_patch_session_draft))
        .route("/sessions/:id/start", post(handle_start_session))
        .route("/sessions/:id/pin", patch(handle_pin_session))
        .route("/sessions/:id/rename", patch(handle_rename_session))
        .route("/sessions/:id/reorder", patch(handle_reorder_session))
        .route("/sessions/:id/delink", patch(handle_delink_session))
        .route("/sessions/:id/parent", patch(handle_patch_session_parent))
        .route("/sessions/:id/done", post(handle_done_session))
        .route("/sessions/:id/undone", post(handle_undone_session))
        .route("/sessions/:id/viewed", post(handle_view_session))
        .route("/sessions/:id/resume", post(handle_resume_session))
        .route("/sessions/:id/reset", post(handle_reset_session))
        .route("/sessions/:id/reset/cancel", post(handle_cancel_reset))
        .route("/sessions/:id/handoff", post(handle_handoff_session))
        .route("/sessions/:id/send", post(handle_send_session))
        .route("/sessions/:id/chat", post(handle_chat_session))
        .route(
            "/sessions/:id/chat/dismiss-notice",
            post(handle_dismiss_notice),
        )
        .route(
            "/sessions/:id/chat/promote-notice",
            post(handle_promote_notice),
        )
        .route("/sessions/:id/chat/stop", post(handle_stop_active_turn))
        .route(
            "/sessions/:id/chat/stop/:turnId",
            post(handle_stop_active_turn_with_id),
        )
        .route(
            "/sessions/:id/chat/queue/:turnId",
            delete(handle_cancel_queued_turn),
        )
        .route(
            "/sessions/:id/chat/queue/:turnId/edit",
            post(handle_edit_queued_turn),
        )
        .route(
            "/sessions/:id/chat/queue/:turnId/resubmit",
            post(handle_resubmit_queued_turn),
        )
        .route(
            "/sessions/:id/chat/queue/:turnId/promote",
            post(handle_promote_queued_turn),
        )
        .route("/sessions/:id/chat/model", patch(handle_patch_chat_model))
        .route("/sessions/:id/mode", patch(handle_patch_session_mode))
        .route("/sessions/:id/channel", patch(handle_patch_session_channel))
        .route(
            "/sessions/:id/transcript",
            get(handle_get_session_transcript),
        )
        .route(
            "/sessions/:id/transcript/outline",
            get(transcript_outline_route::handle_get_session_transcript_outline),
        )
        .route(
            "/sessions/:id/transcript/outline/window",
            get(transcript_outline_route::handle_get_session_transcript_outline_window),
        )
        .route(
            "/sessions/:id/transcript/search",
            get(transcript_search_route::handle_search_session_transcript),
        )
        .route("/sessions/:id/meta", get(handle_get_session_meta))
        .route(
            "/sessions/:id/permissions",
            get(handle_get_session_permissions).patch(handle_patch_session_permissions),
        )
        .route(
            "/sessions/:id/permissions/requests/:requestId/answer",
            post(handle_answer_session_permission),
        )
        .route(
            "/sessions/:id/permissions/allowed/:kind",
            delete(handle_delete_session_allowed_kind),
        )
        .route(
            "/sessions/:id/permissions/restart",
            post(handle_restart_session_permissions),
        )
        .route(
            "/sessions/:id/tasks/:taskId/output",
            get(tasks_route::handle_get_task_output),
        )
        // Scheduled messages
        .route(
            "/sessions/:id/schedule",
            post(handle_schedule_create).get(handle_schedule_list),
        )
        .route(
            "/sessions/:id/schedule/:msgId",
            delete(handle_schedule_cancel),
        )
        .route(
            "/sessions/:id/schedule/:msgId/edit",
            post(handle_schedule_edit),
        )
        .route(
            "/sessions/:id/schedule/:msgId/retry",
            post(handle_schedule_retry),
        )
        .route(
            "/sessions/:id/schedule/:msgId/dismiss",
            post(handle_schedule_dismiss),
        )
        .route(
            "/sessions/:id/schedule/:msgId/send-now",
            post(handle_schedule_send_now),
        )
        // Attachments
        //
        // `route_layer` (not `layer`) so this only widens the limit for this
        // exact route, not the whole router. Without it, axum's `Multipart`
        // extractor applies its own DEFAULT_LIMIT (2 MiB, via
        // `RequestExt::with_limited_body`) BEFORE the handler ever runs,
        // regardless of the handler's own MAX_FILE_BYTES/MAX_BODY_BYTES
        // streaming checks below — so a 5 MB file (well under the intended
        // 20 MB per-file cap) would 400 with a generic "invalid multipart
        // body" error, never reaching this handler's own 413 messaging.
        // Sized to MAX_BODY_BYTES (25 MB), the same overall cap the handler
        // already enforces.
        .route(
            "/sessions/:id/attachments",
            post(handle_upload_attachments)
                .route_layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route(
            "/sessions/:id/attachments/:uploadId",
            delete(handle_delete_attachment),
        )
        // Modes
        .route("/supported-clis", get(handle_supported_clis))
        .route("/cli-models", get(handle_cli_models))
        .route("/modes", get(handle_get_modes).post(handle_create_mode))
        .route(
            "/modes/:id",
            put(handle_update_mode).delete(handle_delete_mode),
        )
        .route("/modes/:cli/starter-bundle", post(handle_starter_bundle))
        // OOBE
        .route("/oobe/state", get(handle_oobe_state))
        .route("/oobe/step1", post(handle_oobe_step1))
        .route("/oobe/step2", post(handle_oobe_step2))
        .route(
            "/oobe/detect-and-bundle",
            post(handle_oobe_detect_and_bundle),
        )
        .route("/oobe/complete", post(handle_oobe_complete))
        // Doctor
        .route("/doctor", get(handle_doctor))
        .route(
            "/doctor/orphan-sessions/:name/kill",
            post(handle_doctor_kill_orphan_session),
        )
        // Settings
        .route(
            "/settings",
            get(handle_get_settings).patch(handle_patch_settings),
        )
        // Skills
        .route("/skills", get(handle_get_skills))
        // LSP language survey (host-wide, read-only)
        .route("/lsp/languages", get(handle_lsp_languages))
        // Ordered lists
        .route(
            "/user/ordered-lists/:scopeKey",
            get(handle_get_ordered_list).put(handle_put_ordered_list),
        )
        // Harness limits
        .route("/limits", get(handle_get_limits))
        .route("/limits/refresh", post(handle_refresh_limits))
        .route("/limits/slots", put(handle_put_limit_slots))
        // Filesystem
        .route("/fs/check", get(handle_fs_check))
        .route("/fs/complete", get(handle_fs_complete))
        // Auth
        .route("/auth/logout", post(handle_auth_logout))
        .route("/auth/sessions", get(handle_auth_sessions))
        .route(
            "/auth/sessions/:id/revoke",
            post(handle_auth_revoke_session),
        )
        .route("/auth/revoke-browser", post(handle_auth_revoke_browser))
        // Mobile Auth & Tunnel
        .route("/auth/tunnel/enable", post(handle_auth_tunnel_enable))
        .route("/auth/tunnel/disable", post(handle_auth_tunnel_disable))
        .route("/auth/tunnel/status", get(handle_auth_tunnel_status))
        .route("/auth/local-qr", post(handle_auth_local_qr))
        .route(
            "/auth/network",
            get(handle_auth_network_get).put(handle_auth_network_put),
        )
        .route("/auth/mobile-qr", post(handle_auth_mobile_qr))
        .route("/auth/continue/mint", post(handle_auth_continue_mint))
        // Tailscale
        .route("/tailscale/status", get(handle_tailscale_status))
        .route(
            "/tailscale/serve/enable",
            post(handle_tailscale_serve_enable),
        )
        .route(
            "/tailscale/serve/disable",
            post(handle_tailscale_serve_disable),
        )
        .route("/tailscale/up", post(handle_tailscale_up))
        .route("/tailscale/qr", get(handle_tailscale_qr))
        // Artifacts (thin handlers in artifact_routes.rs)
        .merge(crate::artifact_routes::routes())
        // Media tickets and ticket streaming (thin handlers in media_routes.rs)
        .merge(crate::media_routes::routes())
        // Comment threads (thin handlers in comment_routes.rs)
        .merge(crate::comment_routes::routes())
        // Fork, Revert and Undo (thin handlers in chat_history_routes.rs)
        .merge(crate::chat_history_routes::routes())
        // Machine and device identity (thin handlers in identity_routes.rs)
        .merge(crate::identity_routes::routes())
        // Devices (thin handlers in device_routes.rs)
        .merge(crate::device_routes::routes())
        .merge(crate::device_control::routes())
        .merge(crate::device_capture::routes())
        // Draft text (thin handlers in draft_text/routes.rs)
        .merge(crate::draft_text::routes::routes())
        // Agent self-name (thin handler in self_name/routes.rs)
        .merge(crate::self_name::routes::routes())
        .merge(crate::dashboard_grouping::routes::routes())
        .merge(crate::dashboard_layout::routes::routes())
        // `/api/health` alias for the web UI's restart poll (auth-exempt).
        .route("/health", get(handle_health))
        .merge(crate::update::routes::router())
        // Accounts (thin handlers in account_routes.rs)
        .merge(crate::account_routes::routes())
        // Wallpaper catalog + images (thin handlers in wallpaper_routes.rs)
        .merge(crate::wallpaper_routes::routes())
        // In-app browser targets & screenshots (thin handlers in browser_routes.rs)
        .merge(crate::browser_routes::routes::<AppState>())
        // Port tunnel and its allowed ports
        .merge(crate::browser_ports::routes())
        .merge(crate::browser_forward::routes())
        // MCP server settings, connect code and apps (`mcp/ui_routes.rs`)
        .merge(crate::mcp::ui_routes::routes());

    let mcp = state.mcp.clone();
    let router = Router::new()
        // Utility & protocol routes stay at root (not under /api)
        .route("/health", get(handle_health))
        .route("/mobile-auth", get(handle_mobile_auth))
        .route("/continue", get(handle_continue_redeem))
        .route("/ws", get(handle_ws_upgrade))
        // Device video and input; gated like `/ws` in its handler.
        .route("/ws/device", get(crate::device_ws::handle_device_ws))
        // All REST API routes under /api
        .nest("/api", api)
        // Fallback for static SPA / dist
        .fallback(handle_fallback)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ))
        .layer(cors)
        // Outermost: refuse non-loopback peers while network access is off
        // (Decision 2) — covers keep-alive HTTP that survives a listener swap.
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            network_peer_gate,
        ))
        .with_state(state);

    // The public MCP process's routes, merged after every layer above: they
    // accept only its own secret, never a daemon token.
    match mcp {
        Some(handle) => router.merge(crate::mcp::internal_routes::router(handle)),
        None => router,
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth Middleware & Helpers
// ─────────────────────────────────────────────────────────────────────────────

/// Header the web UI adds to every state-changing request. Cookie-authenticated
/// requests without it are refused (see `csrf_blocked`): a cross-site page cannot
/// set a custom header without a CORS preflight, which `origin_policy` denies.
pub const CSRF_HEADER: &str = "x-vst-csrf";

fn origin_header_allowed(policy: &OriginPolicy, origin: &HeaderValue, headers: &HeaderMap) -> bool {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    origin
        .to_str()
        .map(|o| policy.origin_allowed(o, host))
        .unwrap_or(false)
}

/// True when a cookie-authenticated request (no `Authorization: Bearer`) is
/// cross-/same-site per `Sec-Fetch-Site`, or is state-changing without the CSRF header. Bearer callers
/// (desktop, CLI) carry credentials a browser never attaches on its own.
fn csrf_blocked(method: &Method, headers: &HeaderMap) -> bool {
    let has_bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|t| !t.trim().is_empty());
    if has_bearer {
        return false;
    }
    // Any method: a browser that says the request came from another site —
    // `same-site` includes another port on localhost, which `SameSite` cannot
    // separate — must not ride the cookie, even for no-cors GETs (<img>,
    // <script>) that carry no `Origin`. Absent header (old browsers, non-browser
    // clients) falls through to the header check below.
    let fetch_site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    if matches!(fetch_site, Some("cross-site" | "same-site")) {
        return true;
    }
    !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
        && !headers.contains_key(CSRF_HEADER)
}

/// The desktop (`Tauri`) and `vst` command (`Cli`) tokens are stored in
/// `config.json` and only used by programs on this machine, which talk to the
/// daemon directly over loopback. Refuse them when the
/// request came through a tunnel/reverse proxy (`cf-connecting-ip`,
/// `x-forwarded-*`) or from a non-loopback peer, so a copy that leaks off
/// the machine is useless. A missing `ConnectInfo` (tests) counts as loopback.
fn local_token_off_machine(scope: TokenScope, headers: &HeaderMap, peer: Option<IpAddr>) -> bool {
    matches!(scope, TokenScope::Tauri | TokenScope::Cli) && came_from_off_machine(headers, peer)
}

/// Came through a tunnel/reverse proxy or from a non-loopback peer. Guards
/// local-only credentials: the desktop and CLI tokens, and media tickets.
pub(crate) fn came_from_off_machine(headers: &HeaderMap, peer: Option<IpAddr>) -> bool {
    headers.contains_key("cf-connecting-ip")
        || headers.contains_key("x-forwarded-for")
        || headers.contains_key("x-forwarded-host")
        || peer.is_some_and(|ip| !ip.is_loopback())
}

/// `/api/media/<one segment>`: the ticket in the path is the credential.
fn is_media_ticket_path(path: &str) -> bool {
    path.strip_prefix("/api/media/")
        .is_some_and(|ticket| !ticket.is_empty() && !ticket.contains('/'))
}

/// Check if an origin is local (tauri:// or localhost/loopback).
pub fn is_local_origin(origin: &str) -> bool {
    let Some((scheme, rest)) = origin.split_once("://") else {
        return false;
    };
    if scheme == "tauri" {
        return rest == "localhost" || rest.starts_with("localhost/");
    }
    if scheme != "http" && scheme != "https" {
        return false;
    }
    let host = if rest.starts_with('[') {
        if let Some(end) = rest.find(']') {
            &rest[1..end]
        } else {
            return false;
        }
    } else {
        rest.split(':').next().unwrap_or("")
    };
    let host = host.split('/').next().unwrap_or("");

    if host == "localhost" || host == "tauri.localhost" {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return ip.is_loopback();
    }
    false
}

/// Decide remote-ness for tunnel, QR, and continue routes (P8).
/// A request is considered remote if:
/// - Arrived via Cloudflare tunnel (`cf-connecting-ip` present)
/// - Peer IP is known and not loopback
/// - Token scope is Mobile
/// - Origin header is present and not local
pub fn is_remote_request(req: &Request) -> bool {
    is_remote_parts(
        req.headers(),
        req.extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ci| ci.0.ip()),
        req.extensions().get::<TokenPayload>().map(|p| p.scope),
    )
}

/// The rules of [`is_remote_request`] over already-extracted parts, for
/// handlers that read headers / peer / scope via extractors. A missing peer
/// (tests, no `ConnectInfo`) counts as loopback.
pub fn is_remote_parts(
    headers: &HeaderMap,
    peer: Option<IpAddr>,
    scope: Option<TokenScope>,
) -> bool {
    if headers.contains_key("cf-connecting-ip") {
        return true;
    }
    if peer.is_some_and(|ip| !ip.is_loopback()) {
        return true;
    }
    if scope == Some(TokenScope::Mobile) {
        return true;
    }
    if let Some(origin_val) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !is_local_origin(origin_val) {
            return true;
        }
    }
    false
}

/// [`is_remote_parts`] plus `X-Forwarded-For`: whether the caller may be off
/// the daemon host. Use this for anything that acts on the host's own screen
/// (open/reveal a file). It only ever adds remote-ness, never removes it.
pub fn is_off_host(headers: &HeaderMap, peer: Option<IpAddr>, scope: Option<TokenScope>) -> bool {
    is_remote_parts(headers, peer, scope) || forwarded_off_host(headers)
}

/// A same-host reverse proxy (Vite's `xfwd`, a user's nginx) connects from
/// loopback; `X-Forwarded-For` names the real client. Any entry that is not
/// a loopback IP, or does not parse, is off the host (fails closed).
fn forwarded_off_host(headers: &HeaderMap) -> bool {
    headers
        .get_all("x-forwarded-for")
        .iter()
        .any(|v| match v.to_str() {
            Ok(s) => s.split(',').any(|e| {
                e.trim()
                    .parse::<IpAddr>()
                    .map_or(true, |ip| !ip.to_canonical().is_loopback())
            }),
            Err(_) => true,
        })
}

/// Extract authentication token from request headers or query params (P2).
///
/// Order of precedence:
/// 1. `Authorization: Bearer <token>`
/// 2. `?token=` query parameter (WS only)
/// 3. `vst_token` cookie
pub fn authenticate(headers: &HeaderMap, query_token: Option<&str>) -> Option<String> {
    if let Some(auth_hdr) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(token) = auth_hdr.strip_prefix("Bearer ") {
            let token = token.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }
    if let Some(q) = query_token {
        let token = q.trim();
        if !token.is_empty() {
            return Some(token.to_string());
        }
    }
    if let Some(cookie_hdr) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        if let Some(token) = parse_cookie_value(cookie_hdr, COOKIE_NAME) {
            let token = token.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }
    None
}

/// Outermost layer: while network access is off, any request from a known
/// non-loopback peer is refused with 403. Aborting the accept loop on a disable
/// doesn't close already-accepted sockets, so this is what actually cuts
/// lingering LAN HTTP keep-alive connections (Decision 2). A missing
/// `ConnectInfo` means loopback/test — allow, matching `is_remote_request`.
async fn network_peer_gate(
    State(state): State<AppState>,
    req: Request,
    next: axum::middleware::Next,
) -> Response {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip());
    if crate::network::should_cut(peer, state.network.is_enabled(), state.no_auth) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Network access is off." })),
        )
            .into_response();
    }
    next.run(req).await
}

async fn auth_middleware(
    State(state): State<AppState>,
    req: Request,
    next: axum::middleware::Next,
) -> Response {
    let mut req = req;
    let original_uri = req.uri().clone();
    let mut path = original_uri.path().to_string();
    let original_path = path.clone();

    // Vite dev proxy compatibility: rewrite /api/* -> /*
    if path.starts_with("/api/") {
        path = path[4..].to_string();
    } else if path == "/api" {
        path = "/".to_string();
    }

    if path != original_uri.path() {
        let mut parts = original_uri.into_parts();
        let query_str = parts.path_and_query.as_ref().and_then(|pq| pq.query());
        let new_pq = if let Some(q) = query_str {
            format!("{path}?{q}")
        } else {
            path.to_string()
        };
        if let Ok(pq) = new_pq.parse() {
            parts.path_and_query = Some(pq);
            if let Ok(uri) = Uri::from_parts(parts) {
                *req.uri_mut() = uri;
            }
        }
    }

    let method = req.method().clone();
    let headers = req.headers().clone();

    if state.auth_is_off() {
        // No-auth sandbox: same host-only origin test as the WebSocket (any port
        // on loopback/LAN/tailnet/tunnel hosts, never an arbitrary website).
        if state.no_auth {
            if let Some(origin_val) = headers.get(header::ORIGIN) {
                let allowed = origin_val
                    .to_str()
                    .is_ok_and(|o| state.origin_policy.origin_host_allowed(o));
                if !allowed {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(serde_json::json!({ "error": "Forbidden." })),
                    )
                        .into_response();
                }
            }
        }
        return next.run(req).await;
    }

    // Exempt routes (health, ws, mobile-auth, continue stay at root; logout is under /api).
    // Checked against original_path (before /api rewrite). `/api/health` and `/api/ws`
    // are also exempt: a Vite/tunnel proxy in front of the daemon reaches them with the
    // `/api` prefix, and 401-ing the reconnect probe during a disconnect would turn a
    // transient drop into a logged-out UI. `/ws` still authenticates in its own handler.
    let is_exempt = match (method.clone(), original_path.as_str()) {
        (Method::GET | Method::HEAD, "/health" | "/api/health") => true,
        (Method::GET | Method::HEAD, "/ws" | "/api/ws") => true,
        (Method::GET | Method::HEAD, "/mobile-auth") => true,
        (Method::GET | Method::HEAD, "/continue") => true,
        (Method::GET | Method::HEAD, p) if is_media_ticket_path(p) => true,
        (Method::POST, "/api/auth/logout" | "/auth/logout") => true,
        _ => false,
    };

    if is_exempt {
        // Exempt routes skip authentication, not the origin policy: a hostile
        // page must not be able to e.g. POST logout.
        if method == Method::POST {
            if let Some(origin_val) = headers.get(header::ORIGIN) {
                if !origin_header_allowed(&state.origin_policy, origin_val, &headers) {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(serde_json::json!({ "error": "Forbidden." })),
                    )
                        .into_response();
                }
            }
        }
        return next.run(req).await;
    }

    // SPA fallback exemption: any GET/HEAD that isn't an API or protocol path
    // falls through to handle_fallback (which serves the hardened dist). This
    // broadens the old "/, /index.html, /assets/*" list so every SPA deep link
    // renders the app's own login screen (via the client's checkAuthStatus) even with
    // an invalid/revoked token. `/api/*` is excluded by the ORIGINAL (pre-rewrite)
    // path so API routes stay token-protected; `/ws` and `/mobile-auth` keep their
    // explicit exemptions above and are additionally excluded here defensively.
    if (method == Method::GET || method == Method::HEAD)
        && !original_path.starts_with("/api/")
        && original_path != "/ws"
        && original_path != "/mobile-auth"
        && original_path != "/continue"
    {
        return next.run(req).await;
    }

    // Origin allowlist check: if Origin is present, must match allowlist (P3)
    if let Some(origin_val) = headers.get(header::ORIGIN) {
        if !origin_header_allowed(&state.origin_policy, origin_val, &headers) {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({ "error": "Forbidden." })),
            )
                .into_response();
        }
    }

    let auth_state = state.auth_state.as_ref().unwrap();

    let raw_token = match authenticate(&headers, None) {
        Some(tok) => tok,
        None => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "error": "Not authenticated." })),
            )
                .into_response();
        }
    };

    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip());
    match verify_token(&raw_token, auth_state) {
        VerifyResult::Ok { payload } if local_token_off_machine(payload.scope, &headers, peer) => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Forbidden." })),
        )
            .into_response(),
        VerifyResult::Ok { .. } if csrf_blocked(&method, &headers) => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Missing CSRF header." })),
        )
            .into_response(),
        VerifyResult::Ok { payload } => {
            req.extensions_mut().insert(payload);
            next.run(req).await
        }
        VerifyResult::Err { .. } => (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Not authenticated." })),
        )
            .into_response(),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// WebSocket Upgrade & Dispatch
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct WsQuery {
    token: Option<String>,
    /// What is connecting (browsers cannot set WS headers).
    client: Option<String>,
    #[serde(rename = "clientVersion")]
    client_version: Option<String>,
}

/// Who a WebSocket upgrade is, as every socket route judges it.
pub(crate) struct WsAuth {
    pub scope: Option<TokenScope>,
    pub token_id: Option<String>,
    pub issued_at: Option<i64>,
    pub expires_at: Option<i64>,
    /// The token was missing, invalid, expired or off-machine. `/ws` and
    /// `/ws/device` accept the upgrade and close with 4401 (browsers hide a 401);
    /// the port tunnel answers 401.
    pub rejected: bool,
}

/// The gate shared by `/ws`, `/ws/device` and the port tunnel. `Err` is the 403 for a hostile
/// Origin, refused before the upgrade.
#[allow(clippy::result_large_err)]
pub(crate) fn ws_gate(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
    peer: Option<IpAddr>,
) -> Result<WsAuth, Response> {
    // Origin allowlist check: reject hostile Origin before upgrade (P3).
    // No-auth sandbox builds (Vite rewrites Host, no token to fall back on) get
    // the host-name-only test: any port on a known host, never a random website.
    if let Some(origin_val) = headers.get(header::ORIGIN) {
        let allowed = if state.no_auth {
            origin_val
                .to_str()
                .is_ok_and(|o| state.origin_policy.origin_host_allowed(o))
        } else {
            origin_header_allowed(&state.origin_policy, origin_val, headers)
        };
        if !allowed {
            return Err((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({ "error": "Forbidden." })),
            )
                .into_response());
        }
    }

    let auth_state = state.auth_state.clone();
    let no_auth = state.no_auth;

    // WebSocket authentication gate
    let mut scope = None;
    let mut token_id = None;
    let mut token_issued_at = None;
    let mut token_expires_at = None;
    // True when a request presented a missing/invalid/expired token.
    // We still accept the upgrade, but immediately close the new socket
    // with the auth-expired code (4401) instead of returning a bare HTTP 401:
    // the browser sees a 401-before-upgrade as close code 1006, which the
    // client treats as an ordinary disconnect and reconnects forever.
    let mut auth_rejected = false;

    if let Some(ref auth_state) = auth_state {
        if !no_auth {
            if let Some(raw_token) = authenticate(headers, query_token) {
                if let VerifyResult::Ok { payload } = verify_token(&raw_token, auth_state) {
                    if local_token_off_machine(payload.scope, headers, peer) {
                        auth_rejected = true;
                    }
                    scope = Some(payload.scope);
                    token_issued_at = Some(payload.iat);
                    token_expires_at = payload.exp;
                    if let Some(dot) = raw_token.rfind('.') {
                        token_id = Some(raw_token[..dot].to_string());
                    }
                } else {
                    auth_rejected = true;
                }
            } else {
                auth_rejected = true;
            }
        }
    }

    Ok(WsAuth {
        scope,
        token_id,
        issued_at: token_issued_at,
        expires_at: token_expires_at,
        rejected: auth_rejected,
    })
}

async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    connect_info: Option<ConnectInfo<SocketAddr>>,
) -> Response {
    let peer = connect_info.map(|ci| ci.0.ip());
    let auth = match ws_gate(&state, &headers, query.token.as_deref(), peer) {
        Ok(auth) => auth,
        Err(refused) => return refused,
    };
    let WsAuth {
        scope,
        token_id,
        issued_at: token_issued_at,
        expires_at: token_expires_at,
        rejected: auth_rejected,
    } = auth;
    let no_auth = state.no_auth;

    // Record what a paired device says it is (update-only, never for auth).
    if !auth_rejected && matches!(scope, Some(TokenScope::Browser | TokenScope::Mobile)) {
        if let (Some(routes), Some(id)) = (state.auth_routes.as_ref(), token_id.as_deref()) {
            routes.note_client(
                id,
                &client_hints(
                    &headers,
                    query.client.as_deref(),
                    query.client_version.as_deref(),
                ),
            );
        }
    }

    let dispatch_ctx = state.dispatch_ctx.clone();
    let open_routes = state.open_routes.clone();

    // The live network flag, so `handle_socket` can close non-loopback peers
    // (`peer` None = loopback/test) the moment a disable lands (Decision 2 —
    // aborting the accept loop doesn't close already-accepted WebSockets).
    let network_rx = state.network.subscribe();

    ws.on_upgrade(move |socket| {
        handle_socket(
            socket,
            dispatch_ctx,
            open_routes,
            scope,
            token_id,
            token_issued_at,
            token_expires_at,
            auth_rejected,
            peer,
            network_rx,
            no_auth,
        )
    })
}

/// Queue depth per dispatch lane. Bounded on purpose: the read loop `await`s a
/// full lane, which throttles a client flooding one session instead of letting
/// it queue without limit in daemon memory. No lane worker depends on the read
/// loop making progress, so parking there cannot deadlock.
const LANE_QUEUE_CAP: usize = 256;

/// Hard cap on lanes per connection. Lane keys come from CLIENT-supplied
/// session ids and lanes are created before any lookup, so without a cap a
/// client could spin up a task + channel per garbage id it invents. Legitimate
/// use is bounded by the sessions in a worktree, orders of magnitude below this.
const MAX_LANES_PER_CONNECTION: usize = 256;

/// How long connection teardown waits for its lanes to drain before giving up
/// on them. A bounded race is better than an unbounded hang: without this, a
/// client that floods a lane and then disconnects could delay `conn.cleanup()`
/// — and therefore the `detach()` that kills this connection's
/// `tmux attach-session` clients — indefinitely, which is the phantom-client
/// leak class commit 6fcad49 fixed. On expiry the stragglers are aborted so
/// cleanup can proceed deterministically.
const LANE_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// One ordered dispatch worker for a connection: a bounded queue plus the task
/// draining it, so messages on the same lane are still handled strictly in
/// arrival order while different lanes progress independently.
struct DispatchLane {
    tx: mpsc::Sender<ClientMessage>,
    handle: tokio::task::JoinHandle<()>,
}

impl DispatchLane {
    fn spawn(conn: WsConnection, ctx: DispatchContext) -> Self {
        let (tx, mut rx) = mpsc::channel::<ClientMessage>(LANE_QUEUE_CAP);
        let handle = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                dispatch(&conn, &ctx, &msg).await;
            }
        });
        DispatchLane { tx, handle }
    }
}

/// The ordering lane a message belongs to, or `None` for message types handled
/// inline on the read loop.
///
/// Anything that can block (a tmux attach, a SQLite read, an inotify
/// registration) gets a lane keyed by the thing it actually contends for, so
/// unrelated work never queues behind it:
///
/// - `session:*` → one lane per session id. This is the close/open ordering
///   `WsConnection::with_session_lock` depends on, and it also keeps a
///   session's `input`/`resize` behind its own `open`.
/// - `chat:*` → a SEPARATE lane per session id (`chat:` prefix). Chat
///   open/close must not reorder against each other, but a chat snapshot read
///   has no interaction with that session's terminal attach, so the two run
///   concurrently.
/// - watcher messages → a single lane per connection. `file:`/`tree:`
///   watch/unwatch are refcounted per watch key, so a `watch` must never
///   overtake the `unwatch` that preceded it; one shared lane keeps all of them
///   ordered without blocking any session.
/// - everything else (`subscribe`/`unsubscribe`/`ping`/`debug:log`) → `None`:
///   their handlers are synchronous, so the read loop runs them itself.
///
/// Lanes deliberately live until the connection closes rather than being torn
/// down on `session:close`: removing a lane while its worker may still be
/// finishing that close would let the NEXT `session:open` for the same session
/// start on a fresh lane concurrently — exactly the close/open race the
/// ordering exists to prevent. An idle lane is one parked task.
fn dispatch_lane_key(msg: &ClientMessage) -> Option<String> {
    match msg {
        ClientMessage::SessionOpen { session_id, .. }
        | ClientMessage::SessionClose { session_id }
        | ClientMessage::SessionInput { session_id, .. }
        | ClientMessage::SessionResize { session_id, .. } => Some(format!("session:{session_id}")),
        ClientMessage::ChatOpen { session_id, .. } | ClientMessage::ChatClose { session_id } => {
            Some(format!("chat:{session_id}"))
        }
        ClientMessage::FileWatch { .. }
        | ClientMessage::FileUnwatch { .. }
        | ClientMessage::TreeWatch { .. }
        | ClientMessage::TreeUnwatch { .. } => Some("watch".to_string()),
        ClientMessage::Subscribe { .. }
        | ClientMessage::Unsubscribe { .. }
        | ClientMessage::Ping
        | ClientMessage::DebugLog { .. }
        | ClientMessage::BrowserPaneFocus { .. } => None,
    }
}

// Each parameter is a distinct piece of the accepted connection's context
// (dispatch wiring, auth scope/identity, token lifetime, rejection flag);
// bundling them into a struct just to satisfy this lint would obscure the
// single call site more than it would clarify it.
#[allow(clippy::too_many_arguments)]
async fn handle_socket(
    socket: WebSocket,
    dispatch_ctx: DispatchContext,
    open_routes: OpenRoutes,
    scope: Option<TokenScope>,
    token_id: Option<String>,
    token_issued_at: Option<i64>,
    token_expires_at: Option<i64>,
    auth_rejected: bool,
    peer: Option<IpAddr>,
    mut network_rx: watch::Receiver<bool>,
    no_auth: bool,
) {
    let (mut sender, mut receiver) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<WsCommand>();

    let buffered_amount = Arc::new(AtomicUsize::new(0));
    let ready_state = Arc::new(AtomicU8::new(1));
    let closed_state = Arc::new(std::sync::Mutex::new(None));

    let sink = AxumWsSink::new(
        tx,
        buffered_amount.clone(),
        ready_state.clone(),
        closed_state,
    );

    let conn = WsConnection::new(sink);
    conn.set_scope(scope);
    conn.set_token_id(token_id);
    conn.set_token_issued_at(token_issued_at);
    conn.set_token_expires_at(token_expires_at);

    dispatch_ctx.hub.register_connection(&conn);

    // The upgrade gate accepted the socket but the token was missing/invalid/
    // expired for a non-loopback client. Close it immediately with the
    // auth-expired code (4401) so the client shows the login screen rather than
    // treating it as a normal disconnect and reconnecting forever.
    if auth_rejected {
        close_auth_expired(&conn);
    }

    // While network access is off, a non-loopback peer that still reaches the
    // upgrade handler (e.g. a socket accepted before a disable landed) is cut
    // at connect with 4403 — it must never be handed a live stream. Loopback
    // (and no-auth sandboxes) are never cut (`should_cut`).
    if crate::network::should_cut(peer, *network_rx.borrow(), no_auth) {
        conn.sink().close(4403, "network access disabled");
    }

    // Watcher: when a disable lands after this connection was established, close
    // any non-loopback peer's socket with 4403 so the client stops reconnecting
    // (web-ui maps 4403 to offline rather than scheduling a reconnect). Aborted
    // in teardown so it can't outlive the connection.
    let net_watcher_conn = conn.clone();
    let net_watcher = tokio::spawn(async move {
        // Loopback (and no-auth) connections are never cut — nothing to watch.
        if no_auth || peer.map_or(true, |ip| ip.is_loopback()) {
            return;
        }
        while network_rx.changed().await.is_ok() {
            if crate::network::should_cut(peer, *network_rx.borrow(), no_auth) {
                net_watcher_conn
                    .sink()
                    .close(4403, "network access disabled");
                break;
            }
        }
    });

    // Replay pending navigate event if any
    if let Some(target) = open_routes.replay_navigate() {
        conn.send(vst_types::ws::ServerMessage::Navigate {
            project_id: target.project_id,
            worktree_id: target.worktree_id,
            dir: target.dir,
            space_id: target.space_id,
            new_window: false,
        });
    }

    // Outbound forwarder task
    let buf_clone = buffered_amount.clone();
    let rstate_clone = ready_state.clone();
    let forwarder_handle = tokio::spawn(async move {
        while let Some(cmd) = rx.recv().await {
            match cmd {
                WsCommand::Text(txt) => {
                    let len = txt.len();
                    if sender.send(Message::Text(txt)).await.is_err() {
                        break;
                    }
                    buf_clone.fetch_sub(len, Ordering::SeqCst);
                }
                WsCommand::Ping => {
                    if sender.send(Message::Ping(vec![])).await.is_err() {
                        break;
                    }
                }
                WsCommand::Close(code, reason) => {
                    let _ = sender
                        .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                            code,
                            reason: reason.into(),
                        })))
                        .await;
                    break;
                }
            }
        }
        rstate_clone.store(3, Ordering::SeqCst);
    });

    // Inbound listener
    let conn_clone = conn.clone();
    let ctx_clone = dispatch_ctx.clone();
    // Per-(connection, lane-key) ordered workers — see `dispatch_lane_key`.
    let mut lanes: std::collections::HashMap<String, DispatchLane> =
        std::collections::HashMap::new();
    while let Some(msg_res) = receiver.next().await {
        let msg = match msg_res {
            Ok(m) => m,
            Err(_) => break,
        };

        // Once we've initiated a close (revoke/expiry/upgrade-rejection via the
        // auth-expired code), stop dispatching any further incoming messages
        // (including terminal input) from this socket. tungstenite keeps
        // delivering already-buffered/in-flight frames after a server-initiated
        // close, so without this guard the read loop would keep processing
        // client messages until the client's own Close arrives or TCP times out.
        if conn_clone.closed().is_some() {
            break;
        }

        match msg {
            Message::Text(text) => {
                conn_clone.touch_last_seen();
                match serde_json::from_str::<serde_json::Value>(&text) {
                    Ok(val) => match serde_json::from_value::<ClientMessage>(val) {
                        Ok(client_msg) => {
                            // IMPORTANT: ordering is preserved PER LANE, and every
                            // message belongs to exactly one lane — either a
                            // dedicated ordered worker task (`dispatch_lane_key`)
                            // or this read loop itself.
                            //
                            // The invariant this protects is the original one: the
                            // TS daemon (daemon/src/ws/server.ts) started its
                            // `socket.on("message", async ...)` handlers
                            // synchronously in arrival order, which is what lets
                            // `WSConnection.withSessionLock` (docs/agent-guide/terminal-runtime.md: "WebSocket
                            // — serialize session:open / session:close") preserve
                            // FIFO ordering per (connection, sessionId). A
                            // session:close immediately followed by a session:open
                            // (a terminal remount / rapid tap) must NOT interleave,
                            // or the DirectStreamRegistry/tmux attach-detach races
                            // and keystrokes are lost. Both land on the same lane
                            // key here, so they still run strictly in arrival
                            // order.
                            //
                            // What this no longer does is serialize *unrelated*
                            // work: awaiting every dispatch inline made one
                            // connection a single global FIFO, so a worktree switch
                            // queued N+M `session:open`s, every `chat:open` and a
                            // `tree:watch` behind each other — and the user's
                            // keystrokes behind all of them. Do NOT replace the
                            // lanes with a bare per-message `tokio::spawn`: that
                            // loses the per-session ordering above.
                            match dispatch_lane_key(&client_msg) {
                                Some(key) => {
                                    if !lanes.contains_key(&key)
                                        && lanes.len() >= MAX_LANES_PER_CONNECTION
                                    {
                                        // Refuse to grow further rather than
                                        // letting client-chosen ids allocate
                                        // tasks without bound.
                                        tracing::warn!(
                                            "[WS] connection hit the {MAX_LANES_PER_CONNECTION}-lane cap; dropping message for lane {key}"
                                        );
                                        continue;
                                    }
                                    let lane = lanes.entry(key.clone()).or_insert_with(|| {
                                        DispatchLane::spawn(conn_clone.clone(), ctx_clone.clone())
                                    });
                                    // A worker only ends when its sender is
                                    // dropped (teardown) or it panicked. In the
                                    // latter case nothing of this lane is in
                                    // flight any more, so replacing it cannot
                                    // reorder anything.
                                    if lane.tx.is_closed() {
                                        *lane = DispatchLane::spawn(
                                            conn_clone.clone(),
                                            ctx_clone.clone(),
                                        );
                                    }
                                    // Awaits when the lane is full — see
                                    // `LANE_QUEUE_CAP`.
                                    if lane.tx.send(client_msg).await.is_err() {
                                        tracing::warn!(
                                            "[WS] dropping message for dead dispatch lane {key}"
                                        );
                                    }
                                }
                                // Lane-less message types: their handlers are
                                // fully synchronous (no `.await` inside), so
                                // running them here is both ordered and
                                // non-blocking — and it keeps mutations of the
                                // connection's explicit subscription set in
                                // arrival order. That last part holds only
                                // because NOTHING dispatched on a lane touches
                                // that set: `chat:open`/`chat:close` keep their
                                // own `chat_subscriptions` membership precisely
                                // so a queued chat message cannot undo a
                                // `subscribe` that ran here after it. Anything
                                // added here that mutates shared connection
                                // state from a lane needs the same treatment.
                                None => dispatch(&conn_clone, &ctx_clone, &client_msg).await,
                            }
                        }
                        Err(_) => send_parse_error(&conn_clone, false),
                    },
                    Err(_) => send_parse_error(&conn_clone, true),
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    // Connection teardown. Stop accepting new work and let every lane drain in
    // order FIRST: `conn.cleanup()` detaches this connection's live streams, so
    // it must not race a worker still parked inside `attach()` (which would
    // leave a `tmux attach-session` client attached with nothing to detach it).
    // Dropping a lane's sender is what ends its worker, so this also guarantees
    // no task is leaked per connection.
    //
    // Every sender is dropped BEFORE awaiting any handle: a worker cannot
    // notice its queue is finished until its sender is gone, so awaiting them
    // one at a time while later lanes still hold senders would make teardown
    // cost the SUM of the lanes' drains instead of the slowest one.
    let mut lane_handles: Vec<tokio::task::JoinHandle<()>> = Vec::with_capacity(lanes.len());
    for (_key, lane) in lanes.drain() {
        let DispatchLane { tx, handle } = lane;
        drop(tx);
        lane_handles.push(handle);
    }
    let drain_deadline = tokio::time::Instant::now() + LANE_DRAIN_TIMEOUT;
    let mut drain_timed_out = false;
    for mut handle in lane_handles {
        if drain_timed_out {
            handle.abort();
            continue;
        }
        if tokio::time::timeout_at(drain_deadline, &mut handle)
            .await
            .is_err()
        {
            tracing::warn!(
                "[WS] dispatch lanes did not drain within {LANE_DRAIN_TIMEOUT:?}; aborting the rest so cleanup can proceed"
            );
            drain_timed_out = true;
            handle.abort();
        }
    }
    dispatch_ctx.hub.unregister_connection(&conn);
    // Clear any in-app browser pane focus this connection registered.
    if let Some(hook) = &dispatch_ctx.browser_focus_hook {
        hook(
            Some(conn.id().to_string()),
            vst_types::ws::BrowserFocusUpdate::clear_connection(),
        );
    }
    // Release every file watcher this connection was still holding, so a
    // reload / crashed tab / lost socket can't leak an inotify fd forever.
    // Must run BEFORE `conn.cleanup()` clears the connection's watcher maps,
    // or `file_watch_keys()` would report nothing to release.
    release_connection_file_watches(&conn, &dispatch_ctx.watchers).await;
    // Release every tree watcher this connection was still holding, so a
    // reload / crashed tab / lost socket can't leak a watcher (or its inotify
    // fds) forever. Must run BEFORE `conn.cleanup()` clears the connection's
    // watcher maps, or `tree_watch_keys()` would report nothing to release.
    release_connection_tree_watches(&conn, &dispatch_ctx.watchers, &dispatch_ctx.file_search).await;
    conn.cleanup().await;
    ready_state.store(3, Ordering::SeqCst);
    net_watcher.abort();
    vst_ws::connection::join_forwarder(forwarder_handle).await;
}

// ─────────────────────────────────────────────────────────────────────────────
// Route Handlers
// ─────────────────────────────────────────────────────────────────────────────

async fn handle_health(State(state): State<AppState>) -> impl IntoResponse {
    let health = Json(state.health_routes.health());
    ([(header::CACHE_CONTROL, "no-store")], health)
}

/// `POST /api/daemon/stop` — authenticated like every other `/api` route (no
/// exemption), and additionally scope-gated to `Cli`/`Tauri` tokens only
/// (found in review: a Browser- or Mobile-scoped token could otherwise stop
/// the daemon out from under its owner — this is an operator action, not
/// something a phone/browser session should be able to trigger). `None`
/// (no-auth mode) is allowed through, same as every other scope-gated
/// handler. Triggers the same graceful-shutdown sequence a SIGINT/SIGTERM
/// does (see `run.rs`'s signal-handling task) — this handler does not itself
/// wait for the process to actually exit; the client is expected to poll
/// `/health` separately until the connection is refused (see
/// `rust/vst-cli/src/commands/daemon/stop.rs`).
async fn handle_daemon_stop(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if let Some(payload) = req.extensions().get::<TokenPayload>() {
        if !matches!(payload.scope, TokenScope::Cli | TokenScope::Tauri) {
            return Err((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({ "error": "cli_or_tauri_token_required" })),
            ));
        }
    }
    state.stop_requested.notify_one();
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn handle_open(
    State(state): State<AppState>,
    Json(body): Json<OpenBody>,
) -> Result<Json<OpenResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .open_routes
        .open(body)
        .await
        .map(Json)
        .map_err(|e| match e {
            OpenRouteError::InvalidPath(detail) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_path",
                    "detail": detail
                })),
            ),
            OpenRouteError::PathNotFound => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "path_not_found" })),
            ),
            OpenRouteError::PathNotDirectory => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "path_not_directory" })),
            ),
            OpenRouteError::ChoiceNeeded(choice) => (
                StatusCode::CONFLICT,
                Json(
                    serde_json::to_value(choice)
                        .unwrap_or_else(|_| serde_json::json!({ "error": "open_choice_needed" })),
                ),
            ),
            OpenRouteError::OpenInsideWorktree => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "open_inside_worktree" })),
            ),
            OpenRouteError::NoContainingProject => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "no_containing_project" })),
            ),
            OpenRouteError::Internal(err) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "internal_error", "detail": err })),
            ),
        })
}

async fn handle_list_projects(State(state): State<AppState>) -> Json<Vec<Project>> {
    Json(state.project_routes.list_projects().await)
}

async fn handle_get_project(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<Project>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .get_project(&id)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_create_project(
    State(state): State<AppState>,
    Json(body): Json<CreateProjectBody>,
) -> Result<Json<Project>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .create_project(body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_create_new_project(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<CreateNewProjectBody>,
) -> Result<Json<CreateNewProjectResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .create_new_project_with_caller(body, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_list_project_branches(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<BranchesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .list_project_branches(&id)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_get_project_map(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::rest::projects::ProjectMapGit>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .get_project_map(&id)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_patch_project(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchProjectBody>,
) -> Result<Json<PatchProjectResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .patch_project(&id, body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_patch_project_lsp_enabled(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_routes::projects::PatchProjectLspEnabledBody>,
) -> Result<Json<PatchProjectResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .patch_lsp_enabled(&id, body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_pin(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PinBody>,
) -> Result<Json<PinResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .pin_project(&id, body.pinned)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_post_project_icon(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PostProjectIconBody>,
) -> Result<Json<PatchProjectResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .post_project_icon(&id, body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_get_project_icon(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let (bytes, mime) = state
        .project_routes
        .get_project_icon(&id)
        .await
        .map_err(project_err_to_response)?;
    Ok(vst_routes::artifact_response::harden(
        ([(header::CONTENT_TYPE, mime)], bytes).into_response(),
    ))
}

async fn handle_delete_project(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    // 200 {"ok":true}, not bare 204 — see `handle_delete_session`'s comment;
    // `web-ui/src/api/client.ts:387` unconditionally `.json()`s this response.
    state
        .project_routes
        .delete_project(&id)
        .await
        .map(|_| Json(serde_json::json!({ "ok": true })))
        .map_err(project_err_to_response)
}

#[derive(Deserialize)]
struct PathQuery {
    path: Option<String>,
    #[serde(rename = "showHidden")]
    show_hidden: Option<bool>,
    dir: Option<String>,
}

#[derive(Deserialize)]
struct DirQuery {
    dir: Option<String>,
}

async fn handle_project_tree(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<PathQuery>,
) -> Result<Json<Vec<TreeEntry>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .tree_in_dir(
            &id,
            query.path.as_deref(),
            query.show_hidden,
            query.dir.as_deref(),
        )
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_file_list(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<DirQuery>,
) -> Result<Json<FileListResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .file_list_in_dir(&id, query.dir.as_deref())
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_file_search(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<FileSearchQuery>,
) -> Result<Json<FileSearchResult>, (StatusCode, Json<serde_json::Value>)> {
    let q = query.q.as_deref().unwrap_or("");
    state
        .project_routes
        .file_search_in_dir(&id, q, query.limit, query.dir.as_deref())
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_search(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<SearchResult>, (StatusCode, Json<serde_json::Value>)> {
    let q = query.q.as_deref().unwrap_or("");
    state
        .project_routes
        .search_in_dir(
            &id,
            q,
            query.re.unwrap_or(false),
            query.case.unwrap_or(false),
            query.word.unwrap_or(false),
            query.glob.as_deref(),
            query.limit,
            query.dir.as_deref(),
        )
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

/// `GET /projects/:id/stat/*path` — in-root only (absolute/escaping = 403).
async fn handle_project_stat(
    State(state): State<AppState>,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::worktrees::FileStat>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .stat_file(&id, &file_path)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

/// `GET /projects/:id/artifacts/:artifact_id/stat` — the artifact gate only.
async fn handle_project_artifact_stat(
    State(state): State<AppState>,
    axum::extract::Path((id, artifact_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::worktrees::FileStat>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .stat_artifact(&id, &artifact_id)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_get_file(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let resp = state
        .project_routes
        .get_file(&id, &file_path)
        .await
        .map_err(project_err_to_response)?;
    vst_routes::file_serving::render_file_response(
        resp,
        &headers,
        &method,
        harden_raw_file_response,
    )
    .await
}

async fn handle_project_changed_paths(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<DiffQuery>,
) -> Result<Json<Vec<ChangedPath>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .changed_paths_in_dir(
            &id,
            q.scope.as_deref(),
            q.sha.as_deref(),
            q.submodule.as_deref(),
            q.dir.as_deref(),
        )
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_gutter(
    State(state): State<AppState>,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::worktrees::GutterResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .gutter(&id, &file_path)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_diff(
    State(state): State<AppState>,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
    Query(q): Query<DiffQuery>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let DiffResponse { etag, content } = state
        .project_routes
        .diff_in_dir(
            &id,
            &file_path,
            q.scope.as_deref(),
            q.sha.as_deref(),
            q.submodule.as_deref(),
            q.dir.as_deref(),
        )
        .await
        .map_err(project_err_to_response)?;
    Ok(harden_raw_file_response(
        (
            [
                (header::ETAG, etag),
                (
                    header::CONTENT_TYPE,
                    "text/plain; charset=utf-8".to_string(),
                ),
            ],
            content,
        )
            .into_response(),
    ))
}

async fn handle_project_commits(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<CommitsQuery>,
) -> Result<Json<CommitsResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .commits_in_dir(&id, q.limit, q.submodule.as_deref(), q.dir.as_deref())
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_submodules(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<SubmodulesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .submodules(&id)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_git_init(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<GitInitResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .git_init(&id)
        .await
        .map(Json)
        .map_err(|e| match e {
            ProjectRouteError::NotFound(_) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "NOT_FOUND" })),
            ),
            ProjectRouteError::GitInitFailed(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "GIT_INIT_FAILED", "message": m })),
            ),
            other => project_err_to_response(other),
        })
}

async fn handle_project_list_open_files(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<OpenFilesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .list_open_files(&id)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_open_file_durable(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<OpenFilesBody>,
) -> Result<Json<OpenFilesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .open_file_durable(&id, body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_resolve_link(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ResolveLinkBody>,
) -> Result<Json<ResolveLinkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .resolve_link(&id, body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_resolve_refs(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ResolveRefsBody>,
) -> Result<Json<ResolveRefsResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .resolve_refs(&id, body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

async fn handle_project_close_file_durable(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<OpenFilesBody>,
) -> Result<Json<OpenFilesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .project_routes
        .close_file_durable(&id, body)
        .await
        .map(Json)
        .map_err(project_err_to_response)
}

pub(crate) fn project_err_to_response(
    err: ProjectRouteError,
) -> (StatusCode, Json<serde_json::Value>) {
    match err {
        ProjectRouteError::Validation(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        ),
        ProjectRouteError::NotFound(m) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        ),
        ProjectRouteError::Conflict {
            message,
            conflict_with,
        } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": message, "conflictWith": conflict_with })),
        ),
        ProjectRouteError::AccessDenied(m) => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": m })),
        ),
        ProjectRouteError::Unprocessable { message, reason } => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "error": message, "reason": reason })),
        ),
        ProjectRouteError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
        ProjectRouteError::ServiceUnavailable(m) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": m })),
        ),
        ProjectRouteError::GitInitFailed(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "GIT_INIT_FAILED", "message": m })),
        ),
        ProjectRouteError::Account(problem) => account_problem_response(&problem),
        ProjectRouteError::AskUnsupported(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
        ),
    }
}

// ── Worktrees ─────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct WorktreeListQuery {
    project: Option<String>,
}

async fn handle_list_worktrees(
    State(state): State<AppState>,
    Query(query): Query<WorktreeListQuery>,
) -> Result<Json<Vec<Worktree>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .list_worktrees(query.project.as_deref())
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_create_worktree(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<CreateWorktreeBody>,
) -> Result<Json<Worktree>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .create_worktree_with_caller(body, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktrees_disk_usage(
    State(state): State<AppState>,
) -> Result<Json<DiskUsage>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .disk_usage()
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktrees_diffstats(
    State(state): State<AppState>,
) -> Json<vst_types::rest::worktrees::DiffStatsSnapshot> {
    Json(state.worktree_routes.diffstats().await)
}

async fn handle_worktree_pin(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchWorktreeToggleBody>,
) -> Result<Json<PatchWorktreeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .patch_pin(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_hide(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchWorktreeToggleBody>,
) -> Result<Json<PatchWorktreeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .patch_hide(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_patch_worktree_lsp_enabled(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_routes::worktrees::PatchWorktreeLspEnabledBody>,
) -> Result<Json<PatchWorktreeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .patch_lsp_enabled(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_rename(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<RenameWorktreeBody>,
) -> Result<Json<RenameWorktreeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .patch_rename(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_reorder(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ReorderWorktreeBody>,
) -> Result<Json<ReorderWorktreeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .patch_reorder(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_order(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<WorktreeOrderBody>,
) -> Result<Json<WorktreeOrderResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .put_worktree_order(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_project_folders(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<Vec<vst_types::rest::folders::Folder>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .folder_routes
        .list_project_folders(&id)
        .await
        .map(Json)
        .map_err(folder_err_to_response)
}

async fn handle_worktree_folders(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<Vec<vst_types::rest::folders::Folder>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .folder_routes
        .list_worktree_folders(&id)
        .await
        .map(Json)
        .map_err(folder_err_to_response)
}

async fn handle_folder_pin(
    State(state): State<AppState>,
    Json(body): Json<vst_types::rest::folders::PatchFolderFlagBody>,
) -> Result<Json<vst_types::rest::folders::Folder>, (StatusCode, Json<serde_json::Value>)> {
    state
        .folder_routes
        .patch_pin(body)
        .await
        .map(Json)
        .map_err(folder_err_to_response)
}

async fn handle_folder_hide(
    State(state): State<AppState>,
    Json(body): Json<vst_types::rest::folders::PatchFolderFlagBody>,
) -> Result<Json<vst_types::rest::folders::Folder>, (StatusCode, Json<serde_json::Value>)> {
    state
        .folder_routes
        .patch_hide(body)
        .await
        .map(Json)
        .map_err(folder_err_to_response)
}

async fn handle_project_base_order(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::folders::BaseOrderBody>,
) -> Result<Json<vst_types::rest::folders::BaseOrderResult>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .folder_routes
        .put_project_base_order(&id, body)
        .await
        .map(Json)
        .map_err(folder_err_to_response)
}

async fn handle_worktree_base_order(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::folders::BaseOrderBody>,
) -> Result<Json<vst_types::rest::folders::BaseOrderResult>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .folder_routes
        .put_worktree_base_order(&id, body)
        .await
        .map(Json)
        .map_err(folder_err_to_response)
}

fn folder_err_to_response(err: FolderRouteError) -> (StatusCode, Json<serde_json::Value>) {
    let status = match &err {
        FolderRouteError::NotFound(_) => StatusCode::NOT_FOUND,
        FolderRouteError::DirNotFound(_)
        | FolderRouteError::DirOutsideCheckout(_)
        | FolderRouteError::OrderNotSiblings(_)
        | FolderRouteError::Validation(_) => StatusCode::BAD_REQUEST,
        FolderRouteError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(serde_json::json!({
            "error": err.error_code(),
            "message": err.to_string(),
        })),
    )
}

async fn handle_get_base_layout(
    State(state): State<AppState>,
    Query(query): Query<vst_types::rest::layouts::BaseLayoutQuery>,
) -> Result<Json<vst_types::rest::layouts::LayoutResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .layout_routes
        .get_base_layout(query)
        .await
        .map(Json)
        .map_err(layout_err_to_response)
}

async fn handle_put_base_layout(
    State(state): State<AppState>,
    Query(query): Query<vst_types::rest::layouts::BaseLayoutQuery>,
    Json(body): Json<vst_types::rest::layouts::PutLayoutBody>,
) -> Result<Json<vst_types::rest::layouts::LayoutResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .layout_routes
        .put_base_layout(query, body)
        .await
        .map(Json)
        .map_err(layout_err_to_response)
}

fn layout_err_to_response(err: LayoutRouteError) -> (StatusCode, Json<serde_json::Value>) {
    match &err {
        LayoutRouteError::NotFound(_) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "error": err.error_code(),
                "message": err.to_string(),
            })),
        ),
        LayoutRouteError::RevConflict { current_rev, .. } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": err.error_code(),
                "message": err.to_string(),
                "currentRev": current_rev,
            })),
        ),
        LayoutRouteError::LayoutVersion(_) | LayoutRouteError::Validation(_) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": err.error_code(),
                "message": err.to_string(),
            })),
        ),
        LayoutRouteError::Internal(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "error": err.error_code(),
                "message": err.to_string(),
            })),
        ),
    }
}

async fn handle_worktree_done(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<WorktreeDoneResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .worktree_done(&id)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

#[derive(Deserialize)]
struct DeleteWorktreeQuery {
    enforce_done: Option<bool>,
}

async fn handle_delete_worktree(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<DeleteWorktreeQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    // 200 {"ok":true}, not bare 204 — see `handle_delete_session`'s comment;
    // `web-ui/src/api/client.ts:451` unconditionally `.json()`s this response.
    state
        .worktree_routes
        .delete_worktree(&id, q.enforce_done.unwrap_or(false))
        .await
        .map(|_| Json(serde_json::json!({ "ok": true })))
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_tree(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<PathQuery>,
) -> Result<Json<Vec<TreeEntry>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .tree_in_dir(
            &id,
            query.path.as_deref(),
            query.show_hidden,
            query.dir.as_deref(),
        )
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_file_list(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<DirQuery>,
) -> Result<Json<FileListResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .file_list_in_dir(&id, query.dir.as_deref())
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

#[derive(Deserialize)]
struct SearchQuery {
    q: Option<String>,
    re: Option<bool>,
    case: Option<bool>,
    word: Option<bool>,
    glob: Option<String>,
    limit: Option<usize>,
    dir: Option<String>,
}

async fn handle_worktree_search(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<SearchResult>, (StatusCode, Json<serde_json::Value>)> {
    let q = query.q.as_deref().unwrap_or("");
    state
        .worktree_routes
        .search_in_dir(
            &id,
            q,
            query.re.unwrap_or(false),
            query.case.unwrap_or(false),
            query.word.unwrap_or(false),
            query.glob.as_deref(),
            query.limit,
            query.dir.as_deref(),
        )
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

#[derive(Deserialize)]
struct FileSearchQuery {
    q: Option<String>,
    limit: Option<usize>,
    dir: Option<String>,
}

async fn handle_worktree_file_search(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<FileSearchQuery>,
) -> Result<Json<FileSearchResult>, (StatusCode, Json<serde_json::Value>)> {
    let q = query.q.as_deref().unwrap_or("");
    state
        .worktree_routes
        .file_search_in_dir(&id, q, query.limit, query.dir.as_deref())
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

/// `GET /worktrees/:id/stat/*path` — in-root only (absolute/escaping = 403).
async fn handle_worktree_stat(
    State(state): State<AppState>,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::worktrees::FileStat>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .stat_file(&id, &file_path)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

/// `GET /worktrees/:id/artifacts/:artifact_id/stat` — the artifact gate only.
async fn handle_worktree_artifact_stat(
    State(state): State<AppState>,
    axum::extract::Path((id, artifact_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::worktrees::FileStat>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .stat_artifact(&id, &artifact_id)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_get_file(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let resp = state
        .worktree_routes
        .get_file(&id, &file_path)
        .await
        .map_err(worktree_err_to_response)?;
    vst_routes::file_serving::render_file_response(
        resp,
        &headers,
        &method,
        harden_raw_file_response,
    )
    .await
}

#[derive(Deserialize)]
struct GutterQuery {
    scope: Option<String>,
    base: Option<String>,
}

async fn handle_worktree_gutter(
    State(state): State<AppState>,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
    Query(q): Query<GutterQuery>,
) -> Result<Json<vst_types::rest::worktrees::GutterResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .gutter(&id, &file_path, q.scope.as_deref(), q.base.as_deref())
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

#[derive(Deserialize)]
struct DiffQuery {
    scope: Option<String>,
    sha: Option<String>,
    submodule: Option<String>,
    /// `default` = compare against the default branch (worktree routes only).
    base: Option<String>,
    dir: Option<String>,
}

#[derive(Deserialize)]
struct DiffstatQuery {
    scope: Option<String>,
    dir: Option<String>,
}

#[derive(Deserialize)]
struct CommitsQuery {
    limit: Option<usize>,
    submodule: Option<String>,
    base: Option<String>,
    dir: Option<String>,
}

#[derive(Deserialize)]
struct SubmodulesQuery {
    base: Option<String>,
}

async fn handle_worktree_diff(
    State(state): State<AppState>,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
    Query(q): Query<DiffQuery>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let DiffResponse { etag, content } = state
        .worktree_routes
        .diff_in_dir(
            &id,
            &file_path,
            q.scope.as_deref(),
            q.sha.as_deref(),
            q.submodule.as_deref(),
            q.base.as_deref(),
            q.dir.as_deref(),
        )
        .await
        .map_err(worktree_err_to_response)?;
    Ok(harden_raw_file_response(
        (
            [
                (header::ETAG, etag),
                (
                    header::CONTENT_TYPE,
                    "text/plain; charset=utf-8".to_string(),
                ),
            ],
            content,
        )
            .into_response(),
    ))
}

async fn handle_worktree_changed_paths(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<DiffQuery>,
) -> Result<Json<Vec<ChangedPath>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .changed_paths_in_dir(
            &id,
            q.scope.as_deref(),
            q.sha.as_deref(),
            q.submodule.as_deref(),
            q.base.as_deref(),
            q.dir.as_deref(),
        )
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_diffstat(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<DiffstatQuery>,
) -> Result<Json<DiffStat>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .diffstat_in_dir(&id, q.scope.as_deref(), q.dir.as_deref())
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_commits(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<CommitsQuery>,
) -> Result<Json<CommitsResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .commits_in_dir(
            &id,
            q.limit,
            q.submodule.as_deref(),
            q.base.as_deref(),
            q.dir.as_deref(),
        )
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_submodules(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<SubmodulesQuery>,
) -> Result<Json<SubmodulesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .submodules(&id, q.base.as_deref())
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_pr(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<PrLookupResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .pr(&id)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

/// `POST /api/worktrees/:id/focus` — the client tells the daemon which
/// worktree it just opened, so both pollers can refresh it sooner (PR: 1 s
/// debounce; diffstat: top priority). Fire-and-forget: `204`.
async fn handle_worktree_focus(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    if !state.worktree_routes.worktree_exists(&id).await {
        return Err(worktree_err_to_response(WorktreeRouteError::NotFound(
            format!("Worktree '{id}' not found"),
        )));
    }
    for hint in state.focus_hints.iter() {
        hint(&id);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_worktree_open_file(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<OpenFileBody>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .open_file(&id, body)
        .await
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_resolve_link(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ResolveLinkBody>,
) -> Result<Json<ResolveLinkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .resolve_link(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_resolve_refs(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ResolveRefsBody>,
) -> Result<Json<ResolveRefsResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .resolve_refs(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_get_pending_file_opens(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::rest::worktrees::PendingFileOpens>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .worktree_routes
        .get_pending_file_opens(&id)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_delete_pending_file_opens(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    // 200 {"ok":true}, not bare 204 — see `handle_delete_session`'s comment;
    // `web-ui/src/api/client.ts:466` unconditionally `.json()`s this response.
    state
        .worktree_routes
        .delete_pending_file_opens(&id)
        .await
        .map(|_| Json(serde_json::json!({ "ok": true })))
        .map_err(worktree_err_to_response)
}

// ── LSP ──────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct LspStatusQuery {
    path: Option<String>,
}

#[derive(Deserialize)]
struct LspOutlineQuery {
    file: Option<String>,
}

async fn handle_project_lsp_status(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(q): axum::extract::Query<LspStatusQuery>,
) -> Result<Json<LspStatusResponse>, (StatusCode, Json<serde_json::Value>)> {
    let path = q.path.unwrap_or_default();
    state
        .lsp_routes
        .status(WorkspaceKey::Project { project_id: id }, &path)
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_project_lsp_restart(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspRestartRequest>,
) -> Result<Json<LspStatusResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .restart(WorkspaceKey::Project { project_id: id }, &body.language)
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_project_lsp_statuses(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<LspStatusesResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .statuses(WorkspaceKey::Project { project_id: id })
        .await
        .map(|statuses| Json(LspStatusesResponse { statuses }))
        .map_err(lsp_err_to_response)
}

async fn handle_project_lsp_definition(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspPositionRequest>,
) -> Result<Json<LspDefinitionResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .definition(
            WorkspaceKey::Project { project_id: id },
            body.file,
            body.line,
            body.character,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_project_lsp_hover(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspPositionRequest>,
) -> Result<Json<LspHoverResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .hover(
            WorkspaceKey::Project { project_id: id },
            body.file,
            body.line,
            body.character,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_project_lsp_references(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspPositionRequest>,
) -> Result<Json<LspReferencesResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .references(
            WorkspaceKey::Project { project_id: id },
            body.file,
            body.line,
            body.character,
            body.cursor,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_project_lsp_outline(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(q): axum::extract::Query<LspOutlineQuery>,
) -> Result<Json<LspOutlineResponse>, (StatusCode, Json<serde_json::Value>)> {
    let file = q.file.unwrap_or_default();
    state
        .lsp_routes
        .outline(WorkspaceKey::Project { project_id: id }, file)
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_status(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(q): axum::extract::Query<LspStatusQuery>,
) -> Result<Json<LspStatusResponse>, (StatusCode, Json<serde_json::Value>)> {
    let path = q.path.unwrap_or_default();
    state
        .lsp_routes
        .status(
            WorkspaceKey::Worktree {
                project_id: String::new(),
                worktree_id: id,
            },
            &path,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_restart(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspRestartRequest>,
) -> Result<Json<LspStatusResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .restart(
            WorkspaceKey::Worktree {
                project_id: String::new(),
                worktree_id: id,
            },
            &body.language,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_statuses(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<LspStatusesResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .statuses(WorkspaceKey::Worktree {
            project_id: String::new(),
            worktree_id: id,
        })
        .await
        .map(|statuses| Json(LspStatusesResponse { statuses }))
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_definition(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspPositionRequest>,
) -> Result<Json<LspDefinitionResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .definition(
            WorkspaceKey::Worktree {
                project_id: String::new(),
                worktree_id: id,
            },
            body.file,
            body.line,
            body.character,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_hover(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspPositionRequest>,
) -> Result<Json<LspHoverResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .hover(
            WorkspaceKey::Worktree {
                project_id: String::new(),
                worktree_id: id,
            },
            body.file,
            body.line,
            body.character,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_references(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<LspPositionRequest>,
) -> Result<Json<LspReferencesResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .lsp_routes
        .references(
            WorkspaceKey::Worktree {
                project_id: String::new(),
                worktree_id: id,
            },
            body.file,
            body.line,
            body.character,
            body.cursor,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_outline(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(q): axum::extract::Query<LspOutlineQuery>,
) -> Result<Json<LspOutlineResponse>, (StatusCode, Json<serde_json::Value>)> {
    let file = q.file.unwrap_or_default();
    state
        .lsp_routes
        .outline(
            WorkspaceKey::Worktree {
                project_id: String::new(),
                worktree_id: id,
            },
            file,
        )
        .await
        .map(Json)
        .map_err(lsp_err_to_response)
}

async fn handle_worktree_lsp_external_file(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    axum::extract::Path((id, token)): axum::extract::Path<(String, String)>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let resp = state
        .lsp_routes
        .external_file(
            WorkspaceKey::Worktree {
                project_id: String::new(),
                worktree_id: id,
            },
            &token,
        )
        .await
        .map_err(lsp_err_to_response)?;

    vst_routes::file_serving::render_file_response(
        resp,
        &headers,
        &method,
        harden_raw_file_response,
    )
    .await
}

async fn handle_project_lsp_external_file(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    axum::extract::Path((id, token)): axum::extract::Path<(String, String)>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let resp = state
        .lsp_routes
        .external_file(WorkspaceKey::Project { project_id: id }, &token)
        .await
        .map_err(lsp_err_to_response)?;

    vst_routes::file_serving::render_file_response(
        resp,
        &headers,
        &method,
        harden_raw_file_response,
    )
    .await
}

async fn handle_worktree_list_open_files(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<WorktreeOpenFilesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .list_open_files(&id)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_open_file_durable(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<WorktreeOpenFilesBody>,
) -> Result<Json<WorktreeOpenFilesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .open_file_durable(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

async fn handle_worktree_close_file_durable(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<WorktreeOpenFilesBody>,
) -> Result<Json<WorktreeOpenFilesResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .worktree_routes
        .close_file_durable(&id, body)
        .await
        .map(Json)
        .map_err(worktree_err_to_response)
}

/// Map a typed account refusal (multi-account A3) to its HTTP status and the
/// `{error, code[, accountId]}` envelope.
fn account_problem_response(
    problem: &vst_routes::account_sessions::AccountProblem,
) -> (StatusCode, Json<serde_json::Value>) {
    let status =
        StatusCode::from_u16(problem.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut body = serde_json::json!({ "error": problem.message(), "code": problem.code() });
    if let (Some(obj), Some(id)) = (body.as_object_mut(), problem.account_id()) {
        obj.insert("accountId".to_string(), serde_json::json!(id));
    }
    (status, Json(body))
}

pub(crate) fn worktree_err_to_response(
    err: WorktreeRouteError,
) -> (StatusCode, Json<serde_json::Value>) {
    match err {
        WorktreeRouteError::Validation(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        ),
        WorktreeRouteError::NotFound(m) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        ),
        WorktreeRouteError::Conflict(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m })),
        ),
        WorktreeRouteError::AccessDenied(m) => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": m })),
        ),
        WorktreeRouteError::Unprocessable(m) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "error": m })),
        ),
        WorktreeRouteError::WorktreeNotDone { sessions } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "WORKTREE_NOT_DONE", "sessions": sessions })),
        ),
        WorktreeRouteError::NotGit => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "error": "NOT_GIT" })),
        ),
        WorktreeRouteError::ServiceUnavailable(m) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": m })),
        ),
        WorktreeRouteError::Account(problem) => account_problem_response(&problem),
        WorktreeRouteError::AskUnsupported(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
        ),
        WorktreeRouteError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    }
}

// ── Sessions ──────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionListQuery {
    worktree: Option<String>,
    project: Option<String>,
    vibe_id: Option<String>,
}

async fn handle_list_sessions(
    State(state): State<AppState>,
    Query(q): Query<SessionListQuery>,
) -> Result<Json<Vec<SessionListItem>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .list_sessions_filtered(
            q.worktree.as_deref(),
            q.project.as_deref(),
            q.vibe_id.as_deref(),
        )
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
        })
}

async fn handle_get_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<SessionOrDraft>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .get_session(&id)
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": e })),
            )
        })
}

async fn handle_session_spawns(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<SpawnsResponse>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .list_spawns(&id)
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
        })
}

#[derive(Deserialize)]
struct OutputQuery {
    lines: Option<String>,
}

async fn handle_session_output(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<OutputQuery>,
) -> Result<Json<SessionOutput>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .session_output(&id, q.lines.as_deref())
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": e })),
            )
        })
}

async fn handle_create_session(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<SessionOrDraft>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .create_session_with_caller(&body, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(|e| match e {
            CreateError::Validation(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            CreateError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            CreateError::Account(problem) => account_problem_response(&problem),
            CreateError::AskUnsupported(m) => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
            ),
            CreateError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

async fn handle_delete_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .delete_session(&id)
        .await
        // TS (`daemon/src/routes/sessions.ts`) sends `200 {"ok":true}` with a
        // JSON content-type on every successful delete/discard branch. This
        // previously returned bare `StatusCode::NO_CONTENT` (204, empty
        // body, no Content-Type), which is valid HTTP but breaks every
        // client caller — `web-ui/src/api/client.ts`'s `terminateSession`
        // unconditionally calls `res.json()` on any 2xx response via
        // `parseJson`, so discarding a draft (or deleting any session)
        // always threw `SyntaxError: Unexpected end of JSON input` even
        // though the delete itself succeeded. Live-reproduced against the
        // :7141 sandbox with the exact same error text the user reported.
        .map(|_| Json(serde_json::json!({ "ok": true })))
        .map_err(|e| match e {
            DeleteError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            DeleteError::NoEligibleSibling(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            DeleteError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

async fn handle_patch_session_draft(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchDraftBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .patch_session_draft(&id, &body)
        .await
        .map(|res| Json(serde_json::json!({ "ok": res.ok, "name": res.name })))
        .map_err(|e| match e {
            DraftError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            DraftError::NotDrafting(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            DraftError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

async fn handle_start_session(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<StartDraftBody>,
) -> Result<Json<StartDraftResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .start_session_with_caller(&id, &body, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(|e| match e {
            StartError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            StartError::NotDrafting(m) | StartError::Validation(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            StartError::NotGit => (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(serde_json::json!({ "error": "NOT_GIT" })),
            ),
            StartError::ScopeChanged(m) => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": "scope_changed", "message": m })),
            ),
            StartError::Comment(e) => {
                let p = vst_routes::comment_http::comment_error_parts(&e);
                (
                    StatusCode::from_u16(p.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                    Json(p.body()),
                )
            }
            StartError::Account(problem) => account_problem_response(&problem),
            StartError::AskUnsupported(m) => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
            ),
            StartError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

async fn handle_pin_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PinBody>,
) -> Result<Json<PinResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .pin_session(&id, body.pinned)
        .await
        .map(Json)
        .map_err(mutate_err_to_response)
}

async fn handle_rename_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<RenameSessionBody>,
) -> Result<Json<RenameSessionResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .rename_session(&id, &body.name)
        .await
        .map(Json)
        .map_err(mutate_err_to_response)
}

async fn handle_reorder_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ReorderSessionBody>,
) -> Result<Json<ReorderSessionResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .reorder_session(&id, body.sort_order)
        .await
        .map(Json)
        .map_err(mutate_err_to_response)
}

async fn handle_delink_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<DelinkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .delink_session(&id)
        .await
        .map(Json)
        .map_err(mutate_err_to_response)
}

async fn handle_patch_session_parent(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchSessionParentBody>,
) -> Result<Json<PatchSessionParentResult>, (StatusCode, Json<serde_json::Value>)> {
    if let Some(ref new_parent_id) = body.parent_session_id {
        state
            .session_routes
            .guard_agent_caller(caller_session_id(&headers), new_parent_id)
            .await
            .map_err(chat_err_to_response)?;
    }
    state
        .session_routes
        .patch_session_parent(&id, body.parent_session_id)
        .await
        .map(Json)
        .map_err(|err| match err {
            vst_routes::session_parent::PatchSessionParentError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            vst_routes::session_parent::PatchSessionParentError::BadRequest(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            vst_routes::session_parent::PatchSessionParentError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

fn mutate_err_to_response(err: MutateError) -> (StatusCode, Json<serde_json::Value>) {
    match err {
        MutateError::NotFound(m) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        ),
        MutateError::Archived(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        ),
        MutateError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    }
}

async fn handle_done_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .done_session(&id)
        .await
        .map(|res| Json(serde_json::json!({ "ok": res.ok })))
        .map_err(|e| match e {
            DoneError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            DoneError::NotAgent(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            DoneError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

async fn handle_view_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<
    Json<vst_types::rest::sessions::SessionViewedResponse>,
    (StatusCode, Json<serde_json::Value>),
> {
    state
        .session_routes
        .mark_session_viewed(&id)
        .await
        .map(Json)
        .map_err(|e| match e {
            vst_routes::session_viewed::SessionViewedError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            vst_routes::session_viewed::SessionViewedError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

fn resume_err_to_response(e: ResumeError) -> (StatusCode, Json<serde_json::Value>) {
    match e {
        ResumeError::NotFound(m) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        ),
        ResumeError::NotRunning(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m })),
        ),
        ResumeError::Archived(m) | ResumeError::BadRequest(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        ),
        ResumeError::Account(problem) => account_problem_response(&problem),
        ResumeError::AskUnsupported(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
        ),
        ResumeError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    }
}

async fn handle_undone_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<
    Json<vst_types::rest::sessions::SessionUndoneResponse>,
    (StatusCode, Json<serde_json::Value>),
> {
    use vst_routes::session_undone::UndoneError;
    state
        .session_routes
        .undone_session(&id)
        .await
        .map(Json)
        .map_err(|e| match e {
            UndoneError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            UndoneError::NotDone(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            UndoneError::Resume(re) => resume_err_to_response(re),
        })
}

async fn handle_resume_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::rest::shared::Session>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .resume_session(&id)
        .await
        .map(Json)
        .map_err(resume_err_to_response)
}

async fn handle_reset_session(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(raw): Json<serde_json::Value>,
) -> Result<Json<vst_types::rest::sessions::ResetResult>, (StatusCode, Json<serde_json::Value>)> {
    // Parse by hand so an unknown enum value (e.g. `carryOver: "bogus"`) is a
    // 400 like every other route, not axum's typed-extractor 422.
    let body: ResetBody = serde_json::from_value(raw).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("Validation error: {e}") })),
        )
    })?;
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    // Run the body in its own task and await the JoinHandle (plan Decision 7):
    // stop-first can kill the caller's own `vst` CLI (self-restart), and a
    // dropped HTTP connection must not abort a reset mid-way.
    let routes = state.session_routes.clone();
    let caller = caller_session_id(&headers).map(str::to_string);
    let join = tokio::spawn(async move {
        routes
            .reset_session_with_caller(&id, &body, caller.as_deref())
            .await
    });
    let result = match join.await {
        Ok(result) => result,
        Err(e) => Err(ResetError::Internal(format!("reset task failed: {e}"))),
    };
    result.map(Json).map_err(|e| match e {
        ResetError::PermissionAgentCaller(m) => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_AGENT_CALLER" })),
        ),
        ResetError::NotFound(m) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        ),
        ResetError::NotAgent(m) | ResetError::Archived(m) | ResetError::BadRequest(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        ),
        // Machine-readable `code` so the UI can offer a replacement mode
        // (retry with `modeId`) instead of just showing the error.
        ResetError::NoMode(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m, "code": "no_mode" })),
        ),
        ResetError::ModeNotFound(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m, "code": "mode_not_found" })),
        ),
        ResetError::JsonUnsupported(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m, "code": "json_unsupported" })),
        ),
        ResetError::HandoffFailed(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "handoff_failed" })),
        ),
        ResetError::Cancelled(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "reset_cancelled" })),
        ),
        ResetError::BusyTimeout(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "busy_timeout" })),
        ),
        ResetError::InProgress(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "reset_in_progress" })),
        ),
        ResetError::Comment(e) => {
            let p = vst_routes::comment_http::comment_error_parts(&e);
            (
                StatusCode::from_u16(p.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                Json(p.body()),
            )
        }
        ResetError::Account(problem) => account_problem_response(&problem),
        ResetError::AlreadyOnAccount(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m, "code": "already_on_account" })),
        ),
        ResetError::AgentBusy(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "agent_busy" })),
        ),
        ResetError::HandoverFailed(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "handover_failed" })),
        ),
        ResetError::AskUnsupported(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
        ),
        ResetError::SessionBusy(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "SESSION_BUSY" })),
        ),
        ResetError::AwaitingApproval(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "AWAITING_APPROVAL" })),
        ),
        ResetError::UndoAvailable => undo_available_response(),
        ResetError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    })
}

/// `POST /sessions/:id/reset/cancel` — cancel an in-flight reset (plan
/// Decision 5). `cancelled: false` when none is running or it already passed
/// its point of no return.
async fn handle_cancel_reset(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<CancelResetResult>, (StatusCode, Json<serde_json::Value>)> {
    match find_session_context(&state.store, &id).await {
        Some(SessionContext::Worktree { .. })
        | Some(SessionContext::Direct { .. })
        | Some(SessionContext::Vibe { .. }) => {}
        _ => {
            return Err((
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": format!("Session '{id}' not found") })),
            ));
        }
    }
    let cancelled = state.session_routes.cancel_reset(&id);
    Ok(Json(CancelResetResult {
        ok: true,
        cancelled,
    }))
}

async fn handle_handoff_session(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<HandoffResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .handoff_session(&id)
        .await
        .map(Json)
        .map_err(|e| match e {
            HandoffRouteError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            HandoffRouteError::NotAgent(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            HandoffRouteError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

async fn handle_send_session(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<InputBody>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .send_session_with_caller(&id, body, caller_session_id(&headers))
        .await
        .map(|res| Json(OkResult { ok: res.ok }))
        .map_err(chat_err_to_response)
}

#[derive(Deserialize)]
struct WaitQuery {
    ids: Option<String>,
    parent_id: Option<String>,
    all: Option<bool>,
    timeout_secs: Option<u64>,
}

async fn handle_wait_sessions(
    State(state): State<AppState>,
    Query(q): Query<WaitQuery>,
) -> Result<Json<WaitResult>, (StatusCode, Json<serde_json::Value>)> {
    let ids: Vec<String> = q
        .ids
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let params = WaitSessionsParams {
        ids,
        parent_id: q.parent_id,
        all: q.all.unwrap_or(false),
        timeout_secs: q.timeout_secs,
    };
    state
        .session_routes
        .wait_sessions(params)
        .await
        .map(Json)
        .map_err(|e| match e {
            WaitRouteError::BadRequest(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m, "code": "VALIDATION_ERROR" })),
            ),
            WaitRouteError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m, "code": "NOT_FOUND" })),
            ),
        })
}

async fn handle_chat_session(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ChatBody>,
) -> Result<(StatusCode, Json<EnqueueChatResult>), (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .chat_session_outcome_with_caller(&id, body, caller_session_id(&headers))
        .await
        .map(|o| {
            // A duplicate `clientMessageId` is not a new acceptance: 200.
            let status = if o.duplicate {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            };
            (status, Json(o.result))
        })
        .map_err(chat_err_to_response)
}

async fn handle_dismiss_notice(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .dismiss_notice(&id)
        .await
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(chat_err_to_response)
}

async fn handle_promote_notice(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .promote_notice(&id)
        .await
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(chat_err_to_response)
}

async fn handle_stop_active_turn(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<StopTurnResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .stop_active_turn(&id, None)
        .await
        .map(Json)
        .map_err(chat_err_to_response)
}

async fn handle_stop_active_turn_with_id(
    State(state): State<AppState>,
    axum::extract::Path((id, turn_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<StopTurnResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .stop_active_turn(&id, Some(&turn_id))
        .await
        .map(Json)
        .map_err(chat_err_to_response)
}

async fn handle_cancel_queued_turn(
    State(state): State<AppState>,
    axum::extract::Path((id, turn_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .cancel_queued_turn(&id, &turn_id)
        .await
        .map(|res| Json(OkResult { ok: res.ok }))
        .map_err(chat_err_to_response)
}

async fn handle_edit_queued_turn(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path((id, turn_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<EditQueuedResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .edit_queued_turn(&id, &turn_id)
        .await
        .map(Json)
        .map_err(chat_err_to_response)
}

async fn handle_resubmit_queued_turn(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path((id, turn_id)): axum::extract::Path<(String, String)>,
    Json(body): Json<ResubmitBody>,
) -> Result<Json<TurnActionResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .resubmit_queued_turn(&id, &turn_id, body)
        .await
        .map(Json)
        .map_err(chat_err_to_response)
}

async fn handle_promote_queued_turn(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path((id, turn_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<TurnActionResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .promote_queued_turn(&id, &turn_id)
        .await
        .map(Json)
        .map_err(chat_err_to_response)
}

async fn handle_patch_chat_model(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchModelBody>,
) -> Result<Json<PatchModelResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .patch_chat_model(&id, body)
        .await
        .map(Json)
        .map_err(chat_err_to_response)
}

async fn handle_patch_session_mode(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchSessionModeBody>,
) -> Result<Json<PatchSessionModeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .patch_session_mode(&id, body)
        .await
        .map(Json)
        .map_err(|e| match e {
            vst_routes::sessions::PatchSessionModeError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            vst_routes::sessions::PatchSessionModeError::BadRequest(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            vst_routes::sessions::PatchSessionModeError::UndoAvailable => undo_available_response(),
            vst_routes::sessions::PatchSessionModeError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

fn undo_available_response() -> (StatusCode, Json<serde_json::Value>) {
    let message = vst_routes::chat_history::undo_window::UNDO_AVAILABLE;
    (
        StatusCode::CONFLICT,
        Json(serde_json::json!({ "error": message, "code": "undo_available" })),
    )
}

async fn handle_patch_session_channel(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PatchChannelBody>,
) -> Result<Json<PatchChannelResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .patch_session_channel(&id, body)
        .await
        .map(Json)
        .map_err(|e| match e {
            ChannelError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            ChannelError::NotAgent(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            ChannelError::NoMode(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m, "code": "no_mode" })),
            ),
            ChannelError::ModeNotFound(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m, "code": "mode_not_found" })),
            ),
            ChannelError::BadRequest(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            ChannelError::JsonUnsupported(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            ChannelError::NotIdle => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": "NOT_IDLE" })),
            ),
            ChannelError::Account(problem) => account_problem_response(&problem),
            ChannelError::AskUnsupported(m) => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
            ),
            ChannelError::SessionBusy(m) => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": m, "code": "SESSION_BUSY" })),
            ),
            ChannelError::AwaitingApproval(m) => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": m, "code": "AWAITING_APPROVAL" })),
            ),
            ChannelError::UndoAvailable => undo_available_response(),
            ChannelError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

#[derive(Deserialize)]
struct TranscriptReqQuery {
    #[serde(rename = "aroundSeq")]
    around_seq: Option<String>,
    #[serde(rename = "beforeSeq")]
    before_seq: Option<String>,
    limit: Option<String>,
    since: Option<String>,
    all: Option<String>,
}

async fn handle_get_session_transcript(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(q): Query<TranscriptReqQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if let Some(around_seq) = &q.around_seq {
        return transcript_search_route::around(&state, &id, around_seq, q.limit.as_deref())
            .await
            .and_then(|Json(page)| {
                serde_json::to_value(page).map(Json).map_err(|e| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(serde_json::json!({ "error": e.to_string() })),
                    )
                })
            });
    }
    let query = TranscriptQuery {
        before_seq: q.before_seq,
        limit: q.limit,
        since: q.since,
        all: q.all,
    };
    state
        .session_routes
        .get_session_transcript(&id, query)
        .await
        .map(|res| match res {
            TranscriptResponse::All(a) => Json(serde_json::to_value(a).unwrap()),
            TranscriptResponse::Since(s) => Json(serde_json::to_value(s).unwrap()),
            TranscriptResponse::Page(p) => Json(serde_json::to_value(p).unwrap()),
        })
        .map_err(|e| match e {
            TranscriptError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            TranscriptError::NotJson(m) | TranscriptError::InvalidQuery(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            TranscriptError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

pub(crate) fn caller_session_id(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers
        .get("x-vst-session")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn permission_err_to_response(
    err: vst_routes::permission_routes::PermissionRouteError,
) -> (StatusCode, Json<serde_json::Value>) {
    use vst_routes::permission_routes::PermissionRouteError;
    match err {
        PermissionRouteError::NotFound(m) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        ),
        PermissionRouteError::AskUnsupported(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_ASK_UNSUPPORTED" })),
        ),
        PermissionRouteError::AlreadyAnswered(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_ALREADY_ANSWERED" })),
        ),
        PermissionRouteError::ChoiceNotOffered(m) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_CHOICE_NOT_OFFERED" })),
        ),
        PermissionRouteError::AgentCaller(m) => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": m, "code": "PERMISSION_AGENT_CALLER" })),
        ),
        PermissionRouteError::SessionBusy(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "SESSION_BUSY" })),
        ),
        PermissionRouteError::AwaitingApproval(m) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m, "code": "AWAITING_APPROVAL" })),
        ),
        PermissionRouteError::Validation(m) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "error": m })),
        ),
        PermissionRouteError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    }
}

async fn handle_restart_session_permissions(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::SessionPermissions>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .restart_terminal_permissions(&id, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(permission_err_to_response)
}

async fn handle_get_session_permissions(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::SessionPermissions>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .get_session_permissions(&id)
        .await
        .map(Json)
        .map_err(permission_err_to_response)
}

async fn handle_patch_session_permissions(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::PatchPermissionBody>,
) -> Result<Json<vst_types::SessionPermissions>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .patch_session_permissions(&id, body.permission_choice, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(permission_err_to_response)
}

async fn handle_answer_session_permission(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path((id, request_id)): axum::extract::Path<(String, String)>,
    Json(body): Json<vst_types::AnswerPermissionBody>,
) -> Result<Json<vst_types::SessionPermissions>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .answer_session_permission(&id, &request_id, body.choice, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(permission_err_to_response)
}

async fn handle_delete_session_allowed_kind(
    State(state): State<AppState>,
    axum::extract::Path((id, kind)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::SessionPermissions>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .delete_session_allowed_kind(&id, &kind)
        .await
        .map(Json)
        .map_err(permission_err_to_response)
}

async fn handle_patch_worktree_permissions(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::PatchPermissionBody>,
) -> Result<Json<vst_types::PermissionChangeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .patch_worktree_permissions(&id, body.permission_choice, caller_session_id(&headers))
        .await
        .map(Json)
        .map_err(permission_err_to_response)
}

async fn handle_patch_vibe_permissions(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::PatchPermissionBody>,
) -> Result<Json<vst_types::PermissionChangeResult>, (StatusCode, Json<serde_json::Value>)> {
    let res = state
        .session_routes
        .patch_vibe_permissions(&id, body.permission_choice, caller_session_id(&headers))
        .await
        .map_err(permission_err_to_response)?;
    if let Ok(vibe) = state.vibe_routes.get(&id).await {
        state
            .broadcaster
            .send(vst_types::ServerEvent::VibeUpserted { vibe });
    }
    Ok(Json(res))
}

fn vibe_err(err: VibeRouteError) -> (StatusCode, Json<serde_json::Value>) {
    err.into_http_pair()
}

/// Errors of the Vibe file routes, shaped like the project file routes' errors.
pub(crate) fn vibe_file_err(err: VibeRouteError) -> (StatusCode, Json<serde_json::Value>) {
    let status = StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (
        status,
        Json(serde_json::json!({ "error": err.message, "reason": err.code })),
    )
}

async fn handle_vibe_tree(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<PathQuery>,
) -> Result<Json<Vec<TreeEntry>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .tree(&id, query.path.as_deref(), query.show_hidden)
        .await
        .map(Json)
        .map_err(vibe_file_err)
}

async fn handle_vibe_get_file(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let resp = state
        .vibe_routes
        .get_file(&id, &file_path)
        .await
        .map_err(vibe_file_err)?;
    vst_routes::file_serving::render_file_response(
        resp,
        &headers,
        &method,
        harden_raw_file_response,
    )
    .await
}

async fn handle_vibe_stat(
    State(state): State<AppState>,
    axum::extract::Path((id, file_path)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::worktrees::FileStat>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .stat_file(&id, &file_path)
        .await
        .map(Json)
        .map_err(vibe_file_err)
}

async fn handle_vibe_artifact_stat(
    State(state): State<AppState>,
    axum::extract::Path((id, artifact_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::worktrees::FileStat>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .stat_artifact(&id, &artifact_id)
        .await
        .map(Json)
        .map_err(vibe_file_err)
}

async fn handle_vibe_resolve_link(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<ResolveLinkBody>,
) -> Result<Json<ResolveLinkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .resolve_link(&id, &body.path, body.cwd.as_deref())
        .await
        .map(Json)
        .map_err(vibe_file_err)
}

async fn handle_list_vibes(
    State(state): State<AppState>,
) -> Result<Json<Vec<vst_types::rest::vibes::Vibe>>, (StatusCode, Json<serde_json::Value>)> {
    state.vibe_routes.list().await.map(Json).map_err(vibe_err)
}

async fn handle_create_vibe(
    State(state): State<AppState>,
    Json(body): Json<vst_types::rest::vibes::CreateVibeBody>,
) -> Result<(StatusCode, Json<vst_types::rest::vibes::Vibe>), (StatusCode, Json<serde_json::Value>)>
{
    state
        .vibe_routes
        .create(body)
        .await
        .map(|v| (StatusCode::CREATED, Json(v)))
        .map_err(vibe_err)
}

async fn handle_get_vibe(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::rest::vibes::Vibe>, (StatusCode, Json<serde_json::Value>)> {
    state.vibe_routes.get(&id).await.map(Json).map_err(vibe_err)
}

async fn handle_patch_vibe(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::vibes::PatchVibeBody>,
) -> Result<Json<vst_types::rest::vibes::Vibe>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .patch(&id, body)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_delete_vibe(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .delete(&id)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(vibe_err)
}

async fn handle_vibe_delete_preview(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::rest::vibes::VibeDeletePreview>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .vibe_routes
        .delete_preview(&id)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_vibe_pin(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<PinBody>,
) -> Result<Json<PinResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .pin(&id, body.pinned)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_get_vibe_about(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::rest::vibes::VibeAboutResponse>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .vibe_routes
        .get_about(&id)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_put_vibe_about(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::vibes::PutVibeAboutBody>,
) -> Result<Json<vst_types::rest::vibes::VibeAboutResponse>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .vibe_routes
        .put_about(&id, body.text)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_list_vibe_memory(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<Vec<vst_types::rest::vibes::MemoryEntry>>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .list_memory(&id)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_add_vibe_memory(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::vibes::CreateMemoryEntryBody>,
) -> Result<
    (StatusCode, Json<vst_types::rest::vibes::MemoryEntry>),
    (StatusCode, Json<serde_json::Value>),
> {
    state
        .vibe_routes
        .add_memory(&id, body.text)
        .await
        .map(|e| (StatusCode::CREATED, Json(e)))
        .map_err(vibe_err)
}

async fn handle_replace_vibe_memory(
    State(state): State<AppState>,
    axum::extract::Path((id, entry_id)): axum::extract::Path<(String, String)>,
    Json(body): Json<vst_types::rest::vibes::PatchMemoryEntryBody>,
) -> Result<Json<vst_types::rest::vibes::MemoryEntry>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .replace_memory(&id, &entry_id, body.text)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_delete_vibe_memory(
    State(state): State<AppState>,
    axum::extract::Path((id, entry_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .delete_memory(&id, &entry_id)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(vibe_err)
}

async fn handle_list_vibe_topics(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<
    Json<Vec<vst_types::rest::vibes::VibeTopicSummary>>,
    (StatusCode, Json<serde_json::Value>),
> {
    state
        .vibe_routes
        .list_topics(&id)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_get_vibe_topic(
    State(state): State<AppState>,
    axum::extract::Path((id, name)): axum::extract::Path<(String, String)>,
) -> Result<Json<vst_types::rest::vibes::VibeTopicResponse>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .vibe_routes
        .get_topic(&id, &name)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_put_vibe_topic(
    State(state): State<AppState>,
    axum::extract::Path((id, name)): axum::extract::Path<(String, String)>,
    Json(body): Json<vst_types::rest::vibes::PutVibeTopicBody>,
) -> Result<Json<vst_types::rest::vibes::VibeTopicResponse>, (StatusCode, Json<serde_json::Value>)>
{
    state
        .vibe_routes
        .put_topic(&id, &name, body.text)
        .await
        .map(Json)
        .map_err(vibe_err)
}

async fn handle_delete_vibe_topic(
    State(state): State<AppState>,
    axum::extract::Path((id, name)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .delete_topic(&id, &name)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(vibe_err)
}

async fn handle_vibe_external_keep(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::vibes::VibeExternalActionBody>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .keep_external(&id, &body.file)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(vibe_err)
}

async fn handle_vibe_external_revert(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::vibes::VibeExternalActionBody>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .vibe_routes
        .revert_external(&id, &body.file)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(vibe_err)
}

fn space_err(err: SpaceRouteError) -> (StatusCode, Json<serde_json::Value>) {
    err.into_http_pair()
}

async fn handle_list_spaces(
    State(state): State<AppState>,
) -> Result<Json<Vec<vst_types::rest::spaces::Space>>, (StatusCode, Json<serde_json::Value>)> {
    state.space_routes.list().await.map(Json).map_err(space_err)
}

async fn handle_create_space(
    State(state): State<AppState>,
    Json(body): Json<vst_types::rest::spaces::CreateSpaceBody>,
) -> Result<(StatusCode, Json<vst_types::rest::spaces::Space>), (StatusCode, Json<serde_json::Value>)>
{
    state
        .space_routes
        .create(body)
        .await
        .map(|(s, created)| {
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(s))
        })
        .map_err(space_err)
}

async fn handle_get_space(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::rest::spaces::Space>, (StatusCode, Json<serde_json::Value>)> {
    state
        .space_routes
        .get(&id)
        .await
        .map(Json)
        .map_err(space_err)
}

async fn handle_patch_space(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::spaces::PatchSpaceBody>,
) -> Result<Json<vst_types::rest::spaces::Space>, (StatusCode, Json<serde_json::Value>)> {
    state
        .space_routes
        .patch(&id, body)
        .await
        .map(Json)
        .map_err(space_err)
}

async fn handle_delete_space(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .space_routes
        .delete(&id)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(space_err)
}

async fn handle_pin_space(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::spaces::PinSpaceBody>,
) -> Result<Json<PinResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .space_routes
        .pin(&id, body)
        .await
        .map(Json)
        .map_err(space_err)
}

async fn handle_add_space_member(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::spaces::NewSpaceMember>,
) -> Result<
    Json<vst_types::rest::spaces::AddSpaceMemberResponse>,
    (StatusCode, Json<serde_json::Value>),
> {
    state
        .space_routes
        .add_member(&id, body)
        .await
        .map(Json)
        .map_err(space_err)
}

async fn handle_remove_space_member(
    State(state): State<AppState>,
    axum::extract::Path((id, member_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .space_routes
        .remove_member(&id, &member_id)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(space_err)
}

async fn handle_reorder_space_members(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<vst_types::rest::spaces::ReorderSpaceMembersBody>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .space_routes
        .reorder_members(&id, body)
        .await
        .map(|()| Json(OkResult { ok: true }))
        .map_err(space_err)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenSpaceBody {
    #[serde(default)]
    new_window: bool,
}

async fn handle_open_space(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    body: Option<Json<OpenSpaceBody>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let space = state.space_routes.get(&id).await.map_err(space_err)?;
    let new_window = body.map(|b| b.0.new_window).unwrap_or(false);
    state.open_routes.emit_navigate(
        vst_routes::open::NavigateTarget {
            space_id: Some(space.id.clone()),
            ..Default::default()
        },
        new_window,
    );
    Ok(Json(serde_json::json!({ "ok": true, "spaceId": space.id })))
}

async fn handle_get_session_meta(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<vst_types::domain::SessionMeta>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .get_session_meta(&id)
        .await
        .map(Json)
        .map_err(|e| match e {
            TranscriptError::NotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            TranscriptError::NotJson(m) | TranscriptError::InvalidQuery(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            TranscriptError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

// ── Scheduled-message handlers ────────────────────────────────────────────────

async fn handle_schedule_create(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<CreateScheduledMessageBody>,
) -> Result<
    (
        StatusCode,
        Json<vst_types::rest::sessions::CreateScheduledMessageResponse>,
    ),
    (StatusCode, Json<serde_json::Value>),
> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .schedule_create(&id, body)
        .await
        .map(|res| (StatusCode::ACCEPTED, Json(res)))
        .map_err(chat_err_to_response)
}

async fn handle_schedule_list(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<
    Json<vst_types::rest::sessions::ScheduleSnapshotDto>,
    (StatusCode, Json<serde_json::Value>),
> {
    state
        .session_routes
        .schedule_list(&id)
        .await
        .map(Json)
        .map_err(chat_err_to_response)
}

async fn handle_schedule_cancel(
    State(state): State<AppState>,
    axum::extract::Path((id, msg_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .schedule_cancel(&id, &msg_id)
        .await
        .map(|_| Json(OkResult { ok: true }))
        .map_err(chat_err_to_response)
}

async fn handle_schedule_edit(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path((id, msg_id)): axum::extract::Path<(String, String)>,
    Json(body): Json<EditScheduledMessageBody>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .schedule_edit(&id, &msg_id, body)
        .await
        .map(|_| Json(OkResult { ok: true }))
        .map_err(chat_err_to_response)
}

async fn handle_schedule_retry(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path((id, msg_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .schedule_retry(&id, &msg_id)
        .await
        .map(|_| Json(OkResult { ok: true }))
        .map_err(chat_err_to_response)
}

async fn handle_schedule_dismiss(
    State(state): State<AppState>,
    axum::extract::Path((id, msg_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .schedule_dismiss(&id, &msg_id)
        .await
        .map(|_| Json(OkResult { ok: true }))
        .map_err(chat_err_to_response)
}

async fn handle_schedule_send_now(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    axum::extract::Path((id, msg_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .session_routes
        .guard_agent_caller(caller_session_id(&headers), &id)
        .await
        .map_err(chat_err_to_response)?;
    state
        .session_routes
        .schedule_send_now(&id, &msg_id)
        .await
        .map(|_| Json(OkResult { ok: true }))
        .map_err(chat_err_to_response)
}

/// Every chat/schedule error ships as `{ error, code }` (`code` is the stable
/// SCREAMING_SNAKE name of the variant) so the UI never string-matches.
pub(crate) fn chat_err_to_response(err: ChatRouteError) -> (StatusCode, Json<serde_json::Value>) {
    let code = err.code();
    // Comment refusals share the comment routes' mapping and body shape.
    if let ChatRouteError::Comment(e) = &err {
        let p = vst_routes::comment_http::comment_error_parts(e);
        return (
            StatusCode::from_u16(p.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            Json(p.body()),
        );
    }
    let (status, message) = match err {
        ChatRouteError::NotFound(m) => (StatusCode::NOT_FOUND, m),
        ChatRouteError::BadRequest(m)
        | ChatRouteError::Archived(m)
        | ChatRouteError::AttachmentNotFound(m)
        | ChatRouteError::AttachmentsRequireJson(m)
        | ChatRouteError::NotJson(m)
        | ChatRouteError::UnknownModel(m)
        | ChatRouteError::AgentExited(m)
        | ChatRouteError::NotSchedulable(m)
        | ChatRouteError::TerminalDeliveryUnsupported(m) => (StatusCode::BAD_REQUEST, m),
        ChatRouteError::NotRunning(m)
        | ChatRouteError::NoActiveTurn(m)
        | ChatRouteError::Done(m)
        | ChatRouteError::AlreadyDelivering(m)
        | ChatRouteError::SessionBusy(m)
        | ChatRouteError::AwaitingApproval(m) => (StatusCode::CONFLICT, m),
        ChatRouteError::PermissionAgentCaller(m) => (StatusCode::FORBIDDEN, m),
        ChatRouteError::TurnNotFound(m)
        | ChatRouteError::NotEditing(m)
        | ChatRouteError::TurnNotQueued(m) => (StatusCode::NOT_FOUND, m),
        ChatRouteError::ModelListUnavailable(m) => (StatusCode::BAD_GATEWAY, m),
        ChatRouteError::Comment(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        ChatRouteError::Internal(m) => (StatusCode::INTERNAL_SERVER_ERROR, m),
    };
    (
        status,
        Json(serde_json::json!({ "error": message, "code": code })),
    )
}

// ── Attachments ───────────────────────────────────────────────────────────
//
// The web-ui client (`web-ui/src/api/client.ts`'s `uploadAttachments`) sends a
// real `multipart/form-data` request (browser `FormData`, field name `files`,
// no explicit Content-Type so the browser sets the boundary). This must be
// parsed with axum's `Multipart` extractor, NOT `Json<...>` — a `Json`
// extractor rejects any non-`application/json` request before the handler
// body ever runs. See `.vibekit/reports/2026-09-22-attachment-upload-debug.md`
// for the full root-cause writeup of the regression this fixes.
//
// We enforce `MAX_FILE_BYTES`/`MAX_BODY_BYTES` while streaming field chunks so
// an oversized upload is rejected (413) without buffering the whole body into
// memory first; `AttachmentRoutes::upload_attachments` re-checks per-file size
// too, so this is a belt-and-braces early-exit, not the only enforcement.
async fn handle_upload_attachments(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    mut multipart: axum::extract::Multipart,
) -> Result<Json<AttachmentsResult>, (StatusCode, Json<serde_json::Value>)> {
    fn bad_request(msg: impl Into<String>) -> (StatusCode, Json<serde_json::Value>) {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg.into() })),
        )
    }

    let mut parts: Vec<UploadPart> = Vec::new();
    let mut total_bytes: usize = 0;

    loop {
        let field = match multipart.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => break,
            Err(e) => {
                return Err(bad_request(format!("invalid multipart body: {e}")));
            }
        };

        if field.name() != Some("files") {
            // Ignore unrelated fields rather than rejecting the whole request.
            continue;
        }

        let filename = field
            .file_name()
            .map(str::to_string)
            .unwrap_or_else(|| "upload".to_string());
        let content_type = field.content_type().map(str::to_string);

        let mut field = field;
        let mut data: Vec<u8> = Vec::new();
        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    total_bytes += chunk.len();
                    if total_bytes > MAX_BODY_BYTES {
                        return Err((
                            StatusCode::PAYLOAD_TOO_LARGE,
                            Json(serde_json::json!({
                                "error": format!("request body exceeds {MAX_BODY_BYTES} bytes")
                            })),
                        ));
                    }
                    if data.len() + chunk.len() > MAX_FILE_BYTES {
                        return Err((
                            StatusCode::PAYLOAD_TOO_LARGE,
                            Json(serde_json::json!({
                                "error": format!(
                                    "file '{filename}' exceeds {MAX_FILE_BYTES} bytes"
                                )
                            })),
                        ));
                    }
                    data.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    return Err(bad_request(format!("invalid multipart body: {e}")));
                }
            }
        }

        parts.push(UploadPart {
            filename,
            content_type,
            data,
        });
    }

    state
        .attachment_routes
        .upload_attachments(&id, parts)
        .await
        .map(Json)
        .map_err(|e| match e {
            AttachmentRouteError::SessionNotFound(m) | AttachmentRouteError::UploadNotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::NotAgentSession(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::NoFilesProvided => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "No files provided" })),
            ),
            AttachmentRouteError::InvalidFilename(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::FileTooLarge(m) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

async fn handle_delete_attachment(
    State(state): State<AppState>,
    axum::extract::Path((id, upload_id)): axum::extract::Path<(String, String)>,
) -> Result<Json<DeleteAttachmentResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .attachment_routes
        .delete_attachment(&id, &upload_id)
        .await
        .map(Json)
        .map_err(|e| match e {
            AttachmentRouteError::SessionNotFound(m) | AttachmentRouteError::UploadNotFound(m) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::NotAgentSession(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::NoFilesProvided => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "No files provided" })),
            ),
            AttachmentRouteError::InvalidFilename(m) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::FileTooLarge(m) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(serde_json::json!({ "error": m })),
            ),
            AttachmentRouteError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })
}

// ── Modes ─────────────────────────────────────────────────────────────────

async fn handle_supported_clis(State(state): State<AppState>) -> Json<Vec<SupportedCli>> {
    Json(state.mode_routes.list_supported_clis().await)
}

#[derive(Deserialize)]
struct CliQuery {
    cli: Option<String>,
}

async fn handle_cli_models(
    State(state): State<AppState>,
    Query(q): Query<CliQuery>,
) -> Result<Json<CliModels>, (StatusCode, Json<serde_json::Value>)> {
    let cli_id = match q.cli.as_deref() {
        Some("claude") => vst_types::CliId::Claude,
        Some("cursor") => vst_types::CliId::Cursor,
        Some("opencode") => vst_types::CliId::Opencode,
        Some("agy") => vst_types::CliId::Agy,
        Some("codex") => vst_types::CliId::Codex,
        Some("pi") => vst_types::CliId::Pi,
        Some("omp") => vst_types::CliId::Omp,
        Some("grok") => vst_types::CliId::Grok,
        _ => vst_types::CliId::Claude,
    };
    Ok(Json(state.mode_routes.resolve_cli_models(cli_id).await))
}

async fn handle_get_modes(State(state): State<AppState>) -> Json<Vec<Mode>> {
    Json(state.mode_routes.list_modes().await)
}

async fn handle_create_mode(
    State(state): State<AppState>,
    Json(body): Json<CreateModeBody>,
) -> Result<Json<Mode>, (StatusCode, Json<serde_json::Value>)> {
    state
        .mode_routes
        .create_mode(body)
        .await
        .map(Json)
        .map_err(mode_err_to_response)
}

async fn handle_update_mode(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    Json(body): Json<UpdateModeBody>,
) -> Result<Json<Mode>, (StatusCode, Json<serde_json::Value>)> {
    state
        .mode_routes
        .update_mode(&id, body)
        .await
        .map(Json)
        .map_err(mode_err_to_response)
}

async fn handle_delete_mode(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<DeleteModeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .mode_routes
        .delete_mode(&id)
        .await
        .map(Json)
        .map_err(mode_err_to_response)
}

fn mode_err_to_response(err: ModeRouteError) -> (StatusCode, Json<serde_json::Value>) {
    match err {
        ModeRouteError::Validation(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        ),
        ModeRouteError::Conflict {
            message,
            conflict_with,
        } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": message, "conflictWith": conflict_with })),
        ),
        ModeRouteError::NotFound(m) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        ),
        ModeRouteError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    }
}

async fn handle_starter_bundle(
    State(state): State<AppState>,
    axum::extract::Path(cli): axum::extract::Path<String>,
) -> Result<Json<StarterBundleResult>, (StatusCode, Json<serde_json::Value>)> {
    let cli_id = match cli.parse::<vst_types::CliId>() {
        Ok(c) => c,
        Err(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "unknown_cli" })),
            ))
        }
    };
    let outcome = state.mode_routes.ensure_starter_bundle(cli_id).await;
    let already_complete =
        outcome.models_error.is_none() && outcome.created.is_empty() && outcome.skipped.is_empty();
    Ok(Json(StarterBundleResult {
        created: outcome.created,
        already_present: outcome.already_present,
        skipped: outcome.skipped,
        used_fallback: outcome.used_fallback,
        already_complete,
        models_error: outcome.models_error,
    }))
}

// ── OOBE ──────────────────────────────────────────────────────────────────

async fn handle_oobe_state(State(state): State<AppState>) -> Json<OobeStateResponse> {
    Json(state.oobe_routes.get_state().await)
}

async fn handle_oobe_step1(
    State(state): State<AppState>,
    Json(body): Json<ConfirmStep1Body>,
) -> Result<Json<ConfirmStep1Result>, (StatusCode, Json<serde_json::Value>)> {
    state
        .oobe_routes
        .confirm_step1(body.default_projects_dir)
        .await
        .map(Json)
        .map_err(oobe_err_to_response)
}

async fn handle_oobe_step2(State(state): State<AppState>) -> Json<ConfirmStep2Result> {
    Json(state.oobe_routes.confirm_step2().await)
}

async fn handle_doctor(State(state): State<AppState>) -> Json<DoctorReport> {
    Json(crate::doctor::build_report(&state.store, &state.tmux, &state.paths, &state.scm).await)
}

/// Thin wrapper: all validation lives in `doctor::kill_orphan_session`.
async fn handle_doctor_kill_orphan_session(
    State(state): State<AppState>,
    axum::extract::Path(name): axum::extract::Path<String>,
) -> (StatusCode, Json<serde_json::Value>) {
    match crate::doctor::kill_orphan_session(&state.store, &state.tmux, &name).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(crate::doctor::KillOrphanError::NotOrphan) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "NOT_ORPHAN" })),
        ),
    }
}

async fn handle_oobe_detect_and_bundle(
    State(state): State<AppState>,
) -> Json<DetectAndBundleResult> {
    Json(state.oobe_routes.detect_and_bundle().await)
}

async fn handle_oobe_complete(
    State(state): State<AppState>,
) -> Result<Json<CompleteOobeResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .oobe_routes
        .complete()
        .await
        .map(Json)
        .map_err(oobe_err_to_response)
}

fn oobe_err_to_response(err: OobeRouteError) -> (StatusCode, Json<serde_json::Value>) {
    match err {
        OobeRouteError::ValidationError(m) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        ),
        OobeRouteError::NoModeForDetectedCli => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "no_mode_for_detected_cli" })),
        ),
    }
}

// ── Settings ──────────────────────────────────────────────────────────────

async fn handle_get_settings(State(state): State<AppState>) -> Json<Settings> {
    Json(state.settings_routes.get_settings().await)
}

async fn handle_patch_settings(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<PatchSettingsBody>,
) -> Result<Json<PatchSettingsResult>, (StatusCode, Json<serde_json::Value>)> {
    let perms_req = body.permissions;
    let mut res = state
        .settings_routes
        .patch_settings_with_caller(body, caller_session_id(&headers))
        .await
        .map_err(|e| match e {
            SettingsRouteError::DefaultProjectsDirNotAbsolute
            | SettingsRouteError::SkillPathsNotAbsolute
            | SettingsRouteError::InvalidMarkdownStyle
            | SettingsRouteError::InvalidDefaultChannel(_) => (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": e.to_string() })),
            ),
            SettingsRouteError::AgentCaller => (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": e.to_string(),
                    "code": e.error_code()
                })),
            ),
            SettingsRouteError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": m })),
            ),
        })?;
    if let Some(perms) = perms_req {
        let (cannot_ask, waiting) = state
            .session_routes
            .broadcast_permission_impact(None)
            .await
            .map_err(permission_err_to_response)?;
        res.permissions = Some(vst_types::PermissionChangeResult {
            permission_choice: match perms.default {
                vst_types::PermissionLevel::Ask => vst_types::PermissionChoice::Ask,
                vst_types::PermissionLevel::AutoApprove => vst_types::PermissionChoice::AutoApprove,
            },
            cannot_ask,
            waiting,
        });
    }
    Ok(Json(res))
}

// ── Skills ────────────────────────────────────────────────────────────────

async fn handle_get_skills(State(state): State<AppState>) -> Json<SkillsResult> {
    Json(state.skills_routes.get_skills().await)
}

// ── LSP language survey ──────────────────────────────────────────────────

async fn handle_lsp_languages(State(state): State<AppState>) -> Json<LspLanguageSurveyResponse> {
    Json(state.lsp_routes.language_survey())
}

// ── Ordered Lists ─────────────────────────────────────────────────────────

async fn handle_get_ordered_list(
    State(state): State<AppState>,
    axum::extract::Path(scope_key): axum::extract::Path<String>,
) -> Result<Json<OrderedList>, (StatusCode, Json<serde_json::Value>)> {
    state
        .ordered_lists_routes
        .get_ordered_list(&scope_key)
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
        })
}

async fn handle_put_ordered_list(
    State(state): State<AppState>,
    axum::extract::Path(scope_key): axum::extract::Path<String>,
    Json(body): Json<PutOrderedListBody>,
) -> Result<Json<PutOrderedListResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .ordered_lists_routes
        .put_ordered_list(&scope_key, body)
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
        })
}

// ── Limits ────────────────────────────────────────────────────────────────

async fn handle_get_limits(State(state): State<AppState>) -> Json<LimitsSnapshot> {
    Json(state.limits_routes.get_limits())
}

async fn handle_refresh_limits(State(state): State<AppState>) -> Json<LimitsRefreshResult> {
    Json(state.limits_routes.refresh().await)
}

async fn handle_put_limit_slots(
    State(state): State<AppState>,
    Json(body): Json<PutLimitSlotsBody>,
) -> Result<Json<LimitsSnapshot>, (StatusCode, Json<serde_json::Value>)> {
    state
        .limits_routes
        .put_slots(body)
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
        })
}

// ── Filesystem ────────────────────────────────────────────────────────────

async fn handle_fs_check(
    State(state): State<AppState>,
    Query(q): Query<PathQuery>,
) -> Result<Json<vst_types::rest::fs::FsCheck>, (StatusCode, Json<serde_json::Value>)> {
    state
        .fs_routes
        .check(q.path.as_deref().unwrap_or(""))
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
        })
}

async fn handle_fs_complete(
    State(state): State<AppState>,
    Query(q): Query<PathQuery>,
) -> Result<Json<vst_types::rest::fs::FsComplete>, (StatusCode, Json<serde_json::Value>)> {
    state
        .fs_routes
        .complete(q.path.as_deref().unwrap_or(""))
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
        })
}

// ── Auth ──────────────────────────────────────────────────────────────────

async fn handle_auth_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> (StatusCode, [(HeaderName, HeaderValue); 1], Json<OkResult>) {
    use axum::http::header::SET_COOKIE;
    if state.no_auth || state.auth_routes.is_none() {
        let cookie = format!(
            "{}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
            COOKIE_NAME
        );
        return (
            StatusCode::OK,
            [(SET_COOKIE, HeaderValue::from_str(&cookie).unwrap())],
            Json(OkResult { ok: true }),
        );
    }
    let token = authenticate(&headers, None);
    let routes = state.auth_routes.as_ref().unwrap();
    let (code, cookie, res) = routes.logout(token.as_deref()).await;
    (
        StatusCode::from_u16(code).unwrap_or(StatusCode::OK),
        [(SET_COOKIE, HeaderValue::from_str(&cookie).unwrap())],
        Json(res),
    )
}

async fn handle_auth_sessions(
    State(state): State<AppState>,
    req: Request,
) -> Json<AuthSessionsResult> {
    if state.no_auth || state.auth_routes.is_none() {
        return Json(AuthSessionsResult {
            sessions: vec![],
            is_desktop: true,
            current_scope: "tauri".to_string(),
            current_token_id: None,
        });
    }

    let auth_hdr = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    let cookie_hdr = req
        .headers()
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok());
    let current_token_id = extract_token_id_from_auth(auth_hdr, cookie_hdr);
    let payload = req.extensions().get::<TokenPayload>();

    Json(
        state
            .auth_routes
            .as_ref()
            .unwrap()
            .sessions(payload, current_token_id)
            .await,
    )
}

async fn handle_auth_revoke_session(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    req: Request,
) -> Result<Json<OkResult>, (StatusCode, Json<serde_json::Value>)> {
    if state.no_auth || state.auth_routes.is_none() {
        return Ok(Json(OkResult { ok: true }));
    }
    let payload = req.extensions().get::<TokenPayload>();
    state
        .auth_routes
        .as_ref()
        .unwrap()
        .revoke_session(&id, payload)
        .await
        .map(Json)
        .map_err(auth_error)
}

async fn handle_auth_revoke_browser(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<RevokeBrowserResult>, (StatusCode, Json<serde_json::Value>)> {
    if state.no_auth || state.auth_routes.is_none() {
        return Ok(Json(RevokeBrowserResult {
            ok: true,
            browser_epoch: 0,
        }));
    }
    let payload = req.extensions().get::<TokenPayload>();
    state
        .auth_routes
        .as_ref()
        .unwrap()
        .revoke_browser(payload)
        .await
        .map(Json)
        .map_err(auth_error)
}

// ── Mobile Auth & Tunnel ──────────────────────────────────────────────────

use axum::http::header::HeaderName;

async fn handle_auth_tunnel_enable(
    State(state): State<AppState>,
    req: Request,
) -> Result<
    Json<vst_types::rest::mobile_auth::TunnelEnableResult>,
    (StatusCode, Json<serde_json::Value>),
> {
    let is_remote = is_remote_request(&req);
    state
        .mobile_auth_routes
        .enable_tunnel(is_remote)
        .await
        .map(Json)
        .map_err(mobile_auth_err_to_response)
}

async fn handle_auth_tunnel_disable(
    State(state): State<AppState>,
    req: Request,
) -> Result<
    Json<vst_types::rest::mobile_auth::TunnelDisableResult>,
    (StatusCode, Json<serde_json::Value>),
> {
    let is_remote = is_remote_request(&req);
    state
        .mobile_auth_routes
        .disable_tunnel(is_remote)
        .await
        .map(Json)
        .map_err(mobile_auth_err_to_response)
}

/// Query of `GET /api/auth/tunnel/status`: `?binary=1` asks the daemon to
/// locate + probe `cloudflared` (only the Remote Access panel does; the
/// dashboard's 30s poll must not spawn a process).
#[derive(serde::Deserialize)]
struct TunnelStatusQuery {
    binary: Option<String>,
}

async fn handle_auth_tunnel_status(
    State(state): State<AppState>,
    Query(q): Query<TunnelStatusQuery>,
) -> Result<Json<vst_types::rest::mobile_auth::TunnelStatus>, (StatusCode, Json<serde_json::Value>)>
{
    let include_binary = matches!(q.binary.as_deref(), Some("1" | "true"));
    state
        .mobile_auth_routes
        .tunnel_status(include_binary)
        .await
        .map(Json)
        .map_err(mobile_auth_err_to_response)
}

async fn handle_auth_local_qr(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<vst_types::rest::mobile_auth::LocalQrResult>, (StatusCode, Json<serde_json::Value>)>
{
    let is_remote = is_remote_request(&req);
    state
        .mobile_auth_routes
        .local_qr(is_remote)
        .await
        .map(Json)
        .map_err(mobile_auth_err_to_response)
}

async fn handle_auth_mobile_qr(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<vst_types::rest::mobile_auth::MobileQrResult>, (StatusCode, Json<serde_json::Value>)>
{
    let is_remote = is_remote_request(&req);
    state
        .mobile_auth_routes
        .mobile_qr(is_remote)
        .await
        .map(Json)
        .map_err(mobile_auth_err_to_response)
}

#[derive(Deserialize)]
struct NetworkBody {
    enabled: bool,
}

/// `GET /api/auth/network` — report the live network-access flag. Local-only
/// (Decision 3): a phone paired via tunnel/QR must not learn or widen exposure,
/// so a remote caller is refused with the same 403 the tunnel controls use.
async fn handle_auth_network_get(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if is_remote_request(&req) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Forbidden." })),
        ));
    }
    Ok(Json(
        serde_json::json!({ "enabled": state.network.is_enabled() }),
    ))
}

/// `PUT /api/auth/network` — flip network access live. Local-only; refuses a
/// remote caller (a tunnel/QR phone must not widen exposure). In `no_auth`
/// builds the flag is fixed on (Risks #3 — the Docker sandbox port-forward
/// must never be killable), so a toggle is refused with 409. On a bind/persist
/// failure the supervisor rolls the listener back and `NetworkControl::set`
/// leaves the flag unchanged; we report 500 with the message.
async fn handle_auth_network_put(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if is_remote_request(&req) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Forbidden." })),
        ));
    }
    if state.no_auth {
        return Err((
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "Network access is fixed in no-auth mode." })),
        ));
    }
    // Parse the `{ enabled: bool }` body. `Request` (needed for the remote
    // check above) can't share the extractor list with `Json`, so read the
    // body here; a missing/malformed body is a 400.
    let (_, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, 64 * 1024).await {
        Ok(b) => b,
        Err(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "invalid body" })),
            ))
        }
    };
    let body: NetworkBody = match serde_json::from_slice(&bytes) {
        Ok(b) => b,
        Err(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "invalid body" })),
            ))
        }
    };
    state
        .network
        .set(body.enabled)
        .await
        .map(|_| Json(serde_json::json!({ "enabled": state.network.is_enabled() })))
        .map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": msg })),
            )
        })
}

#[derive(Deserialize)]
struct CodeQuery {
    code: Option<String>,
    client: Option<String>,
    #[serde(rename = "clientVersion")]
    client_version: Option<String>,
}

async fn handle_mobile_auth(
    State(state): State<AppState>,
    Query(q): Query<CodeQuery>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    let via_tunnel = headers.contains_key("cf-connecting-ip");
    let connect_info = req.extensions().get::<ConnectInfo<SocketAddr>>().copied();
    let peer_ip = connect_info.map(|ci| ci.0.ip().to_string());
    vst_routes::mobile_auth::log_redeem_request(
        req.method(),
        q.code.as_deref(),
        peer_ip.as_deref(),
        &headers,
    );
    let client_ip = if let Some(cf_ip) = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
    {
        Some(cf_ip)
    } else {
        peer_ip.as_deref()
    };
    let hints = client_hints(&headers, q.client.as_deref(), q.client_version.as_deref());

    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());

    let res = state
        .mobile_auth_routes
        .mobile_auth(q.code, client_ip, host, via_tunnel, hints)
        .await;
    tracing::debug!(
        "[mobile-auth] -> {} set_cookie={}",
        res.status,
        res.set_cookie.is_some()
    );

    let mut response = (
        StatusCode::from_u16(res.status).unwrap_or(StatusCode::OK),
        Html(res.html),
    )
        .into_response();
    if let Some(cookie) = res.set_cookie {
        if let Ok(val) = HeaderValue::from_str(&cookie) {
            response.headers_mut().insert(header::SET_COOKIE, val);
        }
    }
    response
}

/// `POST /api/auth/continue/mint` — CLI-only (never a browser call): mints a
/// one-time code for the browser "continue" flow (CUJ4). Authenticated like
/// any other `/api` route (the CLI always already holds a valid `cliToken`).
///
/// Found in review: this only checked that *some* valid token was present,
/// not that it was actually a CLI token — a Browser- or Mobile-scoped token
/// could mint unlimited `local-cli`-origin codes too. Require `TokenScope::Cli`
/// explicitly, matching the doc comment's stated contract (mirrors the
/// `TokenScope::Tauri` check `tailscale.rs::up` already does for its own
/// desktop-only route). `None` (no-auth mode has no `TokenPayload` attached at
/// all) is allowed through, same as every other scope-gated handler.
async fn handle_auth_continue_mint(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if let Some(payload) = req.extensions().get::<TokenPayload>() {
        if payload.scope != TokenScope::Cli {
            return Err((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({ "error": "cli_token_required" })),
            ));
        }
    }
    let is_remote = is_remote_request(&req);
    state
        .mobile_auth_routes
        .mint_continue_code(is_remote)
        .map(|(code, expires_at)| {
            Json(serde_json::json!({ "code": code, "expiresAt": expires_at }))
        })
        .map_err(mobile_auth_err_to_response)
}

/// `GET /continue?code=` — redeem a continue-flow code (CUJ4). Root-exempt
/// from `auth_middleware` (same reasoning as `/mobile-auth`: the handshake
/// itself can't require the auth it's establishing) — see `auth_middleware`'s
/// explicit exemption list and SPA-catch-all exclusion, both updated for this
/// route. Never reachable over a tunnel: this flow is always same-machine.
async fn handle_continue_redeem(
    State(state): State<AppState>,
    Query(q): Query<CodeQuery>,
    req: Request,
) -> Response {
    if is_remote_request(&req) {
        return (StatusCode::GONE, Html(EXPIRED_HTML_FOR_TUNNEL)).into_response();
    }

    let connect_info = req.extensions().get::<ConnectInfo<SocketAddr>>().copied();
    let peer_ip = connect_info.map(|ci| ci.0.ip().to_string());
    let client_ip = peer_ip.as_deref();
    let hints = client_hints(
        req.headers(),
        q.client.as_deref(),
        q.client_version.as_deref(),
    );

    let res = state
        .mobile_auth_routes
        .continue_redeem(q.code, client_ip, hints)
        .await;

    if let Some(location) = res.redirect_to {
        let mut response =
            (StatusCode::from_u16(res.status).unwrap_or(StatusCode::FOUND)).into_response();
        if let Ok(val) = HeaderValue::from_str(&location) {
            response.headers_mut().insert(header::LOCATION, val);
        }
        if let Some(cookie) = res.set_cookie {
            if let Ok(val) = HeaderValue::from_str(&cookie) {
                response.headers_mut().insert(header::SET_COOKIE, val);
            }
        }
        response
    } else {
        (
            StatusCode::from_u16(res.status).unwrap_or(StatusCode::BAD_REQUEST),
            Html(res.error_html.unwrap_or_default()),
        )
            .into_response()
    }
}

const EXPIRED_HTML_FOR_TUNNEL: &str = "<!DOCTYPE html><html><body>This link is only valid on the machine that opened it.</body></html>";

fn mobile_auth_err_to_response(err: MobileAuthRouteError) -> (StatusCode, Json<serde_json::Value>) {
    match err {
        MobileAuthRouteError::TunnelOnlyBlocked => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "TUNNEL_ONLY_BLOCKED" })),
        ),
        MobileAuthRouteError::NoAuthMode => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "Tunnel unavailable in no-auth mode" })),
        ),
        MobileAuthRouteError::AlreadyEnabled { tunnel_url } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "Tunnel already enabled", "tunnelUrl": tunnel_url })),
        ),
        MobileAuthRouteError::TunnelNotEnabled => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "Tunnel not enabled" })),
        ),
        MobileAuthRouteError::NetworkAccessDisabled => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": "Network access is off. Restart the daemon with VST_ALLOW_NETWORK=1 \
                          (or \"allowNetworkAccess\": true in config.json) to pair over LAN/Tailscale IP."
            })),
        ),
        MobileAuthRouteError::NoNetworkInterface => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": "No network interface found" })),
        ),
        MobileAuthRouteError::CloudflaredNotInstalled => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": "cloudflared not installed — run: vst doctor",
                "code": "cloudflared_not_installed"
            })),
        ),
        MobileAuthRouteError::CloudflaredUnusable { path, error } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": format!("cloudflared at {path} is unusable: {error}"),
                "code": "cloudflared_unusable"
            })),
        ),
        MobileAuthRouteError::RateLimitExceeded => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({ "error": "Rate limit exceeded" })),
        ),
        MobileAuthRouteError::MissingCode => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Missing code parameter" })),
        ),
        MobileAuthRouteError::AuthNotConfigured => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": "Auth not configured" })),
        ),
        MobileAuthRouteError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    }
}

#[cfg(test)]
mod mobile_auth_error_mapping_tests {
    use super::*;

    #[test]
    fn cloudflared_errors_are_409_with_a_machine_readable_code() {
        let (status, Json(body)) =
            mobile_auth_err_to_response(MobileAuthRouteError::CloudflaredNotInstalled);
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["code"], "cloudflared_not_installed");
        assert!(
            body["error"]
                .as_str()
                .is_some_and(|e| e.contains("vst doctor")),
            "the message should point at the install path: {body}"
        );

        let (status, Json(body)) =
            mobile_auth_err_to_response(MobileAuthRouteError::CloudflaredUnusable {
                path: "/opt/homebrew/bin/cloudflared".to_string(),
                error: "Exec format error".to_string(),
            });
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["code"], "cloudflared_unusable");
        let message = body["error"].as_str().unwrap_or_default();
        assert!(
            message.contains("/opt/homebrew/bin/cloudflared"),
            "{message}"
        );
        assert!(message.contains("Exec format error"), "{message}");
    }
}

// ── Tailscale ─────────────────────────────────────────────────────────────

async fn handle_tailscale_status(State(state): State<AppState>) -> Json<TailscaleStatus> {
    Json(state.tailscale_routes.status().await)
}

async fn handle_tailscale_serve_enable(
    State(state): State<AppState>,
) -> Result<Json<TailscaleServeEnableResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .tailscale_routes
        .enable_serve()
        .await
        .map(Json)
        .map_err(tailscale_err_to_response)
}

async fn handle_tailscale_serve_disable(
    State(state): State<AppState>,
) -> Result<Json<TailscaleServeDisableResult>, (StatusCode, Json<serde_json::Value>)> {
    state
        .tailscale_routes
        .disable_serve()
        .await
        .map(Json)
        .map_err(tailscale_err_to_response)
}

async fn handle_tailscale_up(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<TailscaleUpResult>, (StatusCode, Json<serde_json::Value>)> {
    let payload = req.extensions().get::<TokenPayload>();
    state
        .tailscale_routes
        .up(payload)
        .await
        .map(Json)
        .map_err(tailscale_err_to_response)
}

async fn handle_tailscale_qr(
    State(state): State<AppState>,
) -> Result<Json<TailscaleQr>, (StatusCode, Json<serde_json::Value>)> {
    state
        .tailscale_routes
        .qr()
        .await
        .map(Json)
        .map_err(tailscale_err_to_response)
}

fn tailscale_err_to_response(err: TailscaleRouteError) -> (StatusCode, Json<serde_json::Value>) {
    match err {
        TailscaleRouteError::DesktopOnly => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "DESKTOP_ONLY" })),
        ),
        TailscaleRouteError::ServeNotActive => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "TAILSCALE_SERVE_NOT_ACTIVE" })),
        ),
        TailscaleRouteError::CertNeedsEnablement { enable_url } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "CERT_NEEDS_ENABLEMENT", "enableUrl": enable_url })),
        ),
        TailscaleRouteError::RuleNotOurs { actual_port } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "RULE_NOT_OURS", "actualPort": actual_port })),
        ),
        TailscaleRouteError::Internal(m) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        ),
    }
}

// ── Static SPA / dist fallback ────────────────────────────────────────────

#[cfg(feature = "embed-ui")]
#[derive(rust_embed::Embed)]
#[folder = "../../web-ui/dist"]
struct WebUiAssets;

/// Serve `path` (URL-decoded, leading `/` stripped) from the binary's
/// embedded `web-ui/dist` copy, falling back to embedded `index.html` for
/// SPA client-side routes — same shape as the disk-backed branch below, for
/// a curl-only daemon with no `dist_path` on disk at all.
pub const RAW_FILE_CSP: &str =
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
pub const SPA_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; \
img-src 'self' blob: data: https: http:; media-src 'self' blob:; connect-src 'self' ws: wss:; worker-src 'self' blob:; \
object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

pub fn harden_raw_file_response(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(RAW_FILE_CSP),
    );
    resp
}

/// Validate the request's `Host` header and return its host name (without
/// port, lower-cased). Only hosts this daemon expects to be addressed as are
/// accepted; anything else is ignored (stricter CSP rather than header
/// injection through an attacker-controlled `Host`).
fn validated_host_name(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::HOST)?.to_str().ok()?.trim();
    if raw.is_empty() || raw.len() > 255 {
        return None;
    }
    if raw.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(
                c,
                '/' | '@' | '?' | '#' | '\\' | ',' | ';' | '"' | '\'' | '<' | '>'
            )
    }) {
        return None;
    }
    let hostname = if let Some(rest) = raw.strip_prefix('[') {
        let (v6, after) = rest.split_once(']')?;
        if v6.is_empty() {
            return None;
        }
        if !after.is_empty() {
            let port = after.strip_prefix(':')?;
            if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
        }
        format!("[{v6}]")
    } else {
        let (host, port) = match raw.rsplit_once(':') {
            Some((h, p)) if !h.contains(':') => (h, Some(p)),
            Some(_) => return None,
            None => (raw, None),
        };
        if host.is_empty() {
            return None;
        }
        if let Some(p) = port {
            if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
        }
        host.to_ascii_lowercase()
    };
    if !host_name_allowed(&raw.to_ascii_lowercase()) {
        return None;
    }
    if !hostname
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'))
    {
        return None;
    }
    Some(hostname)
}

/// Non-listener schemes a framed page may navigate to: downloads and links the
/// system handles.
const FRAME_SCHEMES: &str = "blob: data: mailto: tel:";

/// Build the SPA CSP. When a validated `Host` is present, `frame-src`
/// permits the listener origins on that host (any port), without `'self'`:
/// the UI never frames itself. Loopback hosts also permit the other loopback
/// listener names, since a CLI-created target is addressed as `127.0.0.1`
/// even when the UI was opened via `localhost` (or `[::1]`).
pub fn spa_csp_for_host(host: Option<&str>) -> String {
    match host.filter(|h| {
        !h.is_empty()
            && h.len() <= 255
            && h.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'))
    }) {
        Some("localhost" | "127.0.0.1") => format!(
            "{SPA_CSP}; frame-src http://127.0.0.1:* https://127.0.0.1:* http://localhost:* https://localhost:* {FRAME_SCHEMES}"
        ),
        Some("[::1]") => format!(
            "{SPA_CSP}; frame-src http://[::1]:* https://[::1]:* http://127.0.0.1:* https://127.0.0.1:* http://localhost:* https://localhost:* {FRAME_SCHEMES}"
        ),
        Some(host) => format!(
            "{SPA_CSP}; frame-src http://{host}:* https://{host}:* {FRAME_SCHEMES}"
        ),
        None => SPA_CSP.to_string(),
    }
}

pub fn with_spa_csp(mut resp: Response, host: Option<&str>) -> Response {
    if let Ok(value) = HeaderValue::from_str(&spa_csp_for_host(host)) {
        resp.headers_mut()
            .insert(header::CONTENT_SECURITY_POLICY, value);
    }
    resp
}

#[cfg(feature = "embed-ui")]
fn serve_embedded_asset(path: &str) -> Response {
    if let Some(file) = WebUiAssets::get(path) {
        let mime = mime_guess::from_path(std::path::Path::new(path))
            .first_or_octet_stream()
            .to_string();
        return spa_cache::file_response(path, mime, file.data.into_owned());
    }
    if spa_cache::is_hashed_asset(path) {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    if let Some(index) = WebUiAssets::get("index.html") {
        return spa_cache::index_response(index.data.into_owned());
    }
    (StatusCode::NOT_FOUND, "Not found").into_response()
}

async fn handle_fallback_inner(State(state): State<AppState>, req: Request) -> Response {
    let Some(ref dist) = state.dist_path else {
        #[cfg(feature = "embed-ui")]
        {
            // Only GET/HEAD ever fall through to the SPA's index.html — a
            // POST/PUT/DELETE to a path with no matching route is a genuine
            // 404, not a client-side route the SPA router will handle. This
            // matters for parity with the disk-backed branch below (used
            // when a real dist_path IS configured, which never exercises
            // this branch) and with the pre-existing behavior every
            // unmatched-route caller (API clients, parity tests) expects.
            if req.method() != Method::GET && req.method() != Method::HEAD {
                return (StatusCode::NOT_FOUND, "Not found").into_response();
            }
            let path = req.uri().path().trim_start_matches('/');
            let Ok(decoded) = percent_decode_str(path).decode_utf8() else {
                return (StatusCode::BAD_REQUEST, "Bad request").into_response();
            };
            return serve_embedded_asset(decoded.as_ref());
        }
        #[cfg(not(feature = "embed-ui"))]
        {
            return (StatusCode::NOT_FOUND, "Not found").into_response();
        }
    };

    let path = req.uri().path().trim_start_matches('/');

    // Path-traversal guard: URL-decode the path, reject any segment equal to
    // `..` (covers both literal and percent-encoded encodings), then
    // canonicalize and require the result to stay under `dist` before serving.
    let Ok(decoded) = percent_decode_str(path).decode_utf8() else {
        return (StatusCode::BAD_REQUEST, "Bad request").into_response();
    };
    if decoded.split('/').any(|seg| seg == "..") {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }

    let target = dist.join(decoded.as_ref());
    if let Ok(canonical) = target.canonicalize() {
        if canonical.starts_with(dist) && canonical.is_file() {
            if let Ok(bytes) = tokio::fs::read(&canonical).await {
                let mime = mime_guess::from_path(&canonical)
                    .first_or_octet_stream()
                    .to_string();
                return spa_cache::file_response(&decoded, mime, bytes);
            }
        }
    }

    if spa_cache::is_hashed_asset(&decoded) {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }

    let index = dist.join("index.html");
    if index.is_file() {
        if let Ok(content) = tokio::fs::read_to_string(&index).await {
            return spa_cache::index_response(content);
        }
    }

    (StatusCode::NOT_FOUND, "Not found").into_response()
}

async fn handle_fallback(State(state): State<AppState>, req: Request) -> Response {
    let host = validated_host_name(req.headers());
    with_spa_csp(
        handle_fallback_inner(State(state), req).await,
        host.as_deref(),
    )
}

mod mime_guess {
    use std::path::Path;

    pub struct MimeGuess(&'static str);

    impl MimeGuess {
        pub fn first_or_octet_stream(&self) -> &'static str {
            self.0
        }
    }

    pub fn from_path(p: &Path) -> MimeGuess {
        let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
        let mime = match ext.to_ascii_lowercase().as_str() {
            "html" => "text/html; charset=utf-8",
            "js" | "mjs" => "application/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "json" => "application/json",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "ico" => "image/x-icon",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            _ => "application/octet-stream",
        };
        MimeGuess(mime)
    }
}
