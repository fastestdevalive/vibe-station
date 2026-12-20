//! `JsonAgentSession` — the JSON agent-chat turn engine (Decision 2/3/8/10/12); ports `jsonAgent.ts`.
//!
//! One long-lived session owning: a FIFO turn queue + sequential runner, transcript
//! persistence (SQLite via `vst-store`), `SessionMeta` accumulation, the
//! daemon-synthesized `user` event at enqueue, and `agentChatId` capture.
//!
//! Per the plan, the ~35 methods are split across separate `impl JsonAgentSession`
//! blocks in separate files (queue / drain / connection / pids / meta / events).
//! The no-live-session meta assembly free functions live in [`meta`].

mod account;
mod activity;
mod artifacts;
mod backfill;
pub mod background;
pub mod boot_sweep;
pub mod connection;
pub mod dev_hold;
pub mod drain;
pub mod events;
pub mod idle_reaper;
pub mod lifecycle;
pub mod meta;
pub mod model_race;
pub mod out_of_band;
pub mod permissions;
pub mod pids;
mod plan;
pub mod queue;
pub mod review;
pub mod stale;
mod store_lease;
pub mod task_signals;
pub mod tasks;
pub mod transcript_outline;
pub mod transcript_search;

pub use store_lease::StoreLease;
use store_lease::StoreSlot;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use vst_store::transcript::{
    open_transcript_store, transcript_db_path, ImportOutcome, SincePage, TranscriptMeta,
    TranscriptPage, TranscriptStore,
};
use vst_types::review::{RestoreReason, TurnObserver};
use vst_types::{
    AccountPort, Attachment, Broadcaster, CarryOver, Command, LifecycleState, Mention,
    NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, ProjectRecord, SessionBreakKind,
    SessionMeta, SessionRecord, TurnState, UsageInfo, WorktreeRecord,
};

use crate::acp_connection::AcpConnection;
use crate::acp_transport::AcpTransport;
use crate::json_agent_registry::JsonAgentRegistry;
use crate::json_agent_stream::JsonAgentStream;
use crate::plugin::AgentPlugin;
use vst_store::StoreHandle;

/// How long `release()` waits for an aborted turn to unwind.
pub const RELEASE_DRAIN_TIMEOUT_MS: u64 = 2_000;
/// Quiet gap after which the next out-of-band ACP event starts a new pseudo-turn.
/// Must stay above the adapter's ~30 s heartbeat so a long-running tool's
/// heartbeats stay inside one burst (else each heartbeat spams the transcript).
pub const OUT_OF_BAND_BURST_GAP_MS: u64 = 90_000;
/// Quiet gap after the last out-of-band content that settles the lifecycle
/// back to `waiting_for_human` (reason `background-settled`).
pub const BACKGROUND_QUIET_MS: u64 = 60_000;
/// Heartbeats keep a background window open only this long after the last
/// non-heartbeat content (same bound as a stuck human turn).
pub const BACKGROUND_HEARTBEAT_CAP_MS: u64 = crate::acp_run_turn::DEFAULT_STUCK_TURN_IDLE_MS;

// ---------------------------------------------------------------------------
// Queue / hold types
// ---------------------------------------------------------------------------

/// A single enqueued (not yet running) turn.
#[derive(Clone, Debug)]
pub struct QueuedTurn {
    pub turn_id: String,
    /// Monotonic enqueue order (never reused).
    pub enqueue_order: u64,
    /// RAW user text (pre-injection) — kept for editing.
    pub raw_message: String,
    /// Resolved attachment records — kept for editing + chip rendering.
    pub attachments: Vec<Attachment>,
    /// Edit-a-sent-message fork source (R3.2).
    pub fork_from_chat_id: Option<String>,
    /// The turn's `user` row is persisted `silent` (not rendered as a human
    /// bubble) while the agent still receives `raw_message` — used for the
    /// carried summary / transcript instruction behind the break card.
    pub silent: bool,
    pub mentions: Vec<Mention>,
    /// Review comments riding this turn (plan 04). Rendered into the message at
    /// run time and persisted on the user row; the `hold_id` marks the held rows
    /// that restore them if the turn never reaches the transcript.
    pub review: Option<ReviewTurn>,
    /// The sender's `clientMessageId`, echoed on the turn's `user` row and in
    /// `queuedTurns[]`.
    pub client_message_id: Option<String>,
}

/// The review comments a queued turn carries: the hold (rows marked `heldBy`) that owns them
/// until the turn's `user` row is persisted, and the snapshot to render.
#[derive(Clone, Debug, PartialEq)]
pub struct ReviewTurn {
    pub hold_id: String,
    pub record: vst_types::review::ReviewRecord,
}

/// A turn withdrawn into the editing hold.
#[derive(Clone, Debug)]
pub struct HeldTurn {
    pub turn: QueuedTurn,
    /// Turn ids that were AHEAD of this turn at withdraw.
    pub ahead_ids: Vec<String>,
}

/// In-memory notice slot (subagent-ux-v2).
#[derive(Clone, Debug)]
pub struct NoticeSlotInner {
    /// childId → display name. Vec preserves insertion order (TS uses Map).
    pub children: Vec<(String, String)>,
}

/// The in-flight turn currently executing.
#[derive(Clone)]
pub(super) struct ActiveTurn {
    pub(super) turn_id: String,
    pub(super) cancel: CancellationToken,
    /// Set once the turn's prompt is in flight (`TurnContext::on_prompt_dispatched`);
    /// a mid-turn steer is only valid from then on.
    pub(super) prompt_dispatched: bool,
    /// Wakes the turn's `select!` to (re-)run `steer_queued_head`: fired on
    /// prompt dispatch and whenever a newly eligible head appears mid-turn.
    pub(super) steer_wake: std::sync::Arc<tokio::sync::Notify>,
}

impl NoticeSlotInner {
    pub fn new(child_id: String, child_name: String) -> Self {
        Self {
            children: vec![(child_id, child_name)],
        }
    }

    pub fn insert(&mut self, child_id: String, child_name: String) {
        if let Some(entry) = self.children.iter_mut().find(|(id, _)| id == &child_id) {
            entry.1 = child_name;
        } else {
            self.children.push((child_id, child_name));
        }
    }

    pub fn remove(&mut self, child_id: &str) -> bool {
        let before = self.children.len();
        self.children.retain(|(id, _)| id != child_id);
        self.children.len() < before
    }

    pub fn is_empty(&self) -> bool {
        self.children.is_empty()
    }

    /// Build the children map (BTreeMap) for SessionMeta wire representation.
    pub fn to_btree_map(&self) -> std::collections::BTreeMap<String, String> {
        self.children.iter().cloned().collect()
    }
}

// ---------------------------------------------------------------------------
// Session options
// ---------------------------------------------------------------------------

/// Constructor arguments for `JsonAgentSession`.
pub struct JsonAgentSessionOptions {
    pub project: ProjectRecord,
    /// `None` for direct (project) sessions.
    pub worktree: Option<WorktreeRecord>,
    pub session: SessionRecord,
    pub plugin: Arc<dyn AgentPlugin>,
    pub daemon_port: u16,
    /// CLI / provider id (from the session's mode).
    pub cli: NormalizedEventProvider,
    pub model: Option<String>,
    pub mode_id: Option<String>,
    pub mode_name: Option<String>,
    /// For lifecycle persistence and project mutations.
    pub store_handle: StoreHandle,
    pub broadcaster: Broadcaster,
}

