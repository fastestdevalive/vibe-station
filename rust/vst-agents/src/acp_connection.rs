//! Concrete [`AcpTransport`] implementation — one persistent ACP JSON-RPC
//! connection per session, driven by a background actor task. Ports
//! `daemon/src/services/acp/acpTransport.ts` (its "Decision 1/2/3" invariants).
//!
//! ## Actor pattern (why this shape)
//!
//! `agent_client_protocol`'s `Client.builder()...connect_with(agent, |cx| async
//! move { ... }).await` runs the WHOLE ACP connection as one closure that only
//! returns when the connection closes. The frozen [`AcpTransport`] trait, by
//! contrast, has methods (`initialize`/`new_session`/`send_prompt`/…) called
//! separately at different times on a persistent `&self` handle. These don't
//! fit together directly, so this module:
//!
//! - Spawns ONE background tokio task per [`AcpConnection`] that runs
//!   `connect_with` and, inside its closure, loops over an
//!   `mpsc::UnboundedReceiver<Command>`.
//! - Every trait method sends a [`Command`] and awaits its bundled oneshot
//!   reply. `dispose()` drops/closes the sender, which ends the loop, which
//!   lets the `connect_with` closure return, closing the connection (and, per
//!   `AcpAgent`'s contract, terminating the child process group on Unix).
//!
//! Inbound `session/update` notifications are routed to the CURRENT in-flight
//! prompt's `updates` receiver via a shared `Arc<Mutex<Option<Sender>>>` that
//! `send_prompt` sets and the actor clears.
//!
//! ## Deliberate simplifications vs. the TS class
//! - `AcpAgentConfig` (the spawn transport) has no `cwd` field, so the child
//!   is spawned in the daemon's working directory. `spec.cwd` is still used
//!   for the ACP `fs/*` path scoping. See the report for this known gap.
//! - The `outOfBandSink` (updates outside an active turn) is surfaced via the
//!   inherent `set_out_of_band_sink` method (the frozen trait doesn't expose
//!   it); the session layer attaches it after `session/load` completes.
//! - `steer()`/`supports_steering` are part of the trait (added by the 04c
//!   amendment); the `_session/steering` request is a custom JSON-RPC method,
//!   implemented here via the crate's derive macros (not a built-in schema
//!   type).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use agent_client_protocol::schema::v1::{
    CancelNotification, ClientCapabilities, ContentBlock, CreateTerminalRequest,
    CreateTerminalResponse, CurrentModeUpdate, FileSystemCapabilities, InitializeRequest,
    InitializeResponse, KillTerminalRequest, KillTerminalResponse, LoadSessionRequest,
    NewSessionRequest, PermissionOptionKind, PromptRequest, PromptResponse, ReadTextFileRequest,
    ReadTextFileResponse, ReleaseTerminalRequest, ReleaseTerminalResponse,
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory,
    SessionConfigSelectOptions, SessionId, SessionNotification, SessionUpdate,
    SetSessionConfigOptionRequest, SetSessionConfigOptionResponse,
    TerminalExitStatus as AcpTerminalExitStatus, TerminalOutputRequest, TerminalOutputResponse,
    ToolCallContent, ToolCallStatus, ToolKind, WaitForTerminalExitRequest,
    WaitForTerminalExitResponse, WriteTextFileRequest, WriteTextFileResponse,
};
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::{
    on_receive_notification, on_receive_request, AcpAgent, AcpAgentConfig, Agent, Client,
    ConnectionTo, JsonRpcRequest, JsonRpcResponse, LineDirection, Responder, UntypedMessage,
};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::acp_file_system;
use crate::acp_terminal_manager::{TerminalCreateParams, TerminalExitStatus, TerminalManager};
use crate::acp_transport::{
    AcpTransport, AcpTransportError, InitializeOutcome, LoadSessionOutcome, NewSessionOutcome,
    PromptTurn, PromptTurnOutcome, SteerOutcome,
};
use crate::permissions::{
    decide_auto_answer, BrokerOption, BrokerOptionKind, BrokerOutcome, BrokerRequest, HandleResult,
    PermissionBroker,
};
use crate::plugin::PermissionSwitch;
use crate::plugin::{AcpBackgroundedTerminal, AcpContextProbe, BackgroundedTask, ContextSnapshot};

/// Largest ext-notification `params` (serialized) forwarded to the ext sink.
pub const MAX_EXT_NOTIFICATION_BYTES: usize = 64 * 1024;

/// A vendor extension notification (any method other than `session/update`)
/// for the CURRENT ACP session. The connection is CLI-agnostic: it forwards
/// the raw `{method, params}`; the plugin decides whether it means anything
/// (`AgentPlugin::acp_ext_notification_event`).
#[derive(Clone, Debug, PartialEq)]
pub struct AcpExtNotification {
    pub method: String,
    pub params: serde_json::Value,
}

/// Launch spec for the agent process — a plugin supplies only this (argv/env
/// plus timeouts); everything below is identical for every plugin.
#[derive(Clone)]
pub struct AcpLaunchSpec {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: std::path::PathBuf,
    pub env: std::collections::HashMap<String, String>,
    /// ms to wait for `initialize` to resolve before failing.
    pub initialize_timeout_ms: Option<u64>,
    /// ms of *inactivity* (no `session/update` notification received) before
    /// an in-flight `session/prompt` is rejected. This is an IDLE timeout, not
    /// a cap on total turn duration — each `session/update` notification
    /// resets the clock, so a turn that is actively streaming (tool calls,
    /// thinking chunks, diffs, …) can run indefinitely; only an agent that
    /// goes fully silent for this long is killed. See `do_send_prompt`.
    pub prompt_timeout_ms: Option<u64>,
    /// On close, SIGKILL the agent's descendant tree (incl. `setsid`'d
    /// children the group kill can't reach). Opt-in via
    /// `AgentPlugin::reap_detached_descendants`; off, agent-detached
    /// processes survive dispose.
    pub reap_detached_descendants: bool,
    /// ms of silence tolerated while at least one tool call is OPEN (started
    /// and not yet completed/failed) on the in-flight turn. `None` = unchanged:
    /// the normal `prompt_timeout_ms` idle window applies even with a tool
    /// open. Only agy opts in (its `schedule` tool can legitimately stay open
    /// for hours with no output). Do NOT enable it for claude "for parity":
    /// Claude's adapter has known never-completing / stale `tool_use` calls,
    /// and a larger window would turn those into hour-long hangs. Clamped to
    /// 7 days at use. Measured with `Instant` (monotonic): it pauses across
    /// system sleep, so a sleeping laptop does not burn the budget.
    pub open_tool_idle_timeout_ms: Option<u64>,
}

/// `env` can carry an account's API key, so `Debug` prints only its keys.
impl std::fmt::Debug for AcpLaunchSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut env_keys: Vec<&String> = self.env.keys().collect();
        env_keys.sort();
        f.debug_struct("AcpLaunchSpec")
            .field("command", &self.command)
            .field("args", &self.args)
            .field("cwd", &self.cwd)
            .field("env_keys", &env_keys)
            .finish_non_exhaustive()
    }
}

/// Upper bound for `open_tool_idle_timeout_ms` (avoids `Instant` overflow).
const MAX_OPEN_TOOL_IDLE_TIMEOUT_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// After the idle limit expires we send `session/cancel` and wait up to this
/// long (never longer than the limit itself, so sub-second test limits stay
/// fast) for the prompt response before returning the timeout error. Same
/// value as `acp_run_turn::DEFAULT_STUCK_TURN_CANCEL_GRACE_MS` (45 s): Claude's
/// adapter can take up to 30 s to force a cancel, and the next prompt must not
/// overlap a cancel still in progress.
const IDLE_TIMEOUT_CANCEL_GRACE: Duration =
    Duration::from_millis(crate::acp_run_turn::DEFAULT_STUCK_TURN_CANCEL_GRACE_MS);

/// Track which tool calls are open from a stream of `session/update`s.
/// `ToolCall` opens its id unless it is already Completed/Failed;
/// `ToolCallUpdate` closes on Completed/Failed, (re)opens on
/// Pending/InProgress, and is a no-op when the status is absent or unknown
/// (a content-only update after completion must not re-open the tool).
fn apply_tool_update(set: &mut std::collections::HashSet<String>, update: &SessionUpdate) {
    match update {
        SessionUpdate::ToolCall(tc) => {
            if matches!(
                tc.status,
                ToolCallStatus::Completed | ToolCallStatus::Failed
            ) {
                set.remove(tc.tool_call_id.to_string().as_str());
                return;
            }
            set.insert(tc.tool_call_id.to_string());
        }
        SessionUpdate::ToolCallUpdate(u) => {
            let id = u.tool_call_id.to_string();
            match u.fields.status {
                Some(ToolCallStatus::Completed | ToolCallStatus::Failed) => {
                    set.remove(&id);
                }
                Some(ToolCallStatus::Pending | ToolCallStatus::InProgress) => {
                    set.insert(id);
                }
                _ => {}
            }
        }
        _ => {}
    }
}

const DEFAULT_INITIALIZE_TIMEOUT_MS: u64 = 30_000;
/// Default idle window for `session/prompt` — see the doc comment on
/// `AcpLaunchSpec::prompt_timeout_ms`. 60 minutes of *silence* (not total
/// turn time) is generous for a stalled agent/process — including a single
/// long-running tool call that emits no `session/update` output for a
/// while — while still failing fast on a genuinely hung connection.
const DEFAULT_PROMPT_TIMEOUT_MS: u64 = 60 * 60 * 1000;
/// How often `do_send_prompt` wakes up to check the idle clock while a
/// `session/prompt` request is in flight. Small relative to the timeout so
/// the idle check is timely, but never larger than the timeout itself (tests
/// use sub-second `prompt_timeout_ms` overrides).
const IDLE_POLL_INTERVAL_MS: u64 = 5_000;

/// Custom `_session/steering` request (ACP steering extension) — not a built-in
/// `agent_client_protocol` schema type, so defined here with the crate's derive
/// macros. Mirrors the TS `steer()` payload:
/// `{ sessionId, prompt: blocks, _meta: { steering: { idleBehavior: "promptRequired" } } }`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, JsonRpcRequest)]
#[request(method = "_session/steering", response = SteeringResponse)]
struct SteeringRequest {
    // ACP wire format is camelCase; without this rename the agent receives
    // `session_id`, rejects the request, and steering silently degrades to queueing.
    #[serde(rename = "sessionId")]
    session_id: String,
    prompt: Vec<ContentBlock>,
    #[serde(rename = "_meta")]
    meta: serde_json::Value,
}

/// Response to `_session/steering` — the agent reports an `outcome` string
/// (`"injected"` on success; anything else collapses to `PromptRequired`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, JsonRpcResponse)]
struct SteeringResponse {
    #[serde(default)]
    outcome: Option<String>,
}

/// Observer of agent-initiated `fs/write_text_file` writes; receives the
/// resolved absolute path after the write succeeded.
pub type FsWriteObserver = Arc<dyn Fn(PathBuf) + Send + Sync>;

/// Shared, interior-mutable state accessible from both the handle and the
/// actor task.
struct Shared {
    /// Routes `session/update` notifications to the current in-flight prompt.
    active_update: Mutex<Option<mpsc::UnboundedSender<SessionUpdate>>>,
    /// Routes `session/update` notifications that arrive when NO prompt is in
    /// flight (autonomous/out-of-band work) to the session layer, which
    /// persists + broadcasts them. Cleared on dispose.
    out_of_band: Mutex<Option<mpsc::UnboundedSender<SessionUpdate>>>,
    /// Routes vendor ext notifications for the current session (prompt open or
    /// not) to the session layer. Leaf lock; cleared with `out_of_band`.
    ext_notification: Mutex<Option<mpsc::UnboundedSender<AcpExtNotification>>>,
    /// Told the absolute path after every successful `fs/write_text_file`
    /// (artifact capture's secondary path). Cleared on dispose.
    fs_write_observer: Mutex<Option<FsWriteObserver>>,
    session_id: Mutex<Option<String>>,
    context: Mutex<ContextState>,
    load_session_supported: AtomicBool,
    /// True iff the `initialize` response's `_meta.steering.supported === true`.
    steering_supported: AtomicBool,
    disposed: AtomicBool,
    /// Cancelled once the connection has closed and the agent was killed.
    closed: CancellationToken,
    /// Timestamp of the most recent `session/update` notification (any
    /// session), used by `do_send_prompt` to implement an IDLE timeout rather
    /// than a flat cap on total turn duration. Reset whenever a notification
    /// arrives, regardless of whether a sink is currently attached.
    last_activity: Mutex<Instant>,
    /// Ids of tool calls currently open on the in-flight turn — single source
    /// of truth for both the open-tool idle limit and `run_turn_acp`'s
    /// watchdog. Own mutex, never held across an await; lock order: take it
    /// AFTER `active_update`.
    open_tools: Mutex<std::collections::HashSet<String>>,
    /// Stamped into the agent's environment purely so its root pid can be
    /// located among the daemon's children (see `snapshot_descendants`);
    /// nothing is ever killed by matching it.
    root_tag: String,
    /// `(pid, starttime)` of the agent's descendants, snapshotted at close
    /// while the agent is still alive; killed after `AcpAgent`'s group kill.
    descendants: Mutex<Vec<(u32, u64)>>,
    /// Held for the whole life of a `session/prompt` request. A caller that
    /// abandons a cancelled prompt and immediately sends the next one would
    /// otherwise reach the agent while it is still unwinding the old one, and
    /// opencode rejects that with "Session already has an active ACP prompt".
    prompt_gate: tokio::sync::Mutex<()>,
    /// The connection's host terminals, so a cancel can stop the commands the
    /// turn is waiting on (`do_cancel`). Set when the connection starts and
    /// taken when it ends, so terminals still die with the connection.
    terminals: Mutex<Option<TerminalManager>>,
    /// The plugin's `acp_backgrounded_terminal`, applied to ext notifications.
    backgrounded_terminal: OnceLock<AcpBackgroundedTerminal>,
    /// Per-session permission broker (`None` for sessionless connections like `claude.rs` health probes).
    broker: Option<Arc<PermissionBroker>>,
    /// Last mode id reported by `session/new`, `session/load`, or `current_mode_update`.
    current_mode: Mutex<Option<String>>,
    /// Permission level this connection was most recently set up for.
    applied_permission_level: Mutex<Option<vst_types::PermissionLevel>>,
}

/// Bound on `session/set_config_option` inside the command loop so a hung
/// adapter fails closed in 10 s without blocking `Dispose`.
const SET_CONFIG_OPTION_TIMEOUT: Duration = Duration::from_secs(10);

/// Longest a new prompt waits for a cancelled predecessor to finish unwinding
/// before it is sent anyway (a wedged agent must not block the session).
const PROMPT_GATE_WAIT: Duration = Duration::from_secs(15);

/// Longest [`AcpConnection::dispose_and_wait`] waits for the close.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// Bound on one context-occupancy probe (`AgentPlugin::acp_context_probe`),
/// applied both to the request in the command loop and to the caller's wait.
/// The reading is cosmetic and runs between turns and on the command loop, so
/// a slow or silent agent may hold back the next prompt or a Stop only this long.
const CONTEXT_PROBE_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Default)]
struct ContextState {
    snapshot: Option<(String, ContextSnapshot)>,
    unsupported: bool,
    in_flight: bool,
}

impl Shared {
    fn new(broker: Option<Arc<PermissionBroker>>) -> Self {
        Self {
            active_update: Mutex::new(None),
            out_of_band: Mutex::new(None),
            ext_notification: Mutex::new(None),
            fs_write_observer: Mutex::new(None),
            session_id: Mutex::new(None),
            context: Mutex::new(ContextState::default()),
            load_session_supported: AtomicBool::new(false),
            steering_supported: AtomicBool::new(false),
            disposed: AtomicBool::new(false),
            closed: CancellationToken::new(),
            last_activity: Mutex::new(Instant::now()),
            open_tools: Mutex::new(std::collections::HashSet::new()),
            root_tag: uuid::Uuid::new_v4().to_string(),
            descendants: Mutex::new(Vec::new()),
            prompt_gate: tokio::sync::Mutex::new(()),
            terminals: Mutex::new(None),
            backgrounded_terminal: OnceLock::new(),
            broker,
            current_mode: Mutex::new(None),
            applied_permission_level: Mutex::new(None),
        }
    }
}

/// A command the handle sends to the actor's connection loop.
enum Command {
    Initialize {
        reply: oneshot::Sender<Result<InitializeOutcome, AcpTransportError>>,
    },
    NewSession {
        cwd: std::path::PathBuf,
        meta: Option<serde_json::Value>,
        reply: oneshot::Sender<Result<NewSessionOutcome, AcpTransportError>>,
    },
    LoadSession {
        cwd: std::path::PathBuf,
        prior_session_id: String,
        meta: Option<serde_json::Value>,
        reply: oneshot::Sender<Result<LoadSessionOutcome, AcpTransportError>>,
    },
    SendPrompt {
        session_id: String,
        prompt: Vec<ContentBlock>,
        meta: Option<serde_json::Value>,
        result_tx: oneshot::Sender<Result<PromptTurnOutcome, AcpTransportError>>,
        /// Identifies THIS turn's sink, so the completion handler can tell
        /// whether `active_update` still points at it before clearing —
        /// see the comment at the `SendPrompt` command-loop arm.
        updates_tx: mpsc::UnboundedSender<SessionUpdate>,
    },
    Steer {
        blocks: Vec<ContentBlock>,
        reply: oneshot::Sender<SteerOutcome>,
    },
    SetConfigOption {
        config_id: String,
        value: String,
        reply: oneshot::Sender<Result<(), AcpTransportError>>,
    },
    RefreshContext {
        probe: AcpContextProbe,
        expected_session_id: String,
        reply: oneshot::Sender<()>,
    },
    ExtRequest {
        method: String,
        params: serde_json::Value,
        timeout: Duration,
        reply: oneshot::Sender<Result<serde_json::Value, AcpTransportError>>,
    },
    Cancel,
    Dispose {
        reply: oneshot::Sender<()>,
    },
}

struct Inner {
    cmd_tx: mpsc::UnboundedSender<Command>,
    shared: Arc<Shared>,
    /// `"<command> <args...>"` — captured at construction purely for
    /// diagnostics: when the actor's `connect_with` background transport
    /// future fails before `command_loop` ever runs (e.g. the child process
    /// exits immediately after a bad argv), the `Initialize` command's reply
    /// sender is dropped without ever being answered, so `initialize()`'s
    /// `rx.await` only sees a bare `RecvError` — no access to the real
    /// underlying error. Including the attempted command/args in the
    /// resulting message is the difference between "connection closed
    /// before initialize completed" (which command? spawned how?) and
    /// something a person can actually act on.
    command_desc: String,
}

/// The concrete [`AcpTransport`] — one per session, spawn-on-construction.
#[derive(Clone)]
pub struct AcpConnection(Arc<Inner>);