// ---------------------------------------------------------------------------
// Interior state (mutex-guarded)
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(super) struct State {
    // ---- persisted from opts ----
    pub(super) project: ProjectRecord,
    pub(super) worktree: Option<WorktreeRecord>,
    pub(super) session: SessionRecord,
    pub(super) mode_id: Option<String>,
    pub(super) mode_name: Option<String>,

    // ---- turn execution ----
    /// REQUESTED model (what we spawn with — never drift to observed model).
    pub(super) requested_model: Option<String>,
    /// OBSERVED/display model (from harness events).
    pub(super) model: Option<String>,
    pub(super) usage: Option<UsageInfo>,
    pub(super) turn_state: TurnState,
    pub(super) first_turn_done: bool,
    pub(super) commands: Option<Vec<Command>>,
    /// Projection of the newest top-level plan row (`SessionMeta.plan`);
    /// written only by `plan.rs`.
    pub(super) plan: Option<vst_types::SessionPlan>,
    /// Turn id last counted into `plan.turns_since_plan` (a steer reuses its id).
    pub(super) plan_last_user_turn: Option<String>,
    /// Dev sandbox only (`VST_DEV_KEEP_WORKING`, compiled in by the `dev-keep-working` feature): this
    /// live session was created for a seeded `working` row and has not run a turn yet, so
    /// `get_meta` keeps reporting the held (`responding` + seeded queue) state. Read-side only;
    /// cleared by a real send / steer / Stop / cancel. Never set in a build without the feature.
    pub(super) dev_held: bool,

    // ---- queue ----
    pub(super) queue: std::collections::VecDeque<QueuedTurn>,
    pub(super) holds: HashMap<String, HeldTurn>,
    pub(super) enqueue_counter: u64,
    pub(super) running: bool,
    pub(super) active_turn: Option<ActiveTurn>,
    /// Queued turn whose steer RPC is in flight (set around the RPC by
    /// `steer_queued_head`). Cancel/edit treat it as not found: the agent may
    /// already be receiving it.
    pub(super) steering_turn_id: Option<String>,
    pub(super) aborted_since_last_drain: bool,
    pub(super) promoted_notice: bool,
    pub(super) active_fork_from_chat_id: Option<String>,

    // ---- PIDs ----
    pub(super) live_pids: HashSet<i32>,

    // ---- ACP connection ----
    pub(super) connection: Option<AcpConnection>,
    pub(super) connection_first_turn_pending: bool,
    /// Bumped by `set_model` whenever the requested model changes; connection
    /// setup compares it under the lock that stores the connection.
    pub(super) model_generation: u64,
    /// Wanted model of the last connection setup that ended in a final
    /// mismatch; selects the reduced retry budget while it stays wanted.
    pub(super) last_unrecovered_model: Option<String>,
    pub(super) out_of_band_turn_id: Option<String>,
    pub(super) out_of_band_last_at_ms: u64,
    /// Last enqueue / turn end / autonomous event / connection start (see `idle_reaper.rs`).
    pub(super) last_busy_at: std::time::Instant,

    // ---- lifecycle writer / background window (see `background.rs`) ----
    /// Last lifecycle state this session wrote (under `Inner::lifecycle_lock`).
    pub(super) last_written: LifecycleState,
    /// Reason of the last lifecycle write (dedup key with `last_written`).
    pub(super) last_written_reason: Option<String>,
    /// A turn ended since the last visible `waiting_for_human(None)` (see `lifecycle.rs`).
    pub(super) turn_end_unannounced: bool,
    /// Task ids whose hold lapse already produced a chat `Status` row.
    pub(super) lapse_announced: HashSet<String>,
    /// An out-of-band window is open: lifecycle is `working` without a drain.
    pub(super) bg_working: bool,
    /// Bumped whenever a window opens or a real drain invalidates it.
    pub(super) bg_gen: u64,
    /// Last non-heartbeat out-of-band content (or window start).
    pub(super) bg_last_content: Option<tokio::time::Instant>,
    /// When the quiet timer should settle the window.
    pub(super) bg_deadline: Option<tokio::time::Instant>,
    /// A quiet-timer task is alive (it exits itself; never aborted mid-write).
    pub(super) bg_timer_active: bool,

    // ---- activity tail (see `activity.rs`) ----
    /// Most recent tool call `(tool_id, summary)`; kept until the next one.
    pub(super) last_tool: Option<(Option<String>, vst_types::activity::ToolActivity)>,

    // ---- notice slot ----
    pub(super) notice_slot: Option<NoticeSlotInner>,
    pub(super) active_notice: Option<NoticeSlotInner>,
    // (The release latch lives on `Inner` as an `AtomicBool`, and the
    // transcript store in `Inner::store` — both hoisted OUT of this struct so
    // a synchronous SQLite write never blocks turn-queue / running-flag /
    // cancel-token / ACP bookkeeping. See `Inner`.)
}

// ---------------------------------------------------------------------------
// Inner (arc payload)
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(super) struct Inner {
    /// Daemon-wide activity sink; attached by `get_or_create_json_agent_session`.
    pub(super) activity: std::sync::OnceLock<Arc<dyn vst_types::activity::ActivitySink>>,
    /// Accounts registry (`vst-types` `AccountPort` seam), attached at build time
    /// by `get_or_create_json_agent_session`. The ACP connection and the chat
    /// limit-signal path read it from here, never from the registry (Decision 3).
    pub(super) account_port: std::sync::OnceLock<Arc<dyn AccountPort>>,
    /// Review-comments observer (plan 04); attached by `get_or_create_json_agent_session`.
    /// With none installed a review turn still runs, but nothing restores its hold.
    pub(super) review_observer: std::sync::OnceLock<Arc<dyn TurnObserver>>,
    /// Why this session is being released (set by `release_with`, read by the
    /// cancel sweep and by a turn whose row could not be persisted).
    pub(super) release_reason: Mutex<RestoreReason>,
    /// Artifact capture: sink slot + tool-call merge state (see `artifacts.rs`).
    pub(super) artifacts: artifacts::ArtifactCapture,
    /// Plan capture gate, subagent memo and tool tracker (see `plan.rs`).
    pub(super) plan: plan::PlanCapture,
    pub(super) state: Mutex<State>,
    /// Serialises EVERY lifecycle write of this session (see
    /// `write_lifecycle`). Async mutex: held across the store write. Lock
    /// order: `lifecycle_lock` before `state`/`store`, never the reverse.
    pub(super) lifecycle_lock: tokio::sync::Mutex<()>,
    /// Background-task registry (task tray); see `tasks.rs`.
    pub(super) tasks: vst_tasks::TaskRegistry,
    /// The per-session SQLite transcript store, in its OWN lock — deliberately
    /// a sibling of `state`, not a field inside it.
    ///
    /// `persist_event` appends synchronously (SQLite has no async API here). It
    /// used to do that while holding the `state` mutex, which guards the turn
    /// queue, running flag, cancel token, live PIDs and the ACP connection — so
    /// every concurrent WS handler that touched any of those blocked for the
    /// duration of a disk write. The reproducible symptom: `chat:open`'s
    /// snapshot (`read_session_tail` → `tail()`) stalling during a worktree
    /// switch whenever an agent in that worktree was actively streaming.
    ///
    /// The four readers (`read_transcript`/`tail`/`page_before`/`since`) and
    /// both writers now take ONLY this lock. Append ordering and `next_seq`
    /// monotonicity are unchanged — it is still exactly one exclusive lock
    /// guarding the store.
    ///
    /// LOCK ORDER: never acquire `state` while holding this lock (and vice
    /// versa) — every call site takes one, finishes with it, drops it, then
    /// takes the other. `release()` is the one place that cares about both and
    /// it does so sequentially, for the reason documented there.
    ///
    /// Open exactly while at least one `StoreLease` lives (see `store_lease.rs`):
    /// a session at rest holds no file descriptors.
    pub(super) store: Mutex<StoreSlot>,
    /// Test seam (`fail_store_opens_for_test`): every store open fails. Never
    /// set in production.
    pub(super) fail_store_opens: AtomicBool,
    /// Immutable copy of `state.session.id`, so the store can be opened (and
    /// logged) without taking `state` — see the lock order above.
    pub(super) session_id: String,
    /// Release latch. An `AtomicBool` on `Inner` rather than a `State` field so
    /// that the "is released, then append" pair in `persist_event` stays atomic
    /// now that the append is guarded by `store` instead of `state`:
    /// `persist_event` reads it while holding the store lock, and `release()`
    /// sets it while holding the store lock, so no straggler event from an
    /// unwinding turn can slip in after the latch is set.
    pub(super) released: AtomicBool,
    pub(super) stream: JsonAgentStream,
    pub(super) store_handle: StoreHandle,
    pub(super) broadcaster: Broadcaster,
    pub(super) plugin: Arc<dyn AgentPlugin>,
    pub(super) permissions: permissions::SessionPermissions,
    /// Immutable configuration
    pub(super) cli: NormalizedEventProvider,
    pub(super) cwd: PathBuf,
    pub(super) data_dir: PathBuf,
    /// Data-home path provider (same one that derived `cwd`/`data_dir`); used for
    /// worktree paths in the `[Mentions:]` block.
    pub(super) paths: crate::paths::Paths,
    pub(super) system_prompt_file: PathBuf,
    pub(super) daemon_port: u16,
    /// `true` = idle (drain complete). Written by drain loop; read by `settled()`.
    pub(super) drain_tx: watch::Sender<bool>,
}

// ---------------------------------------------------------------------------
// The handle
// ---------------------------------------------------------------------------

/// Live JSON agent-chat turn engine. `Arc`-wrapped interior-mutable handle per
/// the workspace convention. `Clone` is cheap (Arc clone).
#[derive(Clone, Debug)]
pub struct JsonAgentSession(pub(super) Arc<Inner>);

impl std::fmt::Debug for Inner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let state = self.state.lock().unwrap();
        f.debug_struct("JsonAgentSession::Inner")
            .field("session_id", &state.session.id)
            .field("running", &state.running)
            .field("queue_depth", &state.queue.len())
            .finish()
    }
}