impl std::fmt::Debug for AcpConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AcpConnection")
            .field("disposed", &self.0.shared.disposed.load(Ordering::Relaxed))
            .field("session_id", &self.0.shared.session_id.lock().unwrap())
            .finish()
    }
}

impl AcpConnection {
    /// Return the last reading for the currently active ACP session.
    pub fn context_snapshot(&self) -> Option<ContextSnapshot> {
        let id = self.0.shared.session_id.lock().unwrap();
        let context = self.0.shared.context.lock().unwrap();
        context
            .snapshot
            .as_ref()
            .and_then(|(sid, snapshot)| (id.as_deref() == Some(sid.as_str())).then_some(*snapshot))
    }

    /// Best-effort bounded read; concurrent requests and unsupported methods are skipped.
    pub async fn refresh_context(&self, probe: AcpContextProbe, expected_session_id: &str) {
        let rx = {
            let shared = &self.0.shared;
            let id = shared.session_id.lock().unwrap();
            if id.as_deref() != Some(expected_session_id) {
                return;
            }
            let mut context = shared.context.lock().unwrap();
            if context.unsupported || context.in_flight {
                return;
            }
            context.in_flight = true;
            let (reply, rx) = oneshot::channel();
            if !self.send(Command::RefreshContext {
                probe,
                expected_session_id: expected_session_id.to_owned(),
                reply,
            }) {
                context.in_flight = false;
                return;
            }
            rx
        };
        let _ = tokio::time::timeout(CONTEXT_PROBE_TIMEOUT, rx).await;
    }

    /// [`AcpTransport::dispose`], then wait for the agent process to be gone:
    /// for side processes whose exit releases something the next one needs.
    pub async fn dispose_and_wait(&self) {
        self.dispose().await;
        // Bounded: a connection stuck closing must not stall the caller.
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, self.0.shared.closed.cancelled()).await;
    }

    /// [`AcpTransport::send_prompt`] with a `_meta` object on the request.
    pub fn send_prompt_with_meta(
        &self,
        session_id: &str,
        prompt: Vec<ContentBlock>,
        meta: Option<serde_json::Value>,
    ) -> PromptTurn {
        let (updates_tx, updates_rx) = mpsc::unbounded_channel::<SessionUpdate>();
        let (result_tx, result_rx) =
            oneshot::channel::<Result<PromptTurnOutcome, AcpTransportError>>();

        if self.0.shared.disposed.load(Ordering::Relaxed) {
            // Reject immediately — never let a dead connection hang a caller.
            let _ = result_tx.send(Err(AcpTransportError::RequestFailed(
                "ACP connection is disposed; cannot send prompt".to_string(),
            )));
            return PromptTurn {
                updates: updates_rx,
                result: result_rx,
            };
        }

        // Route notifications for this turn into `updates_tx`; the actor
        // clears the sink once the request resolves — but only if it's
        // still THIS turn's sink (see the `SendPrompt` command-loop arm).
        *self.0.shared.active_update.lock().unwrap() = Some(updates_tx.clone());

        if !self.send(Command::SendPrompt {
            session_id: session_id.to_string(),
            prompt,
            meta,
            result_tx,
            updates_tx,
        }) {
            let _ = updates_rx;
            let mut guard = self.0.shared.active_update.lock().unwrap();
            let _ = guard.take();
        }

        PromptTurn {
            updates: updates_rx,
            result: result_rx,
        }
    }

    /// Send a request the typed transport has no method for (`session/fork`,
    /// vendor methods) and return its raw result.
    pub async fn ext_request(
        &self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, AcpTransportError> {
        let closed = || AcpTransportError::RequestFailed("connection closed".to_string());
        let (reply, rx) = oneshot::channel();
        if !self.send(Command::ExtRequest {
            method: method.to_string(),
            params,
            timeout,
            reply,
        }) {
            return Err(closed());
        }
        rx.await.map_err(|_| closed())?
    }

    /// Whether `initialize` advertised `loadSession`, i.e. a respawned agent can
    /// resume this session's conversation.
    pub fn supports_load_session(&self) -> bool {
        self.0.shared.load_session_supported.load(Ordering::SeqCst)
    }

    /// Build a connection handle and spawn its background actor. Must be
    /// called from within a tokio runtime (as all tests and the daemon are).
    pub fn new(spec: AcpLaunchSpec, broker: Option<Arc<PermissionBroker>>) -> Self {
        let command_desc = crate::account_env::describe_command(&spec.command, &spec.args);
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<Command>();
        let shared = Arc::new(Shared::new(broker));
        let spec = Arc::new(spec);
        spawn_actor(Arc::clone(&spec), Arc::clone(&shared), cmd_rx);
        Self(Arc::new(Inner {
            cmd_tx,
            shared,
            command_desc,
        }))
    }

    fn send(&self, cmd: Command) -> bool {
        self.0.cmd_tx.send(cmd).is_ok()
    }

    /// Set (or clear) the out-of-band sink — the receiver of `session/update`
    /// notifications that arrive when no prompt is in flight (autonomous /
    /// subagent work). The session layer attaches it AFTER `session/load`
    /// completes, because `session/load` replays the whole history as
    /// `session/update` notifications which must not reach this sink.
    pub fn set_out_of_band_sink(&self, tx: Option<mpsc::UnboundedSender<SessionUpdate>>) {
        *self.0.shared.out_of_band.lock().unwrap() = tx;
    }

    /// Set (or clear) the ext-notification sink — the receiver of vendor
    /// extension notifications (e.g. claude's `_claude/sdkMessage`) for the
    /// current ACP session. Attached after `session/load` like the
    /// out-of-band sink so history replay is never ingested.
    pub fn set_ext_notification_sink(&self, tx: Option<mpsc::UnboundedSender<AcpExtNotification>>) {
        *self.0.shared.ext_notification.lock().unwrap() = tx;
    }

    /// Install the plugin's reader of "this terminal is now in the
    /// background" notifications. Set once, before the first prompt.
    pub fn set_backgrounded_terminal_reader(&self, reader: Option<AcpBackgroundedTerminal>) {
        if let Some(reader) = reader {
            // A second install is ignored: a connection has one plugin.
            let _ = self.0.shared.backgrounded_terminal.set(reader);
        }
    }

    /// Set (or clear) the `fs/write_text_file` observer. Stored in `shared`
    /// (like the out-of-band sink), not in the `Debug`-derived launch spec.
    pub fn set_fs_write_observer(&self, observer: Option<FsWriteObserver>) {
        *self.0.shared.fs_write_observer.lock().unwrap() = observer;
    }
}

impl AcpTransport for AcpConnection {
    async fn initialize(&self) -> Result<InitializeOutcome, AcpTransportError> {
        if self.0.shared.disposed.load(Ordering::Relaxed) {
            return Err(AcpTransportError::RequestFailed(
                "ACP connection is disposed; cannot initialize".to_string(),
            ));
        }
        let (tx, rx) = oneshot::channel();
        if !self.send(Command::Initialize { reply: tx }) {
            return Err(AcpTransportError::SpawnFailed(
                "connection is not running".to_string(),
            ));
        }
        rx.await.map_err(|_| {
            AcpTransportError::SpawnFailed(format!(
                "agent connection closed before initialize completed (command: {})",
                self.0.command_desc
            ))
        })?
    }

    async fn new_session(
        &self,
        cwd: &Path,
        meta: Option<serde_json::Value>,
    ) -> Result<NewSessionOutcome, AcpTransportError> {
        if self.0.shared.disposed.load(Ordering::Relaxed) {
            return Err(AcpTransportError::RequestFailed(
                "ACP connection is disposed; cannot create session".to_string(),
            ));
        }
        let (tx, rx) = oneshot::channel();
        if !self.send(Command::NewSession {
            cwd: cwd.to_path_buf(),
            meta,
            reply: tx,
        }) {
            return Err(AcpTransportError::RequestFailed(
                "connection is not running".to_string(),
            ));
        }
        rx.await
            .map_err(|_| AcpTransportError::RequestFailed("connection closed".to_string()))?
    }

    async fn load_session(
        &self,
        cwd: &Path,
        prior_session_id: &str,
        meta: Option<serde_json::Value>,
    ) -> Result<LoadSessionOutcome, AcpTransportError> {
        if self.0.shared.disposed.load(Ordering::Relaxed) {
            return Err(AcpTransportError::SessionLoadFailed(
                "ACP connection is disposed; cannot load session".to_string(),
            ));
        }
        let (tx, rx) = oneshot::channel();
        if !self.send(Command::LoadSession {
            cwd: cwd.to_path_buf(),
            prior_session_id: prior_session_id.to_string(),
            meta,
            reply: tx,
        }) {
            return Err(AcpTransportError::SessionLoadFailed(
                "connection is not running".to_string(),
            ));
        }
        rx.await
            .map_err(|_| AcpTransportError::SessionLoadFailed("connection closed".to_string()))?
    }

    fn current_session_id(&self) -> Option<String> {
        self.0.shared.session_id.lock().unwrap().clone()
    }

    fn send_prompt(&self, session_id: &str, prompt: Vec<ContentBlock>) -> PromptTurn {
        self.send_prompt_with_meta(session_id, prompt, None)
    }

    fn cancel_active_prompt(&self) {
        let _ = self.send(Command::Cancel);
    }

    fn supports_steering(&self) -> bool {
        self.0.shared.steering_supported.load(Ordering::SeqCst)
    }

    async fn steer(&self, blocks: Vec<ContentBlock>) -> SteerOutcome {
        if self.0.shared.disposed.load(Ordering::Relaxed) {
            // Disposed connection collapses to Unsupported (TS catch).
            return SteerOutcome::Unsupported;
        }
        let (tx, rx) = oneshot::channel();
        if !self.send(Command::Steer { blocks, reply: tx }) {
            return SteerOutcome::Unsupported;
        }
        rx.await.unwrap_or(SteerOutcome::Unsupported)
    }

    async fn set_config_option(
        &self,
        config_id: &str,
        value: &str,
    ) -> Result<(), AcpTransportError> {
        if self.0.shared.disposed.load(Ordering::Relaxed) {
            return Err(AcpTransportError::RequestFailed(
                "ACP connection is disposed; cannot set config option".to_string(),
            ));
        }
        let (tx, rx) = oneshot::channel();
        if !self.send(Command::SetConfigOption {
            config_id: config_id.to_string(),
            value: value.to_string(),
            reply: tx,
        }) {
            return Err(AcpTransportError::RequestFailed(
                "connection is not running".to_string(),
            ));
        }
        rx.await
            .map_err(|_| AcpTransportError::RequestFailed("connection closed".to_string()))?
    }

    fn is_alive(&self) -> bool {
        !self.0.shared.disposed.load(Ordering::Relaxed)
    }

    fn has_open_tools(&self) -> bool {
        !self.0.shared.open_tools.lock().unwrap().is_empty()
    }

    fn current_mode(&self) -> Option<String> {
        self.0.shared.current_mode.lock().unwrap().clone()
    }

    fn applied_permission_level(&self) -> Option<vst_types::PermissionLevel> {
        *self.0.shared.applied_permission_level.lock().unwrap()
    }

    fn set_applied_permission_level(&self, level: vst_types::PermissionLevel) {
        *self.0.shared.applied_permission_level.lock().unwrap() = Some(level);
    }

    fn has_pending_permission(&self) -> bool {
        self.0
            .shared
            .broker
            .as_ref()
            .is_some_and(|b| b.has_pending())
    }

    fn permission_activity_rx(&self) -> Option<watch::Receiver<u64>> {
        self.0
            .shared
            .broker
            .as_ref()
            .map(|b| b.subscribe_activity())
    }

    async fn dispose(&self) {
        if self.0.shared.disposed.swap(true, Ordering::SeqCst) {
            return; // idempotent
        }
        if let Some(broker) = &self.0.shared.broker {
            broker.cancel_all();
        }
        // Clear any active sink so late notifications are dropped.
        self.0.shared.active_update.lock().unwrap().take();
        self.0.shared.open_tools.lock().unwrap().clear();
        self.0.shared.out_of_band.lock().unwrap().take();
        self.0.shared.ext_notification.lock().unwrap().take();
        self.0.shared.fs_write_observer.lock().unwrap().take();
        // Ask the actor to stop its loop, which lets the `connect_with` closure
        // return, closing the connection and terminating the child process.
        let (tx, _rx) = oneshot::channel::<()>();
        let _ = self.send(Command::Dispose { reply: tx });
    }
}

fn acp_exit_status(status: TerminalExitStatus) -> AcpTerminalExitStatus {
    AcpTerminalExitStatus::new().exit_code(status.code)
}

/// Marks the connection dead when dropped, so `is_alive()` reports false, late
/// commands fail fast and the turn's update sinks close. A drop guard because a
/// panic in the actor task must not leave the connection looking alive.
struct ConnectionDeathGuard(Arc<Shared>);

impl Drop for ConnectionDeathGuard {
    fn drop(&mut self) {
        // Poisoned locks are recovered: this may run during an unwind, where a
        // second panic would abort the daemon.
        fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
            m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
        }
        let shared = &self.0;
        shared.disposed.store(true, Ordering::SeqCst);
        if let Some(broker) = &shared.broker {
            broker.cancel_all();
        }
        lock(&shared.active_update).take();
        lock(&shared.open_tools).clear();
        lock(&shared.out_of_band).take();
        lock(&shared.ext_notification).take();
        lock(&shared.fs_write_observer).take();
        shared.closed.cancel();
    }
}