// ---------------------------------------------------------------------------
// Constructor
// ---------------------------------------------------------------------------

/// The per-session transcript store could not be opened, so no live
/// `JsonAgentSession` was built (nothing registered; a later call retries).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionOpenError(pub String);

impl std::fmt::Display for SessionOpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SessionOpenError {}

impl JsonAgentSession {
    /// Test/fixture convenience: [`try_new`](Self::try_new), panicking on a
    /// transcript open failure. Production code must use `try_new` (via
    /// [`get_or_create_json_agent_session`]) — a panic on the `chat:open` path
    /// is what once took Rich Chat down for every session.
    ///
    /// # Panics
    /// When the transcript store cannot be opened.
    #[doc(hidden)]
    pub fn new(opts: JsonAgentSessionOptions) -> Self {
        Self::try_new(opts).expect("open transcript store (test fixture)")
    }

    /// Create a new session from `opts`. Opens the per-session SQLite transcript
    /// store, seeds meta from the transcript tail, and primes `first_turn_done`.
    ///
    /// # Errors
    /// [`SessionOpenError`] when the transcript store cannot be opened.
    pub fn try_new(opts: JsonAgentSessionOptions) -> Result<Self, SessionOpenError> {
        let session_paths = crate::paths::Paths::default();
        let cwd: PathBuf = match &opts.worktree {
            Some(wt) => {
                let paths = crate::paths::Paths::default();
                paths
                    .project_dir(&opts.project.id)
                    .join("worktrees")
                    .join(&wt.id)
            }
            None => PathBuf::from(&opts.project.absolute_path),
        };

        let data_dir: PathBuf = match &opts.worktree {
            Some(wt) => {
                let paths = crate::paths::Paths::default();
                paths.session_data_dir(&opts.project.id, &wt.id, &opts.session.id)
            }
            None => {
                let paths = crate::paths::Paths::default();
                paths.direct_session_data_dir(&opts.project.id, &opts.session.id)
            }
        };

        let system_prompt_file: PathBuf = match &opts.worktree {
            Some(wt) => {
                let paths = crate::paths::Paths::default();
                paths.system_prompt_path(&opts.project.id, &wt.id, &opts.session.id)
            }
            None => {
                let paths = crate::paths::Paths::default();
                paths.direct_system_prompt_path(&opts.project.id, &opts.session.id)
            }
        };

        // Open the transcript store; create data_dir if needed.
        let _ = std::fs::create_dir_all(&data_dir);
        // Open once to validate and seed, then close: the store reopens per lease.
        let store = open_transcript_store(&data_dir, &opts.session.id).map_err(|e| {
            tracing::warn!(session_id = %opts.session.id, error = %e, "[json-agent] transcript open failed");
            SessionOpenError(e.to_string())
        })?;

        // Seed display model from requested model, then from transcript tail.
        let meta_tail = store.last_meta();
        // Decision 8: a native hand-over copies the rows AND writes a
        // `carry_over: native` marker, leaving 0 rows after the break — yet the
        // model already has the conversation, so turn 1 must not re-send the
        // system prompt.
        let first_turn_done = store.count_since_last_break() > 0
            || store.last_break_carry_over() == Some(CarryOver::Native);
        store.close();

        let mut model = opts.model.clone();
        if let Some(m) = &meta_tail.model {
            // Transcript's observed model wins unless there's an explicit override.
            if opts.model.is_none() {
                model = Some(m.clone());
            }
        }
        // Session-level model override wins over everything.
        if let Some(ov) = &opts.session.model_override {
            model = Some(ov.clone());
        }

        let commands = meta_tail.commands.clone();
        let usage = meta_tail.usage.clone();
        let plan = meta_tail.plan.clone();

        let (drain_tx, _) = watch::channel(true); // true = idle initially

        let initial_lifecycle = opts.session.lifecycle.state;
        let initial_reason = opts.session.lifecycle.reason.clone();
        let session_id = opts.session.id.clone();
        let state = State {
            project: opts.project,
            worktree: opts.worktree,
            session: opts.session,
            mode_id: opts.mode_id,
            mode_name: opts.mode_name,
            requested_model: opts.model,
            model,
            usage,
            turn_state: TurnState::Idle,
            first_turn_done,
            commands,
            plan,
            plan_last_user_turn: None,
            dev_held: dev_hold::starts_held(initial_lifecycle, vst_git::dev_switch::keep_working()),
            queue: std::collections::VecDeque::new(),
            holds: HashMap::new(),
            enqueue_counter: 0,
            running: false,
            active_turn: None,
            steering_turn_id: None,
            aborted_since_last_drain: false,
            promoted_notice: false,
            active_fork_from_chat_id: None,
            live_pids: HashSet::new(),
            connection: None,
            connection_first_turn_pending: false,
            model_generation: 0,
            last_unrecovered_model: None,
            out_of_band_turn_id: None,
            out_of_band_last_at_ms: 0,
            last_busy_at: std::time::Instant::now(),
            last_written: initial_lifecycle,
            last_written_reason: initial_reason,
            turn_end_unannounced: false,
            lapse_announced: HashSet::new(),
            bg_working: false,
            bg_gen: 0,
            bg_last_content: None,
            bg_deadline: None,
            bg_timer_active: false,
            last_tool: None,
            notice_slot: None,
            active_notice: None,
        };

        let tasks = tasks::new_registry(
            opts.plugin.clone(),
            opts.broadcaster.clone(),
            session_id.clone(),
        );
        let permissions = permissions::SessionPermissions::new(
            opts.store_handle.clone(),
            session_id.clone(),
            state.worktree.as_ref().map(|w| w.id.clone()),
            opts.plugin.clone(),
            opts.broadcaster.clone(),
        );
        let inner = Inner {
            activity: std::sync::OnceLock::new(),
            account_port: std::sync::OnceLock::new(),
            review_observer: std::sync::OnceLock::new(),
            release_reason: Mutex::new(RestoreReason::SessionRemoved),
            artifacts: Default::default(),
            plan: Default::default(),
            state: Mutex::new(state),
            lifecycle_lock: tokio::sync::Mutex::new(()),
            tasks,
            store: Mutex::new(StoreSlot::default()),
            fail_store_opens: AtomicBool::new(false),
            session_id,
            released: AtomicBool::new(false),
            stream: JsonAgentStream::new(),
            store_handle: opts.store_handle,
            broadcaster: opts.broadcaster,
            plugin: opts.plugin,
            permissions,
            cli: opts.cli,
            cwd,
            data_dir,
            paths: session_paths,
            system_prompt_file,
            daemon_port: opts.daemon_port,
            drain_tx,
        };

        Ok(Self(Arc::new(inner)))
    }
}

// ---------------------------------------------------------------------------
// Getters (public read-only)
// ---------------------------------------------------------------------------

impl JsonAgentSession {
    pub fn get_cli(&self) -> NormalizedEventProvider {
        self.0.cli
    }

    pub fn get_mode_id(&self) -> Option<String> {
        self.0.state.lock().unwrap().mode_id.clone()
    }

    pub fn get_mode_name(&self) -> Option<String> {
        self.0.state.lock().unwrap().mode_name.clone()
    }

    /// True while turn 1 (system-prompt turn) has not yet completed.
    pub fn is_first_turn_pending(&self) -> bool {
        !self.0.state.lock().unwrap().first_turn_done
    }

    /// True only when NOTHING is in flight (idle gate for channel-toggle).
    pub fn is_idle_for_toggle(&self) -> bool {
        let s = self.0.state.lock().unwrap();
        !s.running && s.turn_state == TurnState::Idle && s.queue.is_empty() && s.holds.is_empty()
    }

    /// Arc-shared stream for WS fan-out.
    pub fn stream(&self) -> &JsonAgentStream {
        &self.0.stream
    }
}

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