/// Spawn the actor task that owns the `connect_with` connection.
fn spawn_actor(
    spec: Arc<AcpLaunchSpec>,
    shared: Arc<Shared>,
    cmd_rx: mpsc::UnboundedReceiver<Command>,
) {
    tokio::spawn(async move {
        // First, so it also runs when anything below panics.
        let death_guard = ConnectionDeathGuard(Arc::clone(&shared));

        // Surface the child's stderr to the daemon's own logs. Without this,
        // a failure the adapter only reports on stderr (e.g. agy's
        // "jetski: no output produced — a tool required the ... permission
        // that headless mode cannot prompt for, so it was auto-denied")
        // vanishes entirely — nothing in `docker logs`/journal ever mentions
        // it, and the turn just silently ends with zero updates. See
        // .vibekit/reports/2026-09-22-agy-toggle-no-reply.md (B2/A3). This is
        // plugin-agnostic (every ACP-driven CLI benefits), so it lives here
        // rather than in any one plugin.
        let debug_command = spec.command.clone();
        // Tag the agent so its pid can be found for the descendant snapshot
        // taken at close (see `snapshot_descendants`).
        let mut agent_env = spec.env.clone();
        agent_env.insert(ROOT_TAG_ENV.to_string(), shared.root_tag.clone());
        // `spec.env` already carries the session's ACCOUNT env: the session layer
        // merges it last (`json_agent_session::connection`), so nothing
        // account-related is resolved here (Decision 3).
        let agent = AcpAgent::new(
            AcpAgentConfig::new(spec.command.clone())
                .args(spec.args.clone())
                .envs(agent_env),
        )
        .with_debug(move |line, direction| {
            if direction == LineDirection::Stderr {
                tracing::warn!(command = %debug_command, "acp agent stderr: {line}");
            }
        });

        let terminals = TerminalManager::with_base_env(spec.env.clone());
        *shared.terminals.lock().unwrap() = Some(terminals.clone());
        let cwd = spec.cwd.clone();

        // Notification handler: route session/update to the active prompt sink.
        let notif_shared = Arc::clone(&shared);
        let notif_handler = async move |notification: SessionNotification,
                                        cx: ConnectionTo<Agent>| {
            let current = notif_shared.session_id.lock().unwrap().clone();
            let for_current = current
                .as_deref()
                .map_or(true, |c| c == notification.session_id.to_string());
            if for_current {
                permissions::record_update_for_permissions(
                    &notif_shared,
                    &notification.update,
                    &cx,
                );
            }
            // Only count this as activity for `do_send_prompt`'s idle-timeout
            // clock while a prompt sink is actually attached. A sink is
            // attached only while a turn is in flight, so a stray/late
            // notification arriving after a turn already ended (or before one
            // starts) must not keep resetting the clock for a turn that isn't
            // even running.
            let guard = notif_shared.active_update.lock().unwrap();
            if let Some(tx) = guard.as_ref() {
                *notif_shared.last_activity.lock().unwrap() = Instant::now();
                // Track open tool calls for this turn's session (lock order:
                // `open_tools` after `active_update`; `session_id` is a leaf).
                let current = notif_shared.session_id.lock().unwrap().clone();
                if current
                    .as_deref()
                    .map_or(true, |c| c == notification.session_id.to_string())
                {
                    apply_tool_update(
                        &mut notif_shared.open_tools.lock().unwrap(),
                        &notification.update,
                    );
                }
                let _ = tx.send(notification.update);
                return Ok(());
            }
            // No prompt in flight. If an out-of-band sink is set and the
            // notification names the CURRENT ACP session, forward the update so
            // the session layer can persist + broadcast autonomous work. Release
            // the `active_update` guard before touching `out_of_band` (lock order).
            drop(guard);
            if let Some(tx) = notif_shared.out_of_band.lock().unwrap().as_ref() {
                let current = notif_shared.session_id.lock().unwrap().clone();
                let nid = notification.session_id.to_string();
                if current.as_deref() == Some(nid.as_str()) {
                    let _ = tx.send(notification.update);
                }
            }
            Ok(())
        };

        // Vendor ext notifications. Registered AFTER `notif_handler` so
        // `session/update` keeps its typed path; this one only sees methods
        // the typed handler declined. Always `Ok(())` — a bad ext frame must
        // never tear the connection down.
        let ext_shared = Arc::clone(&shared);
        let ext_terminals = terminals.clone();
        let ext_handler = async move |msg: UntypedMessage, _cx| {
            if msg.method() == "session/update" {
                return Ok(());
            }
            // Before the session filter: a terminal id is unique to this
            // connection, whichever (sub)session the notification names. In the
            // dispatch loop, so it is in place before a later Stop.
            if let Some(reader) = ext_shared.backgrounded_terminal.get() {
                if let Some(task) = (reader.read)(msg.method(), msg.params()) {
                    mark_backgrounded(&ext_terminals, reader, &task);
                }
            }
            let current = ext_shared.session_id.lock().unwrap().clone();
            let for_current = current.is_some()
                && msg.params().get("sessionId").and_then(|v| v.as_str()) == current.as_deref();
            if !for_current {
                tracing::debug!(
                    method = msg.method(),
                    "ext notification not for the current session; dropped"
                );
                return Ok(());
            }
            let oversized = serde_json::to_vec(msg.params())
                .map_or(true, |b| b.len() > MAX_EXT_NOTIFICATION_BYTES);
            if oversized {
                tracing::debug!(method = msg.method(), "oversized ext notification dropped");
                return Ok(());
            }
            if let Some(tx) = ext_shared.ext_notification.lock().unwrap().as_ref() {
                let (method, params) = msg.into_parts();
                let _ = tx.send(AcpExtNotification { method, params });
            }
            Ok(())
        };

        // --- agent -> client request handlers ---
        let perm_shared = Arc::clone(&shared);
        let perm_handler = async move |request: RequestPermissionRequest,
                                       responder: Responder<RequestPermissionResponse>,
                                       cx: ConnectionTo<Agent>| {
            permissions::handle_permission_request(&perm_shared, request, responder, cx)
        };

        let fs_cwd = cwd.clone();
        let fs_read_handler = async move |request: ReadTextFileRequest,
                                          responder: Responder<ReadTextFileResponse>,
                                          _cx| {
            let result = acp_file_system::read_text_file(
                &fs_cwd,
                &request.path.to_string_lossy(),
                request.line.map(|l| l as usize),
                request.limit.map(|l| l as usize),
            )
            .await;
            match result {
                Ok(content) => {
                    let _ = responder.respond(ReadTextFileResponse::new(content));
                }
                Err(e) => {
                    let _ = responder.respond_with_internal_error(e.to_string());
                }
            }
            Ok(())
        };

        let fs_cwd = cwd.clone();
        let fs_shared = Arc::clone(&shared);
        let fs_write_handler = async move |request: WriteTextFileRequest,
                                           responder: Responder<WriteTextFileResponse>,
                                           _cx| {
            let result = acp_file_system::write_text_file(
                &fs_cwd,
                &request.path.to_string_lossy(),
                &request.content,
            )
            .await;
            match result {
                Ok(()) => {
                    // Clone out of the lock: the observer must never run under it.
                    let observer = fs_shared.fs_write_observer.lock().unwrap().clone();
                    if let Some(observe) = observer {
                        observe(acp_file_system::resolve_scoped(
                            &fs_cwd,
                            &request.path.to_string_lossy(),
                        ));
                    }
                    let _ = responder.respond(WriteTextFileResponse::new());
                }
                Err(e) => {
                    let _ = responder.respond_with_internal_error(e.to_string());
                }
            }
            Ok(())
        };

        let mgr = terminals.clone();
        let term_create_handler = async move |request: CreateTerminalRequest,
                                              responder: Responder<CreateTerminalResponse>,
                                              _cx| {
            let params = TerminalCreateParams {
                command: request.command.clone(),
                args: request.args.clone(),
                cwd: request.cwd.clone(),
                env: request
                    .env
                    .iter()
                    .map(|v| (v.name.clone(), v.value.clone()))
                    .collect(),
                output_byte_limit: request.output_byte_limit.map(|l| l as usize),
            };
            match mgr.create(
                params,
                &request.session_id.to_string(),
                &vst_types::HomeId::Project(request.session_id.to_string()),
                None,
            ) {
                Ok(terminal_id) => {
                    let _ = responder.respond(CreateTerminalResponse::new(terminal_id));
                }
                Err(e) => {
                    let _ = responder.respond_with_internal_error(e.to_string());
                }
            }
            Ok(())
        };

        let mgr = terminals.clone();
        let term_output_handler = async move |request: TerminalOutputRequest,
                                              responder: Responder<TerminalOutputResponse>,
                                              _cx| {
            match mgr.output(&request.terminal_id.to_string()) {
                Ok(out) => {
                    let response = TerminalOutputResponse::new(out.output, out.truncated)
                        .exit_status(out.exit_status.map(acp_exit_status));
                    let _ = responder.respond(response);
                }
                Err(e) => {
                    let _ = responder.respond_with_internal_error(e.to_string());
                }
            }
            Ok(())
        };

        let mgr = terminals.clone();
        // Callbacks run in the dispatch loop, so the wait is spawned: awaiting
        // it here would hold back every other message until the command exits.
        let term_wait_handler =
            async move |request: WaitForTerminalExitRequest,
                        responder: Responder<WaitForTerminalExitResponse>,
                        cx: ConnectionTo<Agent>| {
                let mgr = mgr.clone();
                cx.spawn(async move {
                    match mgr.wait_for_exit(&request.terminal_id.to_string()).await {
                        Ok(status) => {
                            let _ = responder
                                .respond(WaitForTerminalExitResponse::new(acp_exit_status(status)));
                        }
                        Err(e) => {
                            let _ = responder.respond_with_internal_error(e.to_string());
                        }
                    }
                    Ok(())
                })
            };

        let mgr = terminals.clone();
        let term_kill_handler = async move |request: KillTerminalRequest,
                                            responder: Responder<KillTerminalResponse>,
                                            _cx| {
            mgr.kill(&request.terminal_id.to_string());
            let _ = responder.respond(KillTerminalResponse::new());
            Ok(())
        };

        let mgr = terminals.clone();
        let term_release_handler = async move |request: ReleaseTerminalRequest,
                                               responder: Responder<ReleaseTerminalResponse>,
                                               _cx| {
            mgr.release(&request.terminal_id.to_string());
            let _ = responder.respond(ReleaseTerminalResponse::new());
            Ok(())
        };

        let shared_after = Arc::clone(&shared);
        let _ = Client
            .builder()
            .name("vst-acp")
            .on_receive_notification(notif_handler, on_receive_notification!())
            .on_receive_notification(ext_handler, on_receive_notification!())
            .on_receive_request(perm_handler, on_receive_request!())
            .on_receive_request(fs_read_handler, on_receive_request!())
            .on_receive_request(fs_write_handler, on_receive_request!())
            .on_receive_request(term_create_handler, on_receive_request!())
            .on_receive_request(term_output_handler, on_receive_request!())
            .on_receive_request(term_wait_handler, on_receive_request!())
            .on_receive_request(term_kill_handler, on_receive_request!())
            .on_receive_request(term_release_handler, on_receive_request!())
            .connect_with(agent, move |cx: ConnectionTo<Agent>| {
                let shared = Arc::clone(&shared);
                let spec = Arc::clone(&spec);
                async move { command_loop(cx, cmd_rx, shared, spec).await }
            })
            .await;

        // The connection has closed for any reason (crash, our dispose, or the
        // command loop ending).
        drop(death_guard);
        // The last manager handle: dropping it stops the terminals left.
        drop(shared_after.terminals.lock().unwrap().take());

        // `AcpAgent` has already SIGKILLed the child's process group. Finish
        // the job for descendants that left it (snapshotted at close).
        let victims = std::mem::take(&mut *shared_after.descendants.lock().unwrap());
        let _ = tokio::task::spawn_blocking(move || kill_descendants(&victims)).await;
    });
}

/// Env var stamped on the agent process so its pid can be located; see
/// [`Shared::root_tag`]. Never used to select processes to kill.
const ROOT_TAG_ENV: &str = "VST_ACP_ROOT_TAG";

/// `(ppid, starttime)` from `/proc/<pid>/stat`. Parsed after the last `)`
/// because the comm field may itself contain spaces and parens.
#[cfg(target_os = "linux")]
fn proc_stat(pid: u32) -> Option<(u32, u64)> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = stat.rsplit_once(')')?.1;
    let mut f = rest.split_whitespace();
    // fields after comm: state(3) ppid(4) ... starttime(22)
    let ppid = f.nth(1)?.parse().ok()?;
    let start = f.nth(17)?.parse().ok()?;
    Some((ppid, start))
}

/// Snapshot the agent's descendants by walking `ppid` links from the agent
/// process (the direct child of the daemon carrying `root_tag`).
///
/// `AcpAgent` makes the agent a process-group leader and `killpg`s that group
/// on teardown, which covers wrapper launchers (`npx → node`). It does NOT
/// reach a descendant that `setsid()`s into its own session/group: opencode
/// acp spawns `opencode serve --stdio` that way, so each disposed opencode
/// connection orphaned a live server. `setsid` does not change the parent
/// link, so the ppid tree still reaches it while the agent is alive. Processes
/// the agent deliberately detached (double-fork/daemonize → reparented to
/// init) are not in the tree and so are left running, as before.
///
/// Must run BEFORE the agent is killed: afterwards its children reparent and
/// the tree is unrecoverable. Linux-only (`/proc`); empty elsewhere. The
/// daemon's own pid is never included.
fn snapshot_descendants(root_tag: &str) -> Vec<(u32, u64)> {
    #[cfg(target_os = "linux")]
    {
        use std::collections::HashMap;
        let me = std::process::id();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        let mut children: HashMap<u32, Vec<(u32, u64)>> = HashMap::new();
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            if let Some((ppid, start)) = proc_stat(pid) {
                children.entry(ppid).or_default().push((pid, start));
            }
        }
        let needle = format!("{ROOT_TAG_ENV}={root_tag}");
        let root = children.get(&me).and_then(|kids| {
            kids.iter().find(|(pid, _)| {
                std::fs::read(format!("/proc/{pid}/environ"))
                    .map(|e| e.split(|b| *b == 0).any(|kv| kv == needle.as_bytes()))
                    .unwrap_or(false)
            })
        });
        let Some(&(root_pid, _)) = root else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let mut stack = vec![root_pid];
        while let Some(p) = stack.pop() {
            for &(pid, start) in children.get(&p).into_iter().flatten() {
                if pid != me {
                    out.push((pid, start));
                    stack.push(pid);
                }
            }
        }
        out
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = root_tag;
        Vec::new()
    }
}

/// SIGKILL snapshotted descendants that are still the same process (pid +
/// start time, guarding against pid reuse).
fn kill_descendants(victims: &[(u32, u64)]) {
    #[cfg(target_os = "linux")]
    {
        let pids: Vec<String> = victims
            .iter()
            .filter(|(pid, start)| proc_stat(*pid).is_some_and(|(_, s)| s == *start))
            .map(|(pid, _)| pid.to_string())
            .collect();
        if !pids.is_empty() {
            // `kill(1)` rather than libc: this crate forbids `unsafe`.
            let _ = std::process::Command::new("kill")
                .arg("-KILL")
                .args(&pids)
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = victims;
}

/// The actor's command loop — runs inside the `connect_with` closure.
async fn command_loop(
    cx: ConnectionTo<Agent>,
    mut rx: mpsc::UnboundedReceiver<Command>,
    shared: Arc<Shared>,
    spec: Arc<AcpLaunchSpec>,
) -> Result<(), agent_client_protocol::Error> {
    while let Some(cmd) = rx.recv().await {
        match cmd {
            Command::Initialize { reply } => {
                let result = do_initialize(&cx, &shared, spec.initialize_timeout_ms).await;
                let _ = reply.send(result);
            }
            Command::NewSession { cwd, meta, reply } => {
                // Spawned (like `SendPrompt`) so the loop stays free to
                // process `Dispose` while `session/new` is in flight; a hung
                // adapter must not pin the child process past `dispose()`.
                let cx2 = cx.clone();
                let shared2 = Arc::clone(&shared);
                let _ = cx.spawn(async move {
                    let result = do_new_session(&cx2, &shared2, &cwd, meta).await;
                    let _ = reply.send(result);
                    Ok(())
                });
            }
            Command::LoadSession {
                cwd,
                prior_session_id,
                meta,
                reply,
            } => {
                let result = do_load_session(&cx, &shared, &cwd, &prior_session_id, meta).await;
                let _ = reply.send(result);
            }
            Command::SendPrompt {
                session_id,
                prompt,
                meta,
                result_tx,
                updates_tx,
            } => {
                // Spawn the prompt request so the loop stays free to process
                // `session/cancel` and `dispose` while the turn is in flight
                // (the single loop must not block on `block_task` or it can
                // never answer the Cancel command, deadlocking the turn).
                let timeout_ms = spec.prompt_timeout_ms;
                let open_tool_timeout_ms = spec.open_tool_idle_timeout_ms;
                let cx2 = cx.clone();
                let shared2 = Arc::clone(&shared);
                let updates_tx2 = updates_tx.clone();
                let spawned = cx.spawn(async move {
                    // Wait (bounded) for any prior prompt to fully finish —
                    // see `Shared::prompt_gate`. FIFO, so turns stay ordered.
                    let _gate = tokio::time::timeout(PROMPT_GATE_WAIT, shared2.prompt_gate.lock())
                        .await
                        .ok();
                    let result = do_send_prompt(
                        &cx2,
                        &shared2,
                        &session_id,
                        prompt,
                        meta,
                        timeout_ms,
                        open_tool_timeout_ms,
                    )
                    .await;
                    // The turn is over — stop routing notifications to its
                    // sink, but ONLY if `active_update` still points at THIS
                    // turn's sink. A caller (e.g. `run_turn_acp`'s stuck-turn
                    // watchdog) may give up on this prompt's `result` early
                    // and start a NEW turn while this one is still
                    // completing in the background; if the next turn has
                    // already installed its own sink, clearing here would
                    // wipe it out from under the new turn and silently drop
                    // its streamed updates.
                    release_turn_sink(&shared2, &updates_tx2);
                    let _ = result_tx.send(result);
                    Ok(())
                });
                if spawned.is_err() {
                    // Connection is dead; clear the sink (the result channel is
                    // dropped, surfacing as a closed-receiver error to the caller).
                    release_turn_sink(&shared, &updates_tx);
                }
            }
            Command::RefreshContext {
                probe,
                expected_session_id,
                reply,
            } => {
                if reply.is_closed()
                    || shared.session_id.lock().unwrap().as_deref()
                        != Some(expected_session_id.as_str())
                {
                    shared.context.lock().unwrap().in_flight = false;
                    continue;
                }
                let request = UntypedMessage::new(
                    probe.method,
                    serde_json::json!({"sessionId": expected_session_id}),
                );
                let result = match request {
                    Ok(request) => tokio::time::timeout(
                        CONTEXT_PROBE_TIMEOUT,
                        cx.send_request(request).block_task(),
                    )
                    .await
                    .ok(),
                    Err(_) => None,
                };
                let id = shared.session_id.lock().unwrap();
                let mut context = shared.context.lock().unwrap();
                if id.as_deref() == Some(expected_session_id.as_str()) {
                    match result {
                        Some(Ok(value)) => {
                            if let Some(snapshot) = (probe.parse)(&value) {
                                context.snapshot = Some((expected_session_id, snapshot));
                            }
                        }
                        Some(Err(error))
                            if error.code == agent_client_protocol::ErrorCode::MethodNotFound =>
                        {
                            context.unsupported = true
                        }
                        _ => {}
                    }
                }
                context.in_flight = false;
                let _ = reply.send(());
            }
            Command::ExtRequest {
                method,
                params,
                timeout,
                reply,
            } => {
                // Spawned (like `SetConfigOption`) so `Dispose` never waits.
                let cx2 = cx.clone();
                let spawned = cx.spawn(async move {
                    let result = do_ext_request(&cx2, &method, params, timeout).await;
                    let _ = reply.send(result);
                    Ok(())
                });
                if spawned.is_err() {
                    // Connection is dead; dropping `reply` surfaces the error.
                }
            }
            Command::Cancel => {
                do_cancel(&cx, &shared);
            }
            Command::Steer { blocks, reply } => {
                let outcome = do_steer(&cx, &shared, blocks).await;
                let _ = reply.send(outcome);
            }
            Command::SetConfigOption {
                config_id,
                value,
                reply,
            } => {
                // Spawn with a 10 s bound so a hung adapter fails closed
                // without blocking `Dispose`.
                let cx2 = cx.clone();
                let shared2 = Arc::clone(&shared);
                let spawned = cx.spawn(async move {
                    let result = match tokio::time::timeout(
                        SET_CONFIG_OPTION_TIMEOUT,
                        do_set_config_option(&cx2, &shared2, &config_id, &value),
                    )
                    .await
                    {
                        Ok(res) => res,
                        Err(_) => Err(AcpTransportError::RequestFailed(format!(
                            "set_config_option({config_id}) timed out after {}s",
                            SET_CONFIG_OPTION_TIMEOUT.as_secs()
                        ))),
                    };
                    if result.is_ok() {
                        let matches_perm_id = shared2.broker.as_ref().is_some_and(|b| {
                            matches!(
                                b.permission_switch(),
                                PermissionSwitch::ConfigOption { id, .. } if id == config_id
                            )
                        });
                        if matches_perm_id {
                            *shared2.current_mode.lock().unwrap() = Some(value);
                        }
                    }
                    let _ = reply.send(result);
                    Ok(())
                });
                if spawned.is_err() {
                    // Connection is dead; dropping `reply` surfaces the error.
                }
            }
            Command::Dispose { reply } => {
                shared.disposed.store(true, Ordering::SeqCst);
                shared.active_update.lock().unwrap().take();
                shared.open_tools.lock().unwrap().clear();
                let _ = reply.send(());
                break;
            }
        }
    }
    // Agent is still alive here; `connect_with` returning is what kills it.
    // Only reached on a clean command-loop exit (dispose/handle drop). An
    // agent that crashes on its own has already had its children reparented,
    // so there is no tree left to recover. The /proc scan + environ reads are
    // blocking I/O, hence `spawn_blocking` rather than running on the actor.
    if spec.reap_detached_descendants {
        let tag = shared.root_tag.clone();
        if let Ok(v) = tokio::task::spawn_blocking(move || snapshot_descendants(&tag)).await {
            *shared.descendants.lock().unwrap() = v;
        }
    }
    Ok(())
}

fn meta_map(meta: Option<serde_json::Value>) -> Option<serde_json::Map<String, serde_json::Value>> {
    meta.and_then(|v| v.as_object().cloned())
}

async fn do_initialize(
    cx: &ConnectionTo<Agent>,
    shared: &Arc<Shared>,
    timeout_ms: Option<u64>,
) -> Result<InitializeOutcome, AcpTransportError> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_INITIALIZE_TIMEOUT_MS));
    let future = cx
        .send_request(
            // Parity with the TS daemon: advertise the fs + terminal client
            // handlers wired below. Without this the agent is told we support
            // none of them and the handlers are never called.
            //
            // Deliberately NO `_meta.jetbrains.air` (any AIR capability): the
            // vendored claude adapter (0.98.0) treats a client that declares one
            // as an "AIR client" (`isAirClient`) and rewrites EVERY tool-call
            // update we normalize (rawInput withheld, `_meta` de-duplicated,
            // different terminal/exit_code semantics); `backgroundSubagents`
            // would end turns while subagents run (breaks `TurnSettled`) and
            // `nativeSubagentSessions` hides subagents behind child session ids
            // this connection drops. Background-task state instead comes from
            // raw SDK messages the plugin opts into via `acp_meta`
            // (`emitRawSDKMessages`) and that arrive here as ext notifications
            // (`ext_handler` -> `set_ext_notification_sink`). Pinned by the
            // client-capabilities test in `tests/acp_transport.rs`.
            InitializeRequest::new(ProtocolVersion::V1).client_capabilities(
                ClientCapabilities::new()
                    .fs(FileSystemCapabilities::new()
                        .read_text_file(true)
                        .write_text_file(true))
                    .terminal(true),
            ),
        )
        .block_task();
    let response: Result<InitializeResponse, _> = match tokio::time::timeout(timeout, future).await
    {
        Ok(r) => r,
        Err(_) => {
            return Err(AcpTransportError::InitializeFailed(format!(
                "initialize timed out after {}ms",
                timeout.as_millis()
            )));
        }
    };
    let response = response.map_err(|e| {
        if e.to_string().contains("spawn") || e.to_string().contains("process") {
            AcpTransportError::SpawnFailed(e.to_string())
        } else {
            AcpTransportError::InitializeFailed(e.to_string())
        }
    })?;
    shared
        .load_session_supported
        .store(response.agent_capabilities.load_session, Ordering::SeqCst);
    // Capture `_meta.steering.supported` for `supports_steering` — mirrors the
    // TS `this._initMeta.steering?.supported === true`.
    let steering_supported = response
        .meta
        .as_ref()
        .and_then(|meta| meta.get("steering"))
        .and_then(|steering| steering.get("supported"))
        .and_then(|supported| supported.as_bool())
        .unwrap_or(false);
    shared
        .steering_supported
        .store(steering_supported, Ordering::SeqCst);
    Ok(InitializeOutcome {
        load_session_supported: response.agent_capabilities.load_session,
    })
}