impl JsonAgentSession {
    /// Latest cross-harness meta (rebuilt from session state).
    pub fn get_meta(&self) -> SessionMeta {
        use crate::skill_resolution::merge_with_skill_catalog;
        let s = self.0.state.lock().unwrap();

        let commands = merge_with_skill_catalog(s.commands.as_deref(), true);

        let notice_slot_meta = {
            let slot = s.active_notice.as_ref().or(s.notice_slot.as_ref());
            slot.map(|ns| vst_types::NoticeSlot {
                children: ns.to_btree_map(),
                running: s.active_notice.is_some(),
            })
        };

        let mut meta = SessionMeta {
            plan: s.plan.clone(),
            session_id: s.session.id.clone(),
            channel: vst_types::Channel::Json,
            mode_id: s.mode_id.clone(),
            mode_name: s.mode_name.clone(),
            cli: provider_str(self.0.cli),
            model: s.model.clone(),
            turn_state: s.turn_state,
            queue_depth: s.queue.len() as i64,
            queued_turn_ids: s.queue.iter().map(|t| t.turn_id.clone()).collect(),
            editing_turn_ids: s.holds.keys().cloned().collect(),
            queued_turns: s
                .queue
                .iter()
                .chain(s.holds.values().map(|h| &h.turn))
                .map(|t| vst_types::QueuedTurnMeta {
                    turn_id: t.turn_id.clone(),
                    message: t.raw_message.clone(),
                    attachments: if t.attachments.is_empty() {
                        None
                    } else {
                        Some(t.attachments.clone())
                    },
                    mentions: if t.mentions.is_empty() {
                        None
                    } else {
                        Some(t.mentions.clone())
                    },
                    review: t.review.as_ref().map(|r| r.record.summary()),
                    client_message_id: t.client_message_id.clone(),
                })
                .collect(),
            usage: if self.0.plugin.acp_context_probe().is_some() {
                s.connection
                    .as_ref()
                    .filter(|c| c.is_alive())
                    .and_then(|c| c.context_snapshot())
                    .map(|snapshot| {
                        let mut usage = UsageInfo::default();
                        usage.total_tokens = snapshot.used;
                        usage.context_window = Some(snapshot.capacity);
                        usage
                    })
            } else {
                s.usage.clone()
            },
            cwd: Some(self.0.cwd.display().to_string()),
            can_steer: Some(self.can_steer_now(&s)),
            commands,
            notice_slot: notice_slot_meta,
            active_turn_id: s.active_turn.as_ref().map(|t| t.turn_id.clone()),
            model_overridden: if s.session.model_override.is_some() {
                Some(true)
            } else {
                None
            },
            scheduled_sends: None,
            scheduled_turn_ids: None,
            scheduled_failed: None,
        };
        // Dev sandbox only: a live session made for a seeded `working` row keeps the held state until a
        // real turn / Stop. No-op (flag false) in every other case.
        if s.dev_held && !s.running && s.turn_state == TurnState::Idle {
            dev_hold::overlay_held_meta(&mut meta, LifecycleState::Working, &self.0.data_dir, true);
        }
        meta
    }

    /// Test seam: mark this live session as the dev-held one (the real flag needs the cargo feature + env).
    #[doc(hidden)]
    pub fn set_dev_held_for_test(&self, held: bool) {
        self.0.state.lock().unwrap().dev_held = held;
    }

    pub(super) fn emit_meta(&self) {
        let meta = self.get_meta();
        self.0.stream.emit_meta(&meta);
    }

    #[allow(dead_code)]
    pub(super) fn set_turn_state(state: &mut State, ts: TurnState) {
        state.turn_state = ts;
    }

    /// Change the model for subsequent turns (status-bar switcher).
    pub async fn set_model(&self, override_model: Option<String>, mode_default: Option<String>) {
        let requested = override_model.clone().or(mode_default);
        let conn_to_dispose = {
            let mut s = self.0.state.lock().unwrap();
            let changed = s.requested_model != requested;
            s.requested_model = requested.clone();
            // Visible immediately to an in-flight connection setup, which
            // re-reads the desired model when it finishes.
            s.session.model_override = override_model.clone();
            s.model = requested;
            if changed {
                s.model_generation += 1;
                s.connection.take()
            } else {
                None
            }
        };
        if let Some(conn) = conn_to_dispose {
            conn.dispose().await;
        }
        self.persist_model_override(override_model).await;
        self.emit_meta();
    }

    /// Persist + broadcast a system annotation event.
    pub fn emit_system_event(&self, payload: EmitSystemEventPayload) {
        let mut ev = self.new_event(
            NormalizedEventKind::MessageGenerated,
            &mut vst_types::NormalizedEvent {
                text: Some(payload.text),
                subagent_id: Some(payload.subagent_id),
                subagent_name: Some(payload.subagent_name),
                subagent_state: Some(payload.subagent_state),
                ..Default::default()
            },
        );
        self.persist_event(&mut ev);
        self.0.stream.emit_message(&ev);
    }
}

/// Payload for `emit_system_event`.
pub struct EmitSystemEventPayload {
    pub subagent_id: String,
    pub subagent_name: String,
    pub subagent_state: LifecycleState,
    pub text: String,
}

// ---------------------------------------------------------------------------
// Transcript reads (live session, delegates to the store)
// ---------------------------------------------------------------------------

impl JsonAgentSession {
    /// Is this session's `JsonAgentSession` released (torn down)?
    pub(super) fn is_released(&self) -> bool {
        self.0.released.load(Ordering::SeqCst)
    }

    pub fn read_transcript(&self) -> Vec<NormalizedEvent> {
        self.with_store(|st| st.read_all(), Vec::new())
    }

    pub fn tail(&self, n_turns: i64, max_bytes: usize) -> TranscriptPage {
        self.with_store(
            |st| st.tail(n_turns, max_bytes),
            TranscriptPage {
                events: Vec::new(),
                oldest_seq: None,
                has_more: false,
                turns_before: 0,
                payload_bytes: 0,
            },
        )
    }

    pub fn page_before(&self, before_seq: i64, limit: i64) -> TranscriptPage {
        self.with_store(
            |st| st.page_before(before_seq, limit),
            TranscriptPage {
                events: Vec::new(),
                oldest_seq: None,
                has_more: false,
                turns_before: 0,
                payload_bytes: 0,
            },
        )
    }

    pub fn since(&self, since_seq: i64, limit: Option<i64>) -> SincePage {
        self.with_store(
            |st| st.since(since_seq, limit),
            SincePage {
                events: Vec::new(),
                next_seq: None,
                has_more: false,
                payload_bytes: 0,
            },
        )
    }

    /// Backfill terminal-phase turns from the CLI's native store on tty→json toggle.
    pub async fn import_native_history(&self) -> Option<ImportOutcome> {
        let (agent_chat_id, cwd) = {
            let s = self.0.state.lock().unwrap();
            (s.session.agent_chat_id.clone()?, self.0.cwd.clone())
        };

        let cli = provider_str(self.0.cli);
        let importer = self.0.plugin.native_history_importer()?;

        let watermark = self.with_store(|st| st.get_native_watermark(), None);
        let session_id = self.0.state.lock().unwrap().session.id.clone();

        let req = crate::native_history_importer::NativeImportRequest {
            session_id,
            agent_chat_id,
            cwd: cwd.display().to_string(),
            watermark: watermark.as_ref().map(|w| w.cursor.clone()),
            // The account's own store, never the daemon env (Decision 6).
            account_dir: self.account_dir(),
        };
        let result = tokio::task::spawn_blocking(move || importer.read_history(&req))
            .await
            .ok()??;

        let next_watermark = result.result.next_watermark;
        let events = result.result.events;

        let opts = vst_store::transcript::ImportOptions {
            cli: cli.clone(),
            cursor: next_watermark,
        };
        let outcome = self.with_store(
            |st| {
                if st.get_native_watermark() != watermark {
                    return None;
                }
                st.import_reconciled_transaction(
                    events,
                    opts,
                    &result.superseded_turn_ids,
                    result.dedupe_content,
                )
            },
            None,
        )?;
        // Rebuild meta so status bar reflects backfilled context.
        self.rebuild_meta_from_transcript();
        self.emit_meta();
        Some(outcome)
    }