async fn do_new_session(
    cx: &ConnectionTo<Agent>,
    shared: &Arc<Shared>,
    cwd: &Path,
    meta: Option<serde_json::Value>,
) -> Result<NewSessionOutcome, AcpTransportError> {
    let req = NewSessionRequest::new(cwd.to_path_buf()).meta(meta_map(meta));
    let response = cx
        .send_request(req)
        .block_task()
        .await
        .map_err(|e| AcpTransportError::RequestFailed(e.to_string()))?;
    let session_id = response.session_id.to_string();
    *shared.session_id.lock().unwrap() = Some(session_id.clone());
    shared.open_tools.lock().unwrap().clear();
    if let Some(broker) = &shared.broker {
        broker.clear_tool_kinds();
    }
    permissions::seed_current_mode(
        shared,
        response
            .modes
            .as_ref()
            .map(|m| m.current_mode_id.to_string()),
        response.config_options.as_deref(),
    );
    let (models, current_model) = response
        .config_options
        .as_deref()
        .map(model_report_from_config_options)
        .unwrap_or_default();
    Ok(NewSessionOutcome {
        session_id,
        models,
        current_model,
    })
}

/// Extract the model ids (grouped and ungrouped alike) and the `currentValue`
/// from the `category == "model"` select in a `session/new`/`session/load`
/// response's `configOptions`. `(empty, None)` when the adapter advertises no
/// model selector.
fn model_report_from_config_options(
    options: &[SessionConfigOption],
) -> (Vec<String>, Option<String>) {
    for opt in options {
        if !matches!(opt.category, Some(SessionConfigOptionCategory::Model)) {
            continue;
        }
        let SessionConfigKind::Select(select) = &opt.kind else {
            continue;
        };
        let models = match &select.options {
            SessionConfigSelectOptions::Ungrouped(list) => {
                list.iter().map(|o| o.value.to_string()).collect()
            }
            SessionConfigSelectOptions::Grouped(groups) => groups
                .iter()
                .flat_map(|g| g.options.iter().map(|o| o.value.to_string()))
                .collect(),
            _ => Vec::new(),
        };
        return (models, Some(select.current_value.to_string()));
    }
    (Vec::new(), None)
}

async fn do_ext_request(
    cx: &ConnectionTo<Agent>,
    method: &str,
    params: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, AcpTransportError> {
    let failed = |why: String| AcpTransportError::RequestFailed(format!("{method}: {why}"));
    let request = UntypedMessage::new(method, params).map_err(|e| failed(e.to_string()))?;
    tokio::time::timeout(timeout, cx.send_request(request).block_task())
        .await
        .map_err(|_| failed(format!("no answer after {}s", timeout.as_secs())))?
        .map_err(|e| failed(e.to_string()))
}

async fn do_load_session(
    cx: &ConnectionTo<Agent>,
    shared: &Arc<Shared>,
    cwd: &Path,
    prior_session_id: &str,
    meta: Option<serde_json::Value>,
) -> Result<LoadSessionOutcome, AcpTransportError> {
    let req = LoadSessionRequest::new(prior_session_id.to_string(), cwd.to_path_buf())
        .meta(meta_map(meta));
    let response = cx
        .send_request(req)
        .block_task()
        .await
        .map_err(|e| AcpTransportError::SessionLoadFailed(e.to_string()))?;
    *shared.session_id.lock().unwrap() = Some(prior_session_id.to_string());
    shared.open_tools.lock().unwrap().clear();
    if let Some(broker) = &shared.broker {
        broker.clear_tool_kinds();
    }
    permissions::seed_current_mode(
        shared,
        response
            .modes
            .as_ref()
            .map(|m| m.current_mode_id.to_string()),
        response.config_options.as_deref(),
    );
    let (models, current_model) = response
        .config_options
        .as_deref()
        .map(model_report_from_config_options)
        .unwrap_or_default();
    Ok(LoadSessionOutcome {
        models,
        current_model,
    })
}

/// Sends `session/prompt` and waits for its response, enforcing an IDLE
/// timeout rather than a flat cap on total turn duration: the clock resets on
/// every `session/update` notification (see `notif_handler` in
/// `spawn_actor`), so a turn that keeps streaming activity can run
/// indefinitely — only an agent that goes fully silent for `timeout_ms`
/// (default `DEFAULT_PROMPT_TIMEOUT_MS`) is rejected.
async fn do_send_prompt(
    cx: &ConnectionTo<Agent>,
    shared: &Arc<Shared>,
    session_id: &str,
    prompt: Vec<ContentBlock>,
    meta: Option<serde_json::Value>,
    timeout_ms: Option<u64>,
    open_tool_timeout_ms: Option<u64>,
) -> Result<PromptTurnOutcome, AcpTransportError> {
    let idle_timeout = Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_PROMPT_TIMEOUT_MS));
    let open_tool_timeout =
        open_tool_timeout_ms.map(|ms| Duration::from_millis(ms.min(MAX_OPEN_TOOL_IDLE_TIMEOUT_MS)));
    shared.open_tools.lock().unwrap().clear();
    let result = send_prompt_inner(
        cx,
        shared,
        session_id,
        prompt,
        meta,
        idle_timeout,
        open_tool_timeout,
    )
    .await;
    // The end-of-turn clear of `open_tools` lives in `release_turn_sink`
    // (guarded by sink ownership): a slow-unwinding predecessor must not
    // erase the next turn's open tools.
    result
}

/// End-of-turn cleanup for the turn that installed `tx`: stop routing
/// notifications to it and clear the open-tool set, but ONLY while
/// `active_update` still points at THIS turn's sink. A newer turn that has
/// already installed its own sink owns both.
fn release_turn_sink(shared: &Shared, tx: &mpsc::UnboundedSender<SessionUpdate>) {
    let mut guard = shared.active_update.lock().unwrap();
    if guard.as_ref().is_some_and(|cur| cur.same_channel(tx)) {
        guard.take();
        shared.open_tools.lock().unwrap().clear();
    }
}

async fn send_prompt_inner(
    cx: &ConnectionTo<Agent>,
    shared: &Arc<Shared>,
    session_id: &str,
    prompt: Vec<ContentBlock>,
    meta: Option<serde_json::Value>,
    idle_timeout: Duration,
    open_tool_timeout: Option<Duration>,
) -> Result<PromptTurnOutcome, AcpTransportError> {
    // Reset the clock right before issuing the request so a notification left
    // over from a previous turn (or from `initialize`/`new_session`) can't
    // pre-arm — or falsely extend — this turn's idle window.
    *shared.last_activity.lock().unwrap() = Instant::now();

    let future = cx
        .send_request(PromptRequest::new(session_id.to_string(), prompt).meta(meta_map(meta)))
        .block_task();
    tokio::pin!(future);

    // Clamp to >= 1 ms so a zero limit cannot make the poll loop spin.
    let open_tool_timeout = open_tool_timeout.map(|t| t.max(Duration::from_millis(1)));
    let mut poll_interval = Duration::from_millis(IDLE_POLL_INTERVAL_MS).min(idle_timeout);
    if let Some(t) = open_tool_timeout {
        poll_interval = poll_interval.min(t);
    }
    let mut perm_activity_rx = shared.broker.as_ref().map(|b| b.subscribe_activity());
    let mut was_pending = false;
    loop {
        match tokio::time::timeout(poll_interval, &mut future).await {
            Ok(response) => {
                let response: PromptResponse =
                    response.map_err(|e| AcpTransportError::RequestFailed(e.to_string()))?;
                let stop_reason = response.stop_reason;
                let usage = extract_usage(&response);
                return Ok(PromptTurnOutcome { stop_reason, usage });
            }
            Err(_) => {
                let is_pending = shared.broker.as_ref().is_some_and(|b| b.has_pending());
                let perm_changed = perm_activity_rx
                    .as_mut()
                    .is_some_and(|rx| rx.has_changed().unwrap_or(false));
                if perm_changed {
                    if let Some(rx) = perm_activity_rx.as_mut() {
                        let _ = rx.borrow_and_update();
                    }
                    *shared.last_activity.lock().unwrap() = Instant::now();
                }
                if is_pending {
                    *shared.last_activity.lock().unwrap() = Instant::now();
                    was_pending = true;
                    continue;
                }
                if was_pending {
                    *shared.last_activity.lock().unwrap() = Instant::now();
                    was_pending = false;
                    continue;
                }
                let idle_for = shared.last_activity.lock().unwrap().elapsed();
                let has_open = !shared.open_tools.lock().unwrap().is_empty();
                let limit = match (has_open, open_tool_timeout) {
                    (true, Some(t)) => t,
                    _ => idle_timeout,
                };
                if idle_for >= limit {
                    // Don't leave the agent running an abandoned turn (its
                    // later updates would surface as out-of-band work): ask it
                    // to cancel and give it a short grace to answer.
                    do_cancel(cx, shared);
                    let _ = tokio::time::timeout(IDLE_TIMEOUT_CANCEL_GRACE.min(limit), &mut future)
                        .await;
                    return Err(AcpTransportError::RequestFailed(format!(
                        "session/prompt idle-timed out after {}ms with no session/update activity",
                        limit.as_millis()
                    )));
                }
                // Still receiving activity within the window — keep waiting.
            }
        }
    }
}

/// Read an integer from a JSON object, trying each key in `keys` in order.
/// Falls back to `as_f64` (truncating) so `12.0`-style floats parse; missing
/// or non-numeric fields yield 0. Clamps to `[0, i64::MAX]` to avoid sign-flip
/// on huge `u64`/`f64` values.
fn num_any(v: &serde_json::Value, keys: &[&str]) -> i64 {
    for key in keys {
        if let Some(x) = v.get(key) {
            if let Some(n) = x.as_i64() {
                return n.max(0);
            }
            if let Some(f) = x.as_f64() {
                return (f as i64).max(0);
            }
        }
    }
    0
}

/// Convenience wrapper for a camelCase + snake_case pair.
fn num(v: &serde_json::Value, camel: &str, snake: &str) -> i64 {
    num_any(v, &[camel, snake])
}

/// Build a `UsageInfo` from the token breakdown, applying the shared
/// "total 0 → sum the parts" fallback (some adapters omit `totalTokens`
/// when it equals the obvious sum).
fn usage_info(
    input: i64,
    output: i64,
    cache_read: i64,
    cache_create: i64,
    total: i64,
) -> vst_types::UsageInfo {
    let total = if total == 0 {
        input
            .saturating_add(output)
            .saturating_add(cache_read)
            .saturating_add(cache_create)
    } else {
        total
    };
    vst_types::UsageInfo {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_create_tokens: cache_create,
        total_tokens: total,
        context_window: None,
        cost_usd: None,
        model: String::new(),
    }
}

/// Extract token usage from a `PromptResponse`.
///
/// Reads the typed `response.usage` field first (behind the
/// `unstable_end_turn_token_usage` feature). Falls back to `response.meta`
/// for a `"usage"` sub-object supporting camelCase and snake_case keys.
fn extract_usage(response: &PromptResponse) -> Option<vst_types::UsageInfo> {
    // Path 1: typed `response.usage` (unstable_end_turn_token_usage feature)
    if let Some(usage) = &response.usage {
        return Some(usage_info(
            i64::try_from(usage.input_tokens).unwrap_or(i64::MAX),
            i64::try_from(usage.output_tokens).unwrap_or(i64::MAX),
            i64::try_from(usage.cached_read_tokens.unwrap_or(0)).unwrap_or(i64::MAX),
            i64::try_from(usage.cached_write_tokens.unwrap_or(0)).unwrap_or(i64::MAX),
            i64::try_from(usage.total_tokens).unwrap_or(i64::MAX),
        ));
    }

    // Path 2: `_meta.usage` fallback (camelCase + snake_case, multiple aliases).
    // Only proceed if the value is an object; null/string/number would yield all zeros.
    if let Some(meta) = &response.meta {
        if let Some(usage_val) = meta.get("usage").filter(|v| v.is_object()) {
            return Some(usage_info(
                num(usage_val, "inputTokens", "input_tokens"),
                num(usage_val, "outputTokens", "output_tokens"),
                // ACP spec: cachedReadTokens; Anthropic snake: cache_read_input_tokens
                num_any(
                    usage_val,
                    &[
                        "cachedReadTokens",
                        "cacheReadTokens",
                        "cache_read_tokens",
                        "cached_read_tokens",
                        "cache_read_input_tokens",
                    ],
                ),
                // ACP spec: cachedWriteTokens; Anthropic snake: cache_creation_input_tokens
                num_any(
                    usage_val,
                    &[
                        "cachedWriteTokens",
                        "cacheWriteTokens",
                        "cacheCreateTokens",
                        "cache_write_tokens",
                        "cache_create_tokens",
                        "cache_creation_input_tokens",
                    ],
                ),
                num(usage_val, "totalTokens", "total_tokens"),
            ));
        }
    }

    None
}

/// Exempt the terminal of a task the agent moved to the background from
/// Stop: the one its id names, else the only live one that ran its command
/// (and in its directory, when the agent says which). When that is not
/// certain, nothing is exempted, so a foreground command never outlives Stop.
fn mark_backgrounded(
    terminals: &TerminalManager,
    reader: &AcpBackgroundedTerminal,
    task: &BackgroundedTask<'_>,
) {
    if terminals.mark_backgrounded(task.task_id) {
        return;
    }
    let Some(command) = task.command else {
        return;
    };
    let marked = terminals.mark_backgrounded_matching(|launch| {
        task.cwd.map_or(true, |cwd| Path::new(cwd) == launch.cwd)
            && (reader.ran)(launch.command, launch.args, command)
    });
    if !marked {
        // Never the command itself: it may hold secrets.
        tracing::info!(
            "acp: a backgrounded task matches no single host terminal; Stop will still stop it"
        );
    }
}

/// Cancel the running turn, and stop the host commands it is waiting on: the
/// agent may answer `session/cancel` without killing them (grok 1.0.112 sends
/// no `terminal/kill`), as Ctrl-C would in its own TUI. Background terminals
/// (nothing waits on them, or the agent announced them as such) keep running.
fn do_cancel(cx: &ConnectionTo<Agent>, shared: &Arc<Shared>) {
    let Some(session_id) = shared.session_id.lock().unwrap().clone() else {
        return;
    };
    let _ = cx.send_notification(CancelNotification::new(SessionId::new(session_id)));
    let terminals = shared.terminals.lock().unwrap().clone();
    if let Some(terminals) = terminals {
        let killed = terminals.kill_awaited();
        if killed > 0 {
            tracing::info!(
                killed,
                "acp cancel: stopped host commands the turn was waiting on"
            );
        }
    }
}

/// `_session/steering` — inject a mid-turn user message. Any failure (error
/// response, method-not-found, no active session, closed connection) collapses
/// to [`SteerOutcome::Unsupported`]; it never propagates (TS `steer()` catch).
async fn do_steer(
    cx: &ConnectionTo<Agent>,
    shared: &Arc<Shared>,
    blocks: Vec<ContentBlock>,
) -> SteerOutcome {
    let Some(session_id) = shared.session_id.lock().unwrap().clone() else {
        return SteerOutcome::Unsupported;
    };
    let req = SteeringRequest {
        session_id,
        prompt: blocks,
        meta: serde_json::json!({ "steering": { "idleBehavior": "promptRequired" } }),
    };
    let response: Result<SteeringResponse, _> = cx.send_request(req).block_task().await;
    match response {
        Ok(resp) if resp.outcome.as_deref() == Some("injected") => SteerOutcome::Injected,
        Ok(resp) => {
            tracing::debug!(outcome = ?resp.outcome, "_session/steering: not injected");
            SteerOutcome::PromptRequired
        }
        Err(e) => {
            tracing::warn!(error = %e, "_session/steering failed; falling back to queue");
            SteerOutcome::Unsupported
        }
    }
}

/// `session/set_config_option` — set a named option (e.g. `"model"`) on the
/// current session. See [`AcpTransport::set_config_option`]'s doc comment for
/// why this exists; failures are returned to the caller (unlike `do_steer`,
/// which collapses to an enum), but callers are expected to treat them as
/// non-fatal.
async fn do_set_config_option(
    cx: &ConnectionTo<Agent>,
    shared: &Arc<Shared>,
    config_id: &str,
    value: &str,
) -> Result<(), AcpTransportError> {
    let Some(session_id) = shared.session_id.lock().unwrap().clone() else {
        return Err(AcpTransportError::RequestFailed(
            "no active session".to_string(),
        ));
    };
    let req = SetSessionConfigOptionRequest::new(session_id, config_id.to_string(), value);
    let _resp: SetSessionConfigOptionResponse = cx
        .send_request(req)
        .block_task()
        .await
        .map_err(|e| AcpTransportError::RequestFailed(e.to_string()))?;
    Ok(())
}

#[path = "acp_connection_permissions.rs"]
mod permissions;

#[cfg(test)]
#[path = "acp_connection_wire_tests.rs"]
mod wire_tests;

#[cfg(test)]
#[path = "acp_connection_tool_tracking_tests.rs"]
mod tool_tracking_tests;

#[cfg(test)]
mod death_guard_tests {
    use super::*;

    #[tokio::test]
    async fn a_panicked_connection_task_is_marked_disposed() {
        let shared = Arc::new(Shared::new(None));
        let (tx, mut rx) = mpsc::unbounded_channel();
        *shared.active_update.lock().unwrap() = Some(tx);

        let task_shared = Arc::clone(&shared);
        let joined = tokio::spawn(async move {
            let _guard = ConnectionDeathGuard(task_shared);
            panic!("handler panic");
        })
        .await;

        assert!(joined.is_err());
        assert!(shared.disposed.load(Ordering::Relaxed));
        assert!(rx.recv().await.is_none(), "the turn's sink must close");
    }
}