    /// Seal the native watermark at the CURRENT end of the CLI's store, without
    /// importing (Decision 9). Called on json→tty BEFORE `release()` (which
    /// latches the store, so persists are no-ops after it) so the Rich-Chat
    /// turns `omp acp` already wrote never re-import on the next tty→json.
    ///
    /// No-op when there is no importer, no chat id, or the CLI's
    /// `current_cursor()` returns `None` (store unreadable / missing).
    pub async fn seal_native_watermark(&self) {
        // Chat id: the native id (`agent_chat_id`) else the ACP id; none → no-op.
        let (agent_chat_id, cwd) = {
            let s = self.0.state.lock().unwrap();
            let id = s
                .session
                .agent_chat_id
                .clone()
                .or_else(|| s.session.acp_session_id.clone());
            let Some(agent_chat_id) = id else { return };
            (agent_chat_id, self.0.cwd.clone())
        };

        let importer = match self.0.plugin.native_history_importer() {
            Some(i) => i,
            None => return,
        };

        let seal = importer.seal_with_transcript();
        let (watermark, recent_turns) = self.with_store(
            |st| (st.get_native_watermark(), seal.map(|_| st.read_last(1024))),
            (None, None),
        );
        let session_id = self.0.state.lock().unwrap().session.id.clone();
        let req = crate::native_history_importer::NativeImportRequest {
            session_id,
            agent_chat_id,
            cwd: cwd.display().to_string(),
            watermark: watermark.as_ref().map(|w| w.cursor.clone()),
            account_dir: self.account_dir(),
        };

        let cursor = tokio::task::spawn_blocking(move || match (seal, recent_turns) {
            (Some(seal), Some(turns)) => seal(&req, &turns),
            _ => importer.current_cursor(&req),
        })
        .await;
        if let Ok(Some(cursor)) = cursor {
            let cli = provider_str(self.0.cli);
            self.with_store(
                |st| {
                    if st.get_native_watermark() == watermark {
                        st.set_native_watermark(&cli, &cursor);
                    }
                },
                (),
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

impl JsonAgentSession {
    /// Full teardown: latch released, abort + queue clear, wait for drain to
    /// unwind (bounded), tear down ACP connection. The SQLite handle needs no
    /// step: it closes when the drain's lease (the last one) drops.
    pub async fn release(&self) {
        self.release_with(RestoreReason::SessionRemoved).await;
    }

    /// [`release`](Self::release) saying why: queued review turns restore their
    /// comments with `reason` (a deleted session: `session_removed`; a channel
    /// flip: `channel_changed`).
    pub async fn release_with(&self, reason: RestoreReason) {
        *self.0.release_reason.lock().unwrap() = reason;
        // Persist a `cancelled` marker for every still-queued/held turn BEFORE
        // the `released` latch goes up (Decision 5) — `persist_event` no-ops
        // once the latch is set, and `release()` is not teardown-only: it's
        // also the ordinary Rich Chat -> terminal channel toggle.
        self.cancel_all_pending_turns(reason);
        // Latch WHILE HOLDING THE STORE LOCK. `persist_event` checks the latch
        // and appends under that same lock, so this keeps "is released, then
        // append" atomic across the state/store lock split: an in-flight
        // append either completes before the latch is set, or observes it and
        // no-ops. Set here and nowhere else, and never while `state` is held
        // (lock order — see `Inner::store`).
        {
            let _store = self.0.store.lock().unwrap();
            if self.0.released.swap(true, Ordering::SeqCst) {
                return;
            }
        }
        {
            let mut s = self.0.state.lock().unwrap();
            s.notice_slot = None;
            s.active_notice = None;
            s.promoted_notice = false;
            s.bg_working = false;
            s.bg_gen += 1;
        }
        // Wait out any in-flight lifecycle write. Writers re-check the latch
        // inside `lifecycle_lock`, so none can land after this point and a
        // caller's own post-release write (mark-done) is always the last.
        drop(self.0.lifecycle_lock.lock().await);
        self.0.tasks.shutdown();
        self.abort_and_drain();
        // Wait for drain to unwind (bounded).
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(RELEASE_DRAIN_TIMEOUT_MS),
            self.settled(),
        )
        .await;
        // Tear down the ACP connection (Decision 9).
        let conn = {
            let mut s = self.0.state.lock().unwrap();
            s.connection.take()
        };
        if let Some(c) = conn {
            use crate::acp_transport::AcpTransport;
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(RELEASE_DRAIN_TIMEOUT_MS),
                c.dispose(),
            )
            .await;
        }
    }

    /// Whether the queue is idle right now (no turn running or queued).
    pub fn is_settled(&self) -> bool {
        *self.0.drain_tx.borrow()
    }

    /// Resolves when the queue has fully drained.
    pub async fn settled(&self) {
        let mut rx = self.0.drain_tx.subscribe();
        // wait_for returns once the value is true (idle)
        let _ = rx.wait_for(|&v| v).await;
    }

    /// Persist the per-session model override.
    pub(super) async fn persist_model_override(&self, override_model: Option<String>) {
        let (project_id, worktree_id, session_id) = {
            let s = self.0.state.lock().unwrap();
            (
                s.project.id.clone(),
                s.worktree.as_ref().map(|w| w.id.clone()),
                s.session.id.clone(),
            )
        };
        // Update in-memory session record.
        {
            let mut s = self.0.state.lock().unwrap();
            s.session.model_override = override_model.clone();
        }
        let _ = self
            .0
            .store_handle
            .mutate_project(&project_id, move |p| {
                let ov = override_model.clone();
                if let Some(wid) = &worktree_id {
                    for wt in p.worktrees.iter_mut() {
                        if wt.id == *wid {
                            for sess in wt.sessions.iter_mut() {
                                if sess.id == session_id {
                                    sess.model_override = ov.clone();
                                }
                            }
                        }
                    }
                } else {
                    for sess in p.direct_sessions.iter_mut() {
                        if sess.id == session_id {
                            sess.model_override = ov.clone();
                        }
                    }
                }
                Ok(p.clone())
            })
            .await;
    }
}

// ---------------------------------------------------------------------------
// Meta rebuild helper
// ---------------------------------------------------------------------------

impl JsonAgentSession {
    /// Rebuild `usage`/`model`/`commands` from the last usage/result/model/
    /// `commands_update` events in the store.
    pub(super) fn rebuild_meta_from_transcript(&self) {
        let meta = self.with_store(|st| Some(st.last_meta()), None);
        if let Some(TranscriptMeta {
            model,
            usage,
            commands,
            ..
        }) = meta
        {
            let mut s = self.0.state.lock().unwrap();
            if model.is_some() {
                s.model = model;
            }
            if usage.is_some() {
                s.usage = usage;
            }
            if commands.is_some() {
                s.commands = commands;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Notice slot (subagent-ux-v2)
// ---------------------------------------------------------------------------

impl JsonAgentSession {
    /// Populate (or merge into) the notice slot.
    pub fn populate_notice_slot(&self, child_id: String, child_name: String) -> bool {
        {
            let mut s = self.0.state.lock().unwrap();
            if let Some(slot) = s.notice_slot.as_mut() {
                slot.insert(child_id, child_name);
            } else {
                s.notice_slot = Some(NoticeSlotInner::new(child_id, child_name));
            }
        }
        self.emit_meta();
        // Defer kickDrain by one microtask (matches TS `void Promise.resolve().then`)
        let this = self.clone();
        tokio::spawn(async move { this.kick_drain() });
        true
    }

    /// Proactively remove a child from the pending notice slot (R16).
    pub fn prune_notice_slot_child(&self, child_id: &str) {
        let removed = {
            let mut s = self.0.state.lock().unwrap();
            let Some(slot) = s.notice_slot.as_mut() else {
                return;
            };
            let r = slot.remove(child_id);
            if slot.is_empty() {
                s.notice_slot = None;
            }
            r
        };
        if removed {
            self.emit_meta();
        }
    }

    /// "Send now" on the pending notice slot.
    pub fn promote_notice_slot(&self) {
        let active_turn_to_stop = {
            let mut s = self.0.state.lock().unwrap();
            if s.notice_slot.is_none() {
                return;
            }
            s.promoted_notice = true;
            s.active_turn.as_ref().map(|t| t.turn_id.clone())
        };
        if let Some(target) = active_turn_to_stop {
            self.stop_active_turn(Some(&target));
        }
        self.kick_drain();
    }

    /// Dismiss the pending notice slot silently.
    pub fn dismiss_notice_slot(&self) {
        let active_turn_to_stop = {
            let mut s = self.0.state.lock().unwrap();
            s.notice_slot = None;
            s.promoted_notice = false;
            if s.active_notice.is_some() {
                s.active_turn.as_ref().map(|t| t.turn_id.clone())
            } else {
                None
            }
        };
        if let Some(target) = active_turn_to_stop {
            self.stop_active_turn(Some(&target));
        }
        self.emit_meta();
    }
}

// ---------------------------------------------------------------------------
// Registry constructor (getOrCreateJsonAgentSession)
// ---------------------------------------------------------------------------

/// Get (or lazily create + register) the `JsonAgentSession` for a session.
/// Registered on first turn and reused for later turns.
///
/// # Errors
/// [`SessionOpenError`] when a new session's transcript cannot be opened;
/// nothing is registered and the next call tries again.
pub fn get_or_create_json_agent_session(
    registry: &JsonAgentRegistry<JsonAgentSession>,
    opts: JsonAgentSessionOptions,
) -> Result<JsonAgentSession, SessionOpenError> {
    let session_id = opts.session.id.clone();
    // `try_get_or_insert_with` builds at most one instance per id and runs the
    // constructor (which opens the SQLite transcript) OUTSIDE the registry's
    // map lock — see its doc comment for both bugs that shape prevents.
    let (session, created) = registry.try_get_or_insert_with(&session_id, || {
        let s = JsonAgentSession::try_new(opts)?;
        if let Some(sink) = registry.activity_sink() {
            s.attach_activity_sink(sink);
        }
        // Buffer live task observations until the rebuild below finishes.
        s.0.tasks.begin_rebuild();
        if let Some(sink) = registry.artifact_sink() {
            s.attach_artifact_sink(sink);
        }
        if let Some(obs) = registry.review_observer() {
            s.attach_review_observer(obs);
        }
        if let Some(port) = registry.account_port() {
            s.attach_account_port(port);
        }
        Ok(s)
    })?;
    let session = (*session).clone();
    if created {
        // After registration (outside the creation gate): reads the transcript.
        session.start_task_rebuild();
        session.start_hold_follower();
    }
    Ok(session)
}

// ---------------------------------------------------------------------------
// Persist event helper (called from events.rs + queue.rs)
// ---------------------------------------------------------------------------

impl JsonAgentSession {
    /// Append an event to the SQLite store. No-op when `released` (handles
    /// straggler events from an unwinding turn after `release()`).
    ///
    /// Takes ONLY the store lock — never `state` — so a synchronous SQLite
    /// write can no longer block turn-queue/cancel-token/ACP bookkeeping. The
    /// `released` check happens under that same lock, which is what keeps it
    /// atomic with the append (see `Inner::released` and `release()`).
    pub(super) fn persist_event(&self, ev: &mut NormalizedEvent) {
        self.persist_event_checked(ev);
    }

    /// [`persist_event`](Self::persist_event) reporting whether the row was
    /// appended (`false` when released, the store cannot be
    /// opened, or the append fails).
    pub(super) fn persist_event_checked(&self, ev: &mut NormalizedEvent) -> bool {
        // Checked before opening: never open the store just to drop the row.
        if self.is_released() {
            return false;
        }
        self.with_store(
            |store| {
                // Re-checked under the slot lock, which `release()` also holds when latching.
                if self.is_released() {
                    return false;
                }
                match store.try_append(ev) {
                    Ok(_) => true,
                    Err(e) => {
                        tracing::warn!(error = %e, "[json-agent] transcript append failed; event not persisted");
                        false
                    }
                }
            },
            false,
        )
    }

    /// Test-only: append through the exact production path (`persist_event`).
    ///
    /// The store/`state` lock split (and the `released` latch that guards it)
    /// can only be exercised by really appending while something else reads or
    /// releases, and every production append path needs a live CLI turn.
    /// Mirrors the `StoreHandle::raw_conn` test-seam precedent in `vst-store`.
    #[doc(hidden)]
    pub fn persist_event_for_test(&self, ev: &NormalizedEvent) {
        let mut ev_clone = ev.clone();
        self.persist_event(&mut ev_clone);
    }

    /// Test-only: run `f` while holding the session-`state` mutex.
    ///
    /// Lets a test pin the point of item 8: transcript appends and reads take
    /// ONLY the store lock, so they must complete while `state` (turn queue,
    /// running flag, cancel token, ACP connection) is held by someone else.
    #[doc(hidden)]
    pub fn with_state_locked_for_test<T>(&self, f: impl FnOnce() -> T) -> T {
        let _s = self.0.state.lock().unwrap();
        f()
    }

    /// Same as `persist_event` (mutates the event in-place and assigns `log_seq`).
    #[allow(dead_code)]
    pub(super) fn persist_event_mut(&self, ev: &mut NormalizedEvent) {
        self.persist_event(ev);
    }
}

// ---------------------------------------------------------------------------
// Disk-access free functions (no live session)
// ---------------------------------------------------------------------------

/// Open the per-session store from disk, run `f`, and close it.
pub(super) fn with_disk_store<T>(
    data_dir: &Path,
    session_id: &str,
    f: impl FnOnce(&TranscriptStore) -> T,
    fallback: T,
) -> T {
    with_disk_store_mut(data_dir, session_id, |s| f(s), fallback)
}

/// Open the per-session store from disk mutably, run `f`, and close it.
pub(super) fn with_disk_store_mut<T>(
    data_dir: &Path,
    session_id: &str,
    f: impl FnOnce(&mut TranscriptStore) -> T,
    fallback: T,
) -> T {
    let has_db = transcript_db_path(data_dir).exists();
    let has_legacy = data_dir.join("messages.jsonl").exists();
    if !has_db && !has_legacy {
        return fallback;
    }
    // Degrade, never panic: a read-only disk path (snapshot fallback, REST
    // history) must not take a handler down over one unreadable DB.
    let mut store = match open_transcript_store(data_dir, session_id) {
        Ok(store) => store,
        Err(e) => {
            tracing::warn!(session_id, error = %e, "[json-agent] transcript open failed; serving empty");
            return fallback;
        }
    };
    let out = f(&mut store);
    store.close();
    out
}

/// Whether a session's on-disk transcript (if any) can be opened. `Ok` when
/// there is nothing on disk yet — an empty history is then the truth, not a
/// degraded read. Lets `chat:open` tell "no history" apart from "history we
/// can't read" before serving a disk snapshot (the readers below degrade to
/// empty, which on their own would show a misleading "Start chatting").
///
/// # Errors
/// [`SessionOpenError`] when the transcript exists but cannot be opened.
pub fn probe_disk_transcript(data_dir: &Path, session_id: &str) -> Result<(), SessionOpenError> {
    let has_db = transcript_db_path(data_dir).exists();
    let has_legacy = data_dir.join("messages.jsonl").exists();
    if !has_db && !has_legacy {
        return Ok(());
    }
    let store =
        open_transcript_store(data_dir, session_id).map_err(|e| SessionOpenError(e.to_string()))?;
    store.close();
    Ok(())
}

/// Read a session's full transcript from disk (no live session).
pub fn read_transcript_from_data_dir(data_dir: &Path, session_id: &str) -> Vec<NormalizedEvent> {
    with_disk_store(data_dir, session_id, |s| s.read_all(), Vec::new())
}

/// Bounded tail-N turns page from disk (no live session).
pub fn read_tail_from_data_dir(
    data_dir: &Path,
    session_id: &str,
    n_turns: i64,
    max_bytes: usize,
) -> TranscriptPage {
    with_disk_store(
        data_dir,
        session_id,
        |s| s.tail(n_turns, max_bytes),
        TranscriptPage {
            events: Vec::new(),
            oldest_seq: None,
            has_more: false,
            turns_before: 0,
            payload_bytes: 0,
        },
    )
}

/// Keyset "load earlier" page from disk (no live session).
pub fn read_page_before_from_data_dir(
    data_dir: &Path,
    session_id: &str,
    before_seq: i64,
    limit: i64,
) -> TranscriptPage {
    with_disk_store(
        data_dir,
        session_id,
        |s| s.page_before(before_seq, limit),
        TranscriptPage {
            events: Vec::new(),
            oldest_seq: None,
            has_more: false,
            turns_before: 0,
            payload_bytes: 0,
        },
    )
}

/// Reconnect delta from disk (no live session).
pub fn read_since_from_data_dir(data_dir: &Path, session_id: &str, since_seq: i64) -> SincePage {
    with_disk_store(
        data_dir,
        session_id,
        |s| s.since(since_seq, None),
        SincePage {
            events: Vec::new(),
            next_seq: None,
            has_more: false,
            payload_bytes: 0,
        },
    )
}

/// Bounded last model + last real usage from disk (no live session).
pub fn read_meta_from_data_dir(data_dir: &Path, session_id: &str) -> TranscriptMeta {
    with_disk_store(
        data_dir,
        session_id,
        |s| s.last_meta(),
        TranscriptMeta::default(),
    )
}

/// Marker event appended to a replacement session's transcript at a reset/switch
/// join point (see the reset-keep-history-switch plan).
#[derive(Clone, Debug)]
pub struct SessionBreakMarker {
    pub kind: SessionBreakKind,
    pub from_provider: Option<String>,
    pub to_provider: Option<String>,
    /// CLI of the replacement session (the marker's `provider`).
    pub provider: NormalizedEventProvider,
    /// The handoff summary passed to the new agent (absent when no handoff).
    pub summary: Option<String>,
    /// How much history was carried (`summary`/`transcript`; absent for `none`,
    /// which appends no marker at all).
    pub carry_over: Option<CarryOver>,
    /// Display name of the mode being replaced.
    pub from_mode: Option<String>,
    /// Display name of the replacement mode.
    pub to_mode: Option<String>,
    /// Display name of the account being replaced (`None` = System login).
    pub from_account: Option<String>,
    /// Display name of the replacement account (`None` = System login).
    pub to_account: Option<String>,
    /// ISO8601 timestamp.
    pub ts: String,
}

/// Kinds carried across a reset/switch (plan Decision 1).
fn carried_kind(kind: NormalizedEventKind) -> bool {
    matches!(
        kind,
        NormalizedEventKind::User
            | NormalizedEventKind::Thinking
            | NormalizedEventKind::Text
            | NormalizedEventKind::ToolUse
            | NormalizedEventKind::ToolResult
            | NormalizedEventKind::Result
            | NormalizedEventKind::Error
            | NormalizedEventKind::Status
            | NormalizedEventKind::Plan
            | NormalizedEventKind::MessageGenerated
            | NormalizedEventKind::SessionBreak
    )
}

/// Copy a session's transcript rows across sessions (reset / switch keep-history).
///
/// Reads `old_dir`'s store and writes the carried rows plus a session-break
/// marker into `new_dir`'s store under `new_id`. Best-effort — returns 0 early
/// when the old dir holds neither a transcript DB nor a legacy `messages.jsonl`
/// (mirroring `with_disk_store`). Dropped kinds per plan Decision 1; carried
/// rows keep their `turn_id` but get `session_id` rewritten to `new_id` and
/// their `usage`/`model`/`agent_chat_id`/`log_seq` cleared. Rows of any turn in
/// `skip_turn_ids` (the handoff/instruction turn plus every turn THIS reset
/// withdrew into the editing hold) are dropped — the release turns those holds
/// into `cancelled` rows that would otherwise render struck-through. The marker
/// is appended last with `id = turn_id = "break-<new_id>"` and `text = summary`
/// (or the transcript instruction). Returns the number of rows written.
pub fn carry_session_transcript(
    old_dir: &Path,
    old_id: &str,
    new_dir: &Path,
    new_id: &str,
    marker: SessionBreakMarker,
    skip_turn_ids: &[String],
) -> usize {
    let has_db = transcript_db_path(old_dir).exists();
    let has_legacy = old_dir.join("messages.jsonl").exists();
    if !has_db && !has_legacy {
        return 0;
    }

    let (old, mut new) = match (
        open_transcript_store(old_dir, old_id),
        open_transcript_store(new_dir, new_id),
    ) {
        (Ok(old), Ok(new)) => (old, new),
        (Err(e), _) | (_, Err(e)) => {
            tracing::warn!(old_id, new_id, error = %e, "[json-agent] transcript carry skipped: open failed");
            return 0;
        }
    };
    let rows = old.read_all();
    old.close();

    let mut carried: Vec<NormalizedEvent> = Vec::new();
    for mut ev in rows {
        if ev
            .turn_id
            .as_deref()
            .is_some_and(|t| skip_turn_ids.iter().any(|s| s == t))
        {
            continue;
        }
        if !carried_kind(ev.kind) {
            continue;
        }
        ev.session_id = new_id.to_string();
        ev.usage = None;
        ev.model = None;
        ev.agent_chat_id = None;
        ev.log_seq = None;
        carried.push(ev);
    }

    let marker_ev = NormalizedEvent {
        id: format!("break-{new_id}"),
        session_id: new_id.to_string(),
        ts: marker.ts,
        provider: marker.provider,
        kind: NormalizedEventKind::SessionBreak,
        role: None,
        text: marker.summary,
        turn_id: Some(format!("break-{new_id}")),
        break_kind: Some(marker.kind),
        from_provider: marker.from_provider,
        to_provider: marker.to_provider,
        carry_over: marker.carry_over,
        from_mode: marker.from_mode,
        to_mode: marker.to_mode,
        from_account: marker.from_account,
        to_account: marker.to_account,
        ..Default::default()
    };
    carried.push(marker_ev);

    new.append_batch(&mut carried).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Convert `NormalizedEventProvider` to its snake_case string representation
/// (matching the wire format). Used for `SessionMeta.cli` and
/// `NormalizedEvent.provider` string comparisons.
pub(crate) fn provider_str(p: NormalizedEventProvider) -> String {
    match p {
        NormalizedEventProvider::Claude => "claude".to_string(),
        NormalizedEventProvider::Cursor => "cursor".to_string(),
        NormalizedEventProvider::Opencode => "opencode".to_string(),
        NormalizedEventProvider::Agy => "agy".to_string(),
        NormalizedEventProvider::Codex => "codex".to_string(),
        NormalizedEventProvider::Pi => "pi".to_string(),
        NormalizedEventProvider::Omp => "omp".to_string(),
        NormalizedEventProvider::Grok => "grok".to_string(),
    }
}

/// Current wall-clock milliseconds (for out-of-band burst gap check).
#[allow(dead_code)]
pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::meta::{build_meta_from_transcript, MetaOptions};
    use super::*;
    use crate::plugin::{
        AgentPlugin, ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult,
        PromptDelivery, ReadySignal, TurnContext, TurnInput,
    };

    struct NoopPlugin;

    impl AgentPlugin for NoopPlugin {
        fn name(&self) -> &str {
            "noop"
        }
        fn default_model(&self) -> &str {
            "noop-model"
        }
        fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
            "noop"
        }
        fn prompt_delivery(&self) -> PromptDelivery {
            PromptDelivery::Inline
        }
        fn get_launch_command(&self, _cfg: &LaunchConfig) -> Vec<String> {
            vec![]
        }
        fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
            BTreeMap::new()
        }
        fn get_ready_signal(&self) -> ReadySignal {
            ReadySignal {
                sentinel: None,
                fallback_ms: 0,
            }
        }
        fn compose_launch_prompt(&self, _input: ComposePromptInput) -> ComposePromptResult {
            ComposePromptResult::default()
        }
        fn default_channel(&self) -> vst_types::domain::Channel {
            vst_types::domain::Channel::Json
        }
        fn list_models(&self) -> crate::plugin::AsyncResult<ListModelsResult> {
            Box::pin(async { ListModelsResult::default() })
        }
        fn supports_json(&self) -> bool {
            true
        }
        fn run_turn(
            &self,
            _input: TurnInput,
            _ctx: TurnContext,
            _cancel: CancellationToken,
        ) -> tokio::sync::mpsc::UnboundedReceiver<NormalizedEvent> {
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            // Never emits — lets a test drive the queue/state without racing.
            std::mem::drop(tx);
            rx
        }
    }

    fn session() -> JsonAgentSession {
        let dir = tempfile::tempdir().unwrap();
        session_in(dir.path())
    }

    /// A session rooted at `home` (so a test can seed the data dir first).
    fn session_in(home: &std::path::Path) -> JsonAgentSession {
        session_with_plugin(home, Arc::new(NoopPlugin))
    }

    fn session_with_plugin(
        home: &std::path::Path,
        plugin: Arc<dyn AgentPlugin>,
    ) -> JsonAgentSession {
        let _home = crate::home::with_home(home.to_path_buf());
        let store_handle = vst_store::StoreHandle::open(home.join("test.db")).unwrap();
        let (tx, _rx) = tokio::sync::broadcast::channel(64);

        let session_rec = SessionRecord {
            id: "s1".into(),
            worktree_id: None,
            project_id: "p1".into(),
            is_main: false,
            sort_order: 0.0,
            r#type: vst_types::SessionType::Agent,
            mode_id: None,
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: "vst-s1".into(),
            use_tmux: true,
            channel: None,
            lifecycle: vst_types::SessionLifecycle {
                state: vst_types::LifecycleState::Working,
                reason: None,
                last_transition_at: "2026-01-01T00:00:00.000Z".into(),
            },
            transcript_ref: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: None,
            pinned_at: None,
            initial_prompt: None,
            draft_prompt: None,
            draft_config: None,
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            parent_session_id: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
        };
        let project_rec = ProjectRecord {
            id: "p1".into(),
            absolute_path: "/repos/p1".into(),
            prefix: "vs".into(),
            is_git: true,
            default_branch: Some("main".into()),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            direct_sessions: vec![],
            direct_session_seq: None,
            worktrees: vec![],
            next_worktree_num: None,
            lsp_enabled: None,
            open_files: vec![],
        };

        JsonAgentSession::new(JsonAgentSessionOptions {
            project: project_rec,
            worktree: None,
            session: session_rec,
            plugin,
            daemon_port: 0,
            cli: NormalizedEventProvider::Claude,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle,
            broadcaster: vst_types::Broadcaster(tx),
        })
    }

    /// Enqueuing while a turn is RUNNING must not clobber the running turn's
    /// real state (Thinking/Responding/Tool) to Queued. The queued item count
    /// is surfaced via `queue_depth`, which must reflect it independently.
    #[test]
    fn enqueue_while_running_preserves_turn_state_and_tracks_queue_depth() {
        let s = session();
        {
            let mut st = s.0.state.lock().unwrap();
            st.running = true;
            st.turn_state = TurnState::Thinking;
        }

        s.enqueue("msg while running".into(), vec![], None, None);

        let meta = s.get_meta();
        assert_eq!(
            meta.turn_state,
            TurnState::Thinking,
            "running turn_state must not be clobbered to Queued"
        );
        assert_eq!(meta.queue_depth, 1, "queued item must be counted");
    }

    /// A send to an idle session is dispatched at once, so no meta may list it as queued (the
    /// web UI drew a transient "Queued" row above the composer from that broadcast). The drain is
    /// `tokio::spawn`'d, so on a current-thread runtime nothing has popped the turn yet when we look.
    #[tokio::test]
    async fn enqueue_on_idle_session_never_broadcasts_the_turn_as_queued() {
        let s = session();
        let seen: Arc<std::sync::Mutex<Vec<SessionMeta>>> = Arc::default();
        let sink = seen.clone();
        let _guard = s
            .stream()
            .subscribe_meta(Box::new(move |m| sink.lock().unwrap().push(m.clone())));

        let res = s.enqueue("hello".into(), vec![], None, None);

        assert_eq!(res.queue_position, 0);
        let seen = seen.lock().unwrap();
        assert!(
            seen.iter()
                .all(|m| !m.queued_turn_ids.contains(&res.turn_id)),
            "an immediately dispatched turn must not be broadcast as queued: {:?}",
            seen.iter().map(|m| &m.queued_turn_ids).collect::<Vec<_>>()
        );
    }

    /// Counterpart: a send behind a running turn really waits, and is broadcast at once.
    #[test]
    fn enqueue_behind_running_turn_broadcasts_it_as_queued() {
        let s = session();
        s.0.state.lock().unwrap().running = true;
        let seen: Arc<std::sync::Mutex<Vec<SessionMeta>>> = Arc::default();
        let sink = seen.clone();
        let _guard = s
            .stream()
            .subscribe_meta(Box::new(move |m| sink.lock().unwrap().push(m.clone())));

        let res = s.enqueue("later".into(), vec![], None, None);

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "exactly one meta for the enqueue");
        assert_eq!(seen[0].queued_turn_ids, vec![res.turn_id.clone()]);
    }

    /// Enqueuing while NOT running must still set turn_state to Queued when the
    /// new turn lands behind already-queued work (regression guard — the fix
    /// must not break the existing correct not-running behaviour).
    #[tokio::test]
    async fn enqueue_while_not_running_still_sets_queued() {
        let s = session();
        // Simulate a non-empty queue with nothing running (e.g. mid-drain
        // between turns / after a hold), so the new turn lands at position > 0.
        {
            let mut st = s.0.state.lock().unwrap();
            st.running = false;
            st.queue.push_back(QueuedTurn {
                client_message_id: None,
                turn_id: "existing".into(),
                enqueue_order: 0,
                raw_message: "existing".into(),
                attachments: vec![],
                fork_from_chat_id: None,
                silent: false,
                mentions: vec![],
                review: None,
            });
        }

        s.enqueue("msg while idle".into(), vec![], None, None);

        let meta = s.get_meta();
        assert_eq!(
            meta.turn_state,
            TurnState::Queued,
            "not-running enqueue behind queued work must set Queued"
        );
        assert_eq!(meta.queue_depth, 2, "both queued items must be counted");
    }

    /// 1.T1 — enqueue() must NOT persist a `user` transcript event. The drain
    /// task is `tokio::spawn`'d by `kick_drain`, so in a current-thread
    /// `#[tokio::test]` it provably hasn't run yet when we read synchronously.
    #[tokio::test]
    async fn enqueue_does_not_persist_user_event() {
        let s = session();
        let res = s.enqueue("hello".into(), vec![], None, None);
        let events = s.read_transcript();
        assert!(
            events
                .iter()
                .all(|e| e.turn_id.as_deref() != Some(res.turn_id.as_str())),
            "no transcript event may exist for a queued-but-not-yet-run turn"
        );
    }

    /// 1.T5 — resubmit with `edited: true` mutates the stashed draft but emits
    /// NOTHING (Decision 2): no superseding `user` event, no persisted row.
    #[tokio::test]
    async fn resubmit_edited_does_not_emit() {
        let s = session();
        let res = s.enqueue("original".into(), vec![], None, None);
        let held = s.begin_edit_queued_turn(&res.turn_id);
        assert!(held.is_some(), "turn should be withdrawable into the hold");

        let ok = s.resubmit_queued_turn(&res.turn_id, "edited text".into(), vec![], vec![], true);
        assert!(ok, "resubmit should succeed");

        let events = s.read_transcript();
        assert!(
            events
                .iter()
                .all(|e| e.turn_id.as_deref() != Some(res.turn_id.as_str())),
            "editing a queued turn must not persist any transcript event"
        );

        let requeued = {
            let st = s.0.state.lock().unwrap();
            st.queue
                .iter()
                .find(|t| t.turn_id == res.turn_id)
                .map(|t| t.raw_message.clone())
        };
        assert_eq!(
            requeued.as_deref(),
            Some("edited text"),
            "requeued turn must carry the edited raw_message"
        );
    }

    /// 1.T6 — resubmit with `edited: false` does NOT mutate the draft and does
    /// NOT emit (regression): raw_message is unchanged, nothing persisted.
    #[tokio::test]
    async fn resubmit_unedited_does_not_mutate_or_emit() {
        let s = session();
        let res = s.enqueue("original".into(), vec![], None, None);
        let held = s.begin_edit_queued_turn(&res.turn_id);
        assert!(held.is_some(), "turn should be withdrawable into the hold");

        let ok = s.resubmit_queued_turn(&res.turn_id, "edited text".into(), vec![], vec![], false);
        assert!(ok, "resubmit should succeed");

        let events = s.read_transcript();
        assert!(
            events
                .iter()
                .all(|e| e.turn_id.as_deref() != Some(res.turn_id.as_str())),
            "unedited resubmit must not persist any transcript event"
        );

        let requeued = {
            let st = s.0.state.lock().unwrap();
            st.queue
                .iter()
                .find(|t| t.turn_id == res.turn_id)
                .map(|t| t.raw_message.clone())
        };
        assert_eq!(
            requeued.as_deref(),
            Some("original"),
            "unedited resubmit must leave raw_message untouched"
        );
    }

    /// 1.T7 — cancel_queued_turn persists EXACTLY ONE event for that turn
    /// (Decision 7): the `cancelled: true` row is now the only row, not the
    /// second of two.
    #[tokio::test]
    async fn cancel_queued_turn_still_persists_cancelled_event() {
        let s = session();
        let res = s.enqueue("hello".into(), vec![], None, None);

        let cancelled = s.cancel_queued_turn(&res.turn_id);
        assert!(cancelled, "cancel of a queued turn should succeed");

        let events: Vec<_> = s
            .read_transcript()
            .into_iter()
            .filter(|e| e.turn_id.as_deref() == Some(res.turn_id.as_str()))
            .collect();
        assert_eq!(events.len(), 1, "exactly one row for a cancelled turn");
        assert_eq!(
            events[0].cancelled,
            Some(true),
            "the single row must carry cancelled: true"
        );
    }

    /// 2.T1 — get_meta() reports queued_turns for every turn still in the live
    /// queue (Decision 3). No `.await` in between, so the spawned drain task
    /// provably hasn't run yet and both turns are still in `s.queue`.
    #[tokio::test]
    async fn get_meta_reports_queued_turns_from_queue() {
        let s = session();
        let a = s.enqueue("first".into(), vec![], None, None);
        let b = s.enqueue("second".into(), vec![], None, None);

        let queued = s.get_meta().queued_turns;
        assert_eq!(queued.len(), 2, "both queued turns must be reported");

        let by_id: std::collections::HashMap<String, String> = queued
            .iter()
            .map(|qt| (qt.turn_id.clone(), qt.message.clone()))
            .collect();
        assert_eq!(by_id.get(&a.turn_id).map(|s| s.as_str()), Some("first"));
        assert_eq!(by_id.get(&b.turn_id).map(|s| s.as_str()), Some("second"));
    }

    /// 2.T2 — get_meta() reports queued_turns for a turn withdrawn into the
    /// editing hold (Decision 3) — a held turn has no persisted transcript
    /// event post-fix, so its text must still be surfaced from `s.holds`.
    #[tokio::test]
    async fn get_meta_reports_queued_turns_from_holds() {
        let s = session();
        let res = s.enqueue("original".into(), vec![], None, None);
        let held = s.begin_edit_queued_turn(&res.turn_id);
        assert!(held.is_some(), "turn should be withdrawable into the hold");

        let queued = s.get_meta().queued_turns;
        assert_eq!(queued.len(), 1, "the held turn must still be reported");
        assert_eq!(queued[0].turn_id, res.turn_id);
        assert_eq!(queued[0].message, "original");
    }

    // Review turns (plan 04): split out to keep this file under the line limit.
    mod review_turns;
    // Accounts at the ACP spawn site (multi-account A2.T8).
    mod account_env_acp;
    // A native account hand-over keeps the first turn done (Decision 8).
    mod native_break_marker;
    // The idle reaper's skip conditions.
    mod idle_reaper;
    // Dev-sandbox held-row behaviour (`dev-keep-working`).
    mod dev_held;
    // Usage merge (reviewer findings 1-3).
    mod usage_merge;
}
