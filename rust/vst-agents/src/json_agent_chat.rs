//! JSON agent-chat turn orchestration — ports `services/jsonAgentChat.ts`.
//!
//! The single place that turns a session id + user message into an enqueued
//! turn: resolves mode → plugin, pins cwd (worktree or project), builds + writes
//! the first-turn system prompt, injects attachment paths, and enqueues.
//! Reused by REST chat endpoints, the WS `chat:open` bridge, and the
//! create-time turn-1 auto-enqueue.

use std::path::PathBuf;
use std::sync::Arc;

use vst_store::transcript::{AroundPage, SincePage, TranscriptMeta, TranscriptPage};
use vst_store::transcript_outline::{OutlineSummary, OutlineWindow};
use vst_store::transcript_search::{SearchError, SearchOutcome, SearchRequest};
use vst_store::StoreHandle;
use vst_types::domain::{
    Attachment, Channel, CliId, LifecycleState, Mention, NormalizedEventProvider,
    ScheduledFailedMeta, ScheduledMessageMeta, ScheduledPhase, ScheduledSentMeta, SessionHome,
    SessionLifecycle, SessionMeta, SessionRecord, WorktreeRecord,
};
use vst_types::events::{Broadcaster, ServerEvent};

use crate::json_agent_registry::JsonAgentRegistry;
use crate::json_agent_session::{
    self, get_or_create_json_agent_session,
    meta::{build_meta_from_store_meta, MetaOptions},
    probe_disk_transcript, read_meta_from_data_dir, read_page_before_from_data_dir,
    read_since_from_data_dir, read_tail_from_data_dir, read_transcript_from_data_dir,
    transcript_outline::{outline_summary_from_data_dir, outline_window_from_data_dir},
    transcript_search::{read_page_around_from_data_dir, search_from_data_dir},
    JsonAgentSession, JsonAgentSessionOptions,
};
use crate::paths::Paths;
use crate::plugin::AgentPlugin;
use crate::prompt_builder::{
    build_direct_prompt, build_prompt, build_vibe_prompt, resolve_self_name, wants_project_icon,
    BuildDirectPromptInput, BuildPromptInput,
};
use crate::registry::resolve_plugin;
use crate::util::now_iso_8601;

// ---------------------------------------------------------------------------
// Helpers: convert between CliId and NormalizedEventProvider
// (identical variant sets, no From impl in vst-types)
// ---------------------------------------------------------------------------

pub fn cli_id_to_provider(id: CliId) -> NormalizedEventProvider {
    match id {
        CliId::Claude => NormalizedEventProvider::Claude,
        CliId::Cursor => NormalizedEventProvider::Cursor,
        CliId::Opencode => NormalizedEventProvider::Opencode,
        CliId::Agy => NormalizedEventProvider::Agy,
        CliId::Codex => NormalizedEventProvider::Codex,
        CliId::Pi => NormalizedEventProvider::Pi,
        CliId::Omp => NormalizedEventProvider::Omp,
        CliId::Grok => NormalizedEventProvider::Grok,
    }
}

fn provider_to_cli_id(p: NormalizedEventProvider) -> CliId {
    match p {
        NormalizedEventProvider::Claude => CliId::Claude,
        NormalizedEventProvider::Cursor => CliId::Cursor,
        NormalizedEventProvider::Opencode => CliId::Opencode,
        NormalizedEventProvider::Agy => CliId::Agy,
        NormalizedEventProvider::Codex => CliId::Codex,
        NormalizedEventProvider::Pi => CliId::Pi,
        NormalizedEventProvider::Omp => CliId::Omp,
        NormalizedEventProvider::Grok => CliId::Grok,
    }
}

// ---------------------------------------------------------------------------
// Context types
// ---------------------------------------------------------------------------

/// Resolved project + worktree + session for a JSON-channel session.
#[derive(Clone, Debug)]
pub struct JsonSessionContext {
    pub home: SessionHome,
    /// `None` for direct (no-worktree) sessions and Vibe chats.
    pub worktree: Option<WorktreeRecord>,
    pub session: SessionRecord,
}

/// Resolved mode fields for a session.
#[derive(Clone, Debug)]
pub struct ResolvedMode {
    pub cli: NormalizedEventProvider,
    pub model: Option<String>,
    pub mode_id: Option<String>,
    pub mode_name: Option<String>,
    pub context: Option<String>,
    /// True when the mode was deleted and this is a best-effort fallback.
    pub is_fallback: bool,
}

// ---------------------------------------------------------------------------
// Find context
// ---------------------------------------------------------------------------

/// Locate a session (worktree, direct, or Vibe chat) across all homes in the store.
pub async fn find_json_session_context(
    store: &StoreHandle,
    session_id: &str,
) -> Option<JsonSessionContext> {
    let (home, session) = store.find_session(session_id).await?;
    let worktree = match &home {
        SessionHome::Project(project) => session
            .worktree_id
            .as_deref()
            .and_then(|wid| project.worktrees.iter().find(|w| w.id == wid))
            .cloned(),
        SessionHome::Vibe(_) => None,
    };
    Some(JsonSessionContext {
        home,
        worktree,
        session,
    })
}

/// Absolute per-session data dir (holds the transcript store + system prompt).
pub fn session_data_dir_for(ctx: &JsonSessionContext) -> PathBuf {
    Paths::default().home_session_data_dir(
        &ctx.home.home_id(),
        ctx.worktree.as_ref().map(|w| w.id.as_str()),
        &ctx.session.id,
    )
}

// ---------------------------------------------------------------------------
// Mode resolution
// ---------------------------------------------------------------------------

use crate::agent_setup::{load_modes, resolve_agent_setup};

/// Resolve a session's setup (cli/model/instructions) via `resolve_agent_setup`.
/// Missing modes fall back rather than error (mode deletion is allowed).
async fn resolve_mode(
    session: &SessionRecord,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> Result<ResolvedMode, String> {
    if session.mode_id.is_none() && session.cli.is_none() {
        return Err("Session has no mode or cli; JSON chat requires an agent setup".to_string());
    }

    let modes = load_modes()
        .await
        .map_err(|e| format!("Couldn't read modes.json: {e}"))?;
    let live = registry.get(session.id.as_str());
    let live_cli = live.as_ref().map(|a| provider_to_cli_id(a.get_cli()));
    let setup = resolve_agent_setup(session, &modes, live_cli);
    let is_fallback = session.mode_id.is_some() && setup.mode.is_none();
    if is_fallback {
        eprintln!(
            "[json-chat] mode '{}' not found for session {} — falling back to {:?}",
            session.mode_id.as_deref().unwrap_or_default(),
            session.id,
            setup.cli
        );
    }
    let live_mode_id = live.as_ref().and_then(|a| a.get_mode_id());
    let live_mode_name = live.as_ref().and_then(|a| a.get_mode_name());
    let (mode_id, mode_name) = match &setup.mode {
        Some(m) => (Some(m.id.clone()), Some(m.name.clone())),
        None if session.mode_id.is_some() => (
            live_mode_id.or_else(|| session.mode_id.clone()),
            live_mode_name,
        ),
        None => (None, None),
    };
    let mode_model = setup
        .mode
        .as_ref()
        .filter(|m| m.cli == setup.cli)
        .and_then(|m| m.model.clone());
    Ok(ResolvedMode {
        cli: cli_id_to_provider(setup.cli),
        model: mode_model,
        mode_id,
        mode_name,
        context: setup.instructions,
        is_fallback,
    })
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

/// Build the layered system prompt. Always passes `rich_chat: true` (Decision 3).
pub(crate) fn build_system_prompt(ctx: &JsonSessionContext, mode: &ResolvedMode) -> String {
    match &ctx.home {
        SessionHome::Project(project) => {
            if let Some(worktree) = &ctx.worktree {
                build_prompt(&BuildPromptInput {
                    project: project.clone(),
                    worktree: worktree.clone(),
                    dir: ctx.session.dir.clone(),
                    mode_context: mode.context.clone(),
                    user_prompt: None,
                    rich_chat: true,
                    self_name: resolve_self_name(&ctx.session, Some(worktree)),
                    project_icon: wants_project_icon(&ctx.session, project),
                })
                .system_prompt
            } else {
                build_direct_prompt(&BuildDirectPromptInput {
                    project: project.clone(),
                    dir: ctx.session.dir.clone(),
                    mode_context: mode.context.clone(),
                    user_prompt: None,
                    rich_chat: true,
                    self_name: resolve_self_name(&ctx.session, None),
                    project_icon: wants_project_icon(&ctx.session, project),
                })
                .system_prompt
            }
        }
        SessionHome::Vibe(vibe) => {
            build_vibe_prompt(&crate::prompt_builder::BuildVibePromptInput {
                vibe: vibe.clone(),
                data_vibes_root: crate::paths::Paths::default().vst_home().join("vibes"),
                mode_context: mode.context.clone(),
                user_prompt: None,
                rich_chat: true,
            })
            .system_prompt
        }
    }
}

/// Test-only export of `build_system_prompt` (mirrors `_buildSystemPromptForTest`).
pub fn build_system_prompt_for_test(ctx: &JsonSessionContext, mode: &ResolvedMode) -> String {
    build_system_prompt(ctx, mode)
}

// ---------------------------------------------------------------------------
// Resolve agent
// ---------------------------------------------------------------------------

/// Resolved agent + context returned by `resolve_json_agent`.
pub struct ResolvedJsonAgent {
    pub agent: JsonAgentSession,
    pub ctx: JsonSessionContext,
    pub mode: ResolvedMode,
}

/// Errors from `resolve_json_agent`.
#[derive(Debug)]
pub enum ResolveJsonAgentError {
    NotFound {
        session_id: String,
    },
    NotJson {
        session_id: String,
    },
    ModeError(String),
    /// The session's transcript store could not be opened (e.g. a disk I/O
    /// error while its data dir is being deleted). Transient: nothing was
    /// registered, so a later resolve retries.
    StoreOpen(String),
}

/// Resolve (or lazily create + register) the `JsonAgentSession`.
/// Does NOT spawn anything — the process only starts when a turn is enqueued.
pub async fn resolve_json_agent(
    session_id: &str,
    daemon_port: u16,
    store: &StoreHandle,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    broadcaster: Broadcaster,
) -> Result<ResolvedJsonAgent, ResolveJsonAgentError> {
    let ctx = find_json_session_context(store, session_id)
        .await
        .ok_or_else(|| ResolveJsonAgentError::NotFound {
            session_id: session_id.to_string(),
        })?;

    if ctx.session.channel != Some(Channel::Json) {
        return Err(ResolveJsonAgentError::NotJson {
            session_id: session_id.to_string(),
        });
    }

    let mode = resolve_mode(&ctx.session, registry)
        .await
        .map_err(ResolveJsonAgentError::ModeError)?;

    let plugin: Arc<dyn AgentPlugin> = Arc::from(resolve_plugin(provider_to_cli_id(mode.cli)));
    let seed_model = ctx
        .session
        .model_override
        .clone()
        .or_else(|| mode.model.clone());

    let existed = registry.get(session_id).is_some();
    let agent = get_or_create_json_agent_session(
        registry,
        JsonAgentSessionOptions {
            home: ctx.home.clone(),
            worktree: ctx.worktree.clone(),
            session: ctx.session.clone(),
            plugin,
            daemon_port,
            cli: mode.cli,
            model: seed_model,
            mode_id: mode.mode_id.clone(),
            mode_name: mode.mode_name.clone(),
            store_handle: store.clone(),
            broadcaster,
        },
    )
    .map_err(|e| ResolveJsonAgentError::StoreOpen(e.0))?;

    // A delete can land between the context read above and the lazy create
    // (`resolve_mode` awaits): its `registry.remove` found nothing to remove, so
    // the instance we just built would outlive its session. Re-check and undo.
    if !existed && find_json_session_context(store, session_id).await.is_none() {
        if let Some(stale) = registry.remove(session_id) {
            stale.release().await;
        }
        return Err(ResolveJsonAgentError::NotFound {
            session_id: session_id.to_string(),
        });
    }

    Ok(ResolvedJsonAgent { agent, ctx, mode })
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

/// Return type from `enqueue_chat_turn`.
#[derive(Debug)]
pub struct EnqueueChatResult {
    pub turn_id: String,
    pub queue_position: usize,
    pub delivery: Option<EnqueueDelivery>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueDelivery {
    Queued,
    Steered,
}

/// Options for `enqueue_chat_turn`.
pub struct EnqueueChatTurnOpts {
    pub session_id: String,
    pub message: String,
    pub attachments: Vec<Attachment>,
    pub mentions: Vec<Mention>,
    pub daemon_port: u16,
    /// `Some(false)` skips steering and always enqueues FIFO.
    pub steer: Option<bool>,
    /// "Enter is send now": steer when eligible, else interrupt the active turn
    /// and run this turn immediately. Ignored (forced FIFO) when `steer` is
    /// `Some(false)`, `silent` is true, or `review` is present.
    pub send_now: bool,
    /// Persist the turn's `user` row silent (the agent still gets it).
    pub silent: bool,
    /// Pre-minted turn id (a review hold records it before the turn exists).
    pub turn_id: Option<String>,
    /// Review comments riding this turn: forces a plain FIFO enqueue (a steer
    /// would drop them) regardless of `steer`.
    pub review: Option<json_agent_session::ReviewTurn>,
    /// Echoed on the turn's `user` row and `queuedTurns[]`.
    pub client_message_id: Option<String>,
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
}

/// Enqueue a user turn on a session's JSON agent.
pub async fn enqueue_chat_turn(
    opts: EnqueueChatTurnOpts,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> Result<EnqueueChatResult, ResolveJsonAgentError> {
    let resolved = resolve_json_agent(
        &opts.session_id,
        opts.daemon_port,
        &opts.store,
        registry,
        opts.broadcaster,
    )
    .await?;

    let ResolvedJsonAgent { agent, ctx, mode } = resolved;

    let system_prompt = if agent.is_first_turn_pending() {
        Some(build_system_prompt(&ctx, &mode))
    } else {
        None
    };

    // `message` stays RAW wire-form: attachments are injected once, at run
    // time in the drain (Decision 5 / A1), so stored/queued/edited text never
    // carries the `[Attached files:]` header.
    let message = opts.message;

    let result = if opts.steer == Some(false) || opts.silent || opts.review.is_some() {
        let r = agent.enqueue_full(json_agent_session::queue::EnqueueSpec {
            message,
            attachments: opts.attachments,
            mentions: opts.mentions,
            system_prompt,
            fork_from_chat_id: None,
            silent: opts.silent,
            turn_id: opts.turn_id,
            review: opts.review,
            client_message_id: opts.client_message_id,
        });
        EnqueueChatResult {
            turn_id: r.turn_id,
            queue_position: r.queue_position,
            delivery: Some(EnqueueDelivery::Queued),
        }
    } else {
        let spec = json_agent_session::queue::SubmitSpec {
            message,
            attachments: opts.attachments,
            mentions: opts.mentions,
            system_prompt,
            fork_from_chat_id: None,
            client_message_id: opts.client_message_id,
        };
        let r = if opts.send_now {
            agent.submit_send_now(spec).await
        } else {
            agent.submit_full(spec).await
        };
        EnqueueChatResult {
            turn_id: r.turn_id,
            queue_position: r.queue_position,
            delivery: Some(match r.delivery {
                json_agent_session::queue::SubmitDelivery::Queued => EnqueueDelivery::Queued,
                json_agent_session::queue::SubmitDelivery::Steered => EnqueueDelivery::Steered,
            }),
        }
    };

    Ok(result)
}

// ---------------------------------------------------------------------------
// Auto-enqueue turn 1 at create time
// ---------------------------------------------------------------------------

/// `reason` on the `waiting_for_human` transition of a prompt-less json session.
pub const READY_REASON: &str = "ready";
/// `working` while the daemon-started subagent-notice turn runs.
pub const SUBAGENT_NOTICE_REASON: &str = "subagent-notice";
/// `working` while the agent produces output with no prompt in flight
/// (adapter-driven autonomous cycle / background-work output).
pub const BACKGROUND_REASON: &str = "background";
/// `working` like [`BACKGROUND_REASON`], but the turn's visible
/// `waiting_for_human(None)` has not been announced yet. Persisted so a daemon
/// restart can still settle it to `waiting_for_human(None)` (the parent's
/// subagent-notify wake) instead of the silent `background-settled`.
pub const BACKGROUND_TURN_ENDED_REASON: &str = "background-turn-ended";
/// `waiting_for_human` written when a background window goes quiet.
pub const BACKGROUND_SETTLED_REASON: &str = "background-settled";
/// `waiting_for_human` written when a Terminal Ask agent shows an approval prompt.
pub const APPROVAL_REASON: &str = "approval";

/// Reasons whose lifecycle transitions are invisible to the subagent-notify
/// listener (a `ready`/`background*`/`approval` transition is not "a subagent finished").
/// `subagent-notice` is deliberately NOT silent.
pub fn is_silent_state_reason(reason: &str) -> bool {
    matches!(
        reason,
        READY_REASON
            | BACKGROUND_REASON
            | BACKGROUND_TURN_ENDED_REASON
            | BACKGROUND_SETTLED_REASON
            | APPROVAL_REASON
    )
}

/// Options for `start_json_create_turn`.
pub struct StartJsonCreateTurnOpts {
    pub session_id: String,
    pub prompt: Option<String>,
    /// Persist turn 1's `user` row silent (carried summary / instruction).
    pub silent: bool,
    pub daemon_port: u16,
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    /// Review comments held for turn 1 (draft promotion): the prompt may then be
    /// empty. Any early exit or enqueue failure restores the hold.
    pub review: Option<crate::json_agent_session::ReviewTurn>,
    /// The id turn 1's user row will carry (the hold's boot-reconcile key).
    pub turn_id: Option<String>,
}

/// Auto-enqueue the create-dialog prompt as turn 1 (Decision 8 / CUJ 1).
pub async fn start_json_create_turn(
    opts: StartJsonCreateTurnOpts,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) {
    let hold_id = opts.review.as_ref().map(|r| r.hold_id.clone());
    let restore = |reason: vst_types::review::RestoreReason| {
        let port = registry.review_port();
        let hold = hold_id.clone();
        async move {
            if let (Some(port), Some(hold)) = (port, hold) {
                port.restore_hold(&hold, reason).await;
            }
        }
    };
    let prompt = match opts
        .prompt
        .as_deref()
        .filter(|p| !p.trim().is_empty())
        .map(str::to_string)
        .or_else(|| opts.review.as_ref().map(|_| String::new()))
    {
        Some(p) => p,
        None => {
            // No turn 1 (e.g. a plain reset of a Rich Chat agent): nothing will
            // ever move the session off `not_started`, and the UI shows a
            // "Starting…" placeholder with no composer for that state — the
            // agent would be stuck forever. Mark it ready for the user's first
            // message instead.
            if let Some(ctx) = find_json_session_context(&opts.store, &opts.session_id).await {
                if ctx.session.lifecycle.state == LifecycleState::NotStarted {
                    // reason "ready": a never-prompted session being idle is not
                    // "a subagent finished" — the subagent-notify listener skips it
                    // so a reset/prompt-less child doesn't wake its parent.
                    let lifecycle = SessionLifecycle {
                        state: LifecycleState::WaitingForHuman,
                        reason: Some(READY_REASON.to_string()),
                        last_transition_at: now_iso_8601(),
                    };
                    let _ = opts
                        .store
                        .update_session_lifecycle(&ctx.session.home, &ctx.session.id, lifecycle)
                        .await;
                    opts.broadcaster.send(ServerEvent::SessionState {
                        session_id: ctx.session.id.clone(),
                        state: LifecycleState::WaitingForHuman,
                        reason: Some(READY_REASON.to_string()),
                    });
                }
            }
            return;
        }
    };

    // Guard: skip if the session was already marked done.
    let pre_ctx = find_json_session_context(&opts.store, &opts.session_id).await;
    let done = pre_ctx
        .as_ref()
        .map_or(true, |c| c.session.lifecycle.state == LifecycleState::Done);
    if done {
        restore(vst_types::review::RestoreReason::SessionRemoved).await;
        return;
    }

    let res = enqueue_chat_turn(
        EnqueueChatTurnOpts {
            client_message_id: None,
            session_id: opts.session_id.clone(),
            message: prompt,
            attachments: vec![],
            mentions: vec![],
            daemon_port: opts.daemon_port,
            // A review turn never steers (R70); turn 1 has nothing to steer anyway.
            steer: opts.review.as_ref().map(|_| false),
            send_now: false,
            silent: opts.silent,
            turn_id: opts.turn_id.clone(),
            review: opts.review.clone(),
            store: opts.store.clone(),
            broadcaster: opts.broadcaster.clone(),
        },
        registry,
    )
    .await;

    if let Err(e) = res {
        eprintln!(
            "[json-chat] turn-1 auto-enqueue failed for {}: {:?}",
            opts.session_id, e
        );
        restore(vst_types::review::RestoreReason::SendFailed).await;
        return;
    }

    // Persist lifecycle → working, through the session's single writer (skipped
    // if the turn already finished).
    if let Some(agent) = registry.get(&opts.session_id) {
        agent.write_working_for_human_turn().await;
    }
}

// ---------------------------------------------------------------------------
// Transcript / meta read helpers
// ---------------------------------------------------------------------------

/// Full transcript for a session (live if registered, else disk).
pub fn read_session_transcript(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> Vec<vst_types::domain::NormalizedEvent> {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.read_transcript();
    }
    read_transcript_from_data_dir(&session_data_dir_for(ctx), &ctx.session.id)
}

/// Bounded tail-N turns + cursor, narrowed by a byte budget.
/// Whether this session's history can be read: always `Ok` for a live
/// (registered) session; otherwise probes the on-disk transcript. `chat:open`
/// calls this before a disk snapshot so an unreadable store answers with an
/// error instead of an empty replay.
///
/// # Errors
/// The transcript exists on disk but cannot be opened (message only).
pub fn check_session_history_readable(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> Result<(), String> {
    if registry.get(&ctx.session.id).is_some() {
        return Ok(());
    }
    probe_disk_transcript(&session_data_dir_for(ctx), &ctx.session.id).map_err(|e| e.0)
}

pub fn read_session_tail(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    n_turns: i64,
    max_bytes: usize,
) -> TranscriptPage {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.tail(n_turns, max_bytes);
    }
    read_tail_from_data_dir(
        &session_data_dir_for(ctx),
        &ctx.session.id,
        n_turns,
        max_bytes,
    )
}

/// Keyset "load earlier" page.
pub fn read_session_page_before(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    before_seq: i64,
    limit: i64,
) -> TranscriptPage {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.page_before(before_seq, limit);
    }
    read_page_before_from_data_dir(
        &session_data_dir_for(ctx),
        &ctx.session.id,
        before_seq,
        limit,
    )
}

/// Reconnect delta — bounded forward page of events newer than `since_seq`.
pub fn read_session_since(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    since_seq: i64,
) -> SincePage {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.since(since_seq, None);
    }
    read_since_from_data_dir(&session_data_dir_for(ctx), &ctx.session.id, since_seq)
}

/// Search a session's transcript (live or disk).
pub fn search_session_transcript(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    req: &SearchRequest,
) -> Result<SearchOutcome, SearchError> {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.search_transcript(req);
    }
    search_from_data_dir(&session_data_dir_for(ctx), &ctx.session.id, req)
}

/// Bounded window around `around_seq` (live or disk).
pub fn read_session_page_around(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    around_seq: i64,
    n_turns: i64,
    max_bytes: usize,
) -> rusqlite::Result<AroundPage> {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.page_around(around_seq, n_turns, max_bytes);
    }
    read_page_around_from_data_dir(
        &session_data_dir_for(ctx),
        &ctx.session.id,
        around_seq,
        n_turns,
        max_bytes,
    )
}

/// The whole-chat outline summary: the live session's store, or the store on disk.
/// `None` when the session's outline is unavailable.
pub fn read_session_outline_summary(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> rusqlite::Result<Option<OutlineSummary>> {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.outline_summary();
    }
    outline_summary_from_data_dir(&session_data_dir_for(ctx), &ctx.session.id)
}

/// One whole-chat outline window from turn index `from`: the live session's
/// store, or the store on disk. `None` when the session's outline is unavailable.
pub fn read_session_outline_window(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    from: i64,
    limit: usize,
) -> rusqlite::Result<Option<OutlineWindow>> {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.outline_window(from, limit);
    }
    outline_window_from_data_dir(&session_data_dir_for(ctx), &ctx.session.id, from, limit)
}

/// Rebuild a session's meta with the store-backed scheduled-send fields filled
/// in. `scheduled_sends` is ALWAYS `Some` (an empty list when nothing is
/// pending): the client treats `None` as "this event doesn't carry the field,
/// keep what you have", so an empty `Some([])` is the only way to clear the
/// tray after the last pending message fires or is cancelled.
pub async fn read_session_meta_with_schedule(
    store: &StoreHandle,
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> SessionMeta {
    let mut meta = read_session_meta(ctx, registry).await;
    apply_schedule_state(store, &ctx.session.id, &mut meta).await;
    meta
}

/// The store-backed scheduled-send state of a session — each list authoritative
/// (empty = nothing; a client treats an absent field as "keep what you have").
pub struct ScheduleState {
    pub sends: Vec<ScheduledMessageMeta>,
    pub failed: Vec<ScheduledFailedMeta>,
    pub turn_ids: Vec<String>,
    /// Terminal rows pasted in the last 10 minutes (at most 3).
    pub sent: Vec<ScheduledSentMeta>,
}

pub async fn read_schedule_state(store: &StoreHandle, session_id: &str) -> ScheduleState {
    // One transaction, so pending / failed / sent can't be a mixed snapshot.
    let snap = store
        .read_schedule_snapshot(session_id)
        .await
        .unwrap_or_else(|_| vst_store::ScheduleSnapshot {
            pending: vec![],
            failed: vec![],
            sent_turn_ids: vec![],
            pasted: vec![],
        });
    ScheduleState {
        sends: snap
            .pending
            .into_iter()
            .map(|r| ScheduledMessageMeta {
                attachments: parse_attachments_json(r.attachments.as_deref()),
                phase: Some(match r.delivery_phase.as_deref() {
                    Some("waiting") => ScheduledPhase::Waiting,
                    Some("pasting") => ScheduledPhase::Pasting,
                    _ => ScheduledPhase::Scheduled,
                }),
                comment_count: r
                    .comments_snapshot
                    .as_deref()
                    .and_then(vst_types::review::snapshot_meta)
                    .map(|m| m.count),
                channel: r.channel,
                origin: r.origin,
                id: r.id,
                message: r.message,
                fire_at: r.fire_at,
            })
            .collect(),
        failed: snap
            .failed
            .into_iter()
            .map(|r| ScheduledFailedMeta {
                attachments: parse_attachments_json(r.attachments.as_deref()),
                comment_count: r
                    .comments_snapshot
                    .as_deref()
                    .and_then(vst_types::review::snapshot_meta)
                    .map(|m| m.count),
                id: r.id,
                message: r.message,
                fire_at: r.fire_at,
                failure_reason: r
                    .failure_reason
                    .unwrap_or_else(|| "Delivery failed".to_string()),
                failure_kind: r.failure_kind,
                channel: r.channel,
                origin: r.origin,
            })
            .collect(),
        turn_ids: snap.sent_turn_ids,
        sent: snap
            .pasted
            .into_iter()
            .filter_map(|r| {
                Some(ScheduledSentMeta {
                    sent_at: r.sent_at?,
                    id: r.id,
                    message: r.message,
                    fire_at: r.fire_at,
                    channel: r.channel,
                    origin: r.origin,
                })
            })
            .collect(),
    }
}

/// Fill the store-backed scheduled-send fields of `meta`. Live agent meta never
/// carries them, so any path that hands a client a FRESH full snapshot —
/// `chat:open`, `GET /meta` — must apply this. (Schedule *changes* go out as
/// the slim `session:scheduled` event instead; see `broadcast_scheduled_meta`.)
pub async fn apply_schedule_state(store: &StoreHandle, session_id: &str, meta: &mut SessionMeta) {
    let st = read_schedule_state(store, session_id).await;
    meta.scheduled_sends = Some(st.sends);
    meta.scheduled_failed = Some(st.failed);
    meta.scheduled_turn_ids = Some(st.turn_ids);
}

fn parse_attachments_json(json: Option<&str>) -> Option<Vec<Attachment>> {
    json.and_then(|s| serde_json::from_str::<Vec<Attachment>>(s).ok())
}

/// A scheduled row's still-`held` comments snapshot, if it has one. `Err` when a
/// snapshot is present but unreadable: the row must then fail visibly instead of
/// going out as plain text without its comments.
fn held_payload(
    row: &vst_types::rest::sessions::ScheduledMessageRow,
) -> Result<Option<vst_types::review::ScheduledReviewPayload>, String> {
    use vst_types::review::{PayloadState, ScheduledReviewPayload};
    let Some(raw) = row.comments_snapshot.as_deref() else {
        return Ok(None);
    };
    match ScheduledReviewPayload::parse_checked(raw) {
        Ok((payload, degraded)) => {
            if degraded {
                tracing::warn!(row_id = %row.id, "commentsSnapshot parsed with fallbacks");
            }
            Ok(
                (payload.state == PayloadState::Held && !payload.comments.is_empty())
                    .then_some(payload),
            )
        }
        Err(e) => {
            tracing::warn!(row_id = %row.id, "commentsSnapshot unreadable: {e}");
            Err("The attached comments could not be read; the message was not sent.".to_string())
        }
    }
}

/// Restores an adopted hold if the delivery that owns it is dropped before it
/// finishes (the callers wrap the whole delivery in a timeout, which drops the
/// future mid-flight and would otherwise strand the comments until the next
/// boot). [`Self::disarm`] once the delivery returned: its own result handling
/// settles the hold from there.
#[doc(hidden)]
pub struct AdoptedHoldGuard {
    port: std::sync::Arc<dyn vst_types::review::ReviewPort>,
    hold_id: String,
    armed: bool,
}

impl AdoptedHoldGuard {
    #[doc(hidden)]
    pub fn new(port: std::sync::Arc<dyn vst_types::review::ReviewPort>, hold_id: String) -> Self {
        Self {
            port,
            hold_id,
            armed: true,
        }
    }

    #[doc(hidden)]
    pub fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for AdoptedHoldGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            tracing::warn!("[vst] adopted hold dropped outside a runtime; left for boot reconcile");
            return;
        };
        let (port, hold_id) = (self.port.clone(), self.hold_id.clone());
        handle.spawn(async move {
            port.restore_hold(&hold_id, vst_types::review::RestoreReason::ScheduleFailed)
                .await;
        });
    }
}

/// Deliver a claimed scheduled message exactly as if the user had pressed
/// Send on freshly typed text: `submit()` steers a running turn when it can
/// and otherwise queues, and the session is marked working. Returns a
/// human-readable reason on failure (shown to the user with Retry / Dismiss).
///
/// A row carrying review comments (`commentsSnapshot`, state `held`) is adopted
/// into a turn hold and queued (never steered) with its review. Every failure
/// before the adopt restores the snapshot once (`schedule_failed`, the payload
/// flips `restored` in the same transaction); a failure after it restores the
/// hold instead. An `origin = 'immediate'` row is never delivered here (it is a
/// Terminal send; a json fire of it is a bug): it fails and restores.
pub async fn deliver_scheduled_message(
    row: &vst_types::rest::sessions::ScheduledMessageRow,
    daemon_port: u16,
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> Result<EnqueueChatResult, String> {
    use vst_types::review::RestoreReason;
    let Some(payload) = held_payload(row)? else {
        return deliver_plain(row, daemon_port, store, broadcaster, registry, None).await;
    };
    let scope = vst_types::artifacts::ScopeKey {
        scope_kind: payload.scope_kind,
        scope_id: payload.scope_id.clone(),
    };
    let record = vst_types::review::ReviewRecord {
        name: payload.name,
        comments: payload.comments,
    };
    let Some(port) = registry.review_port() else {
        return Err("Review comments are unavailable in this daemon.".to_string());
    };
    let restore_snapshot = |reason: RestoreReason| {
        port.restore_snapshot(Some(&row.id), record.clone(), scope.clone(), reason)
    };

    if row.origin.as_deref() == Some("immediate") {
        restore_snapshot(RestoreReason::ScheduleFailed).await;
        return Err("A Terminal send cannot be delivered to a Rich Chat agent.".to_string());
    }
    // Pre-flight, so a missing / archived / non-json session fails BEFORE the adopt.
    if let Err(reason) = check_deliverable(store, &row.session_id).await {
        restore_snapshot(RestoreReason::ScheduleFailed).await;
        return Err(reason);
    }
    let turn_id = crate::util::new_uuid_v4();
    let hold = match port
        .adopt_snapshot(&row.id, record, scope, &row.session_id, &turn_id)
        .await
    {
        Ok(h) => h,
        Err(_) => {
            // No longer `held`: another path already restored or delivered it.
            return Err("The attached comments are no longer available.".to_string());
        }
    };
    let hold_id = hold.hold_id.clone();
    let review = json_agent_session::ReviewTurn {
        hold_id: hold.hold_id,
        record: hold.record,
    };
    // A caller's timeout drops this future between the adopt and the enqueue:
    // the guard then puts the comments back instead of stranding them.
    let mut guard = AdoptedHoldGuard::new(port.clone(), hold_id.clone());
    let res = deliver_plain(
        row,
        daemon_port,
        store,
        broadcaster,
        registry,
        Some((turn_id, review)),
    )
    .await;
    guard.disarm();
    if res.is_err() {
        port.restore_hold(&hold_id, RestoreReason::ScheduleFailed)
            .await;
    }
    res
}

/// The checks of `deliver_plain` that can fail before anything is enqueued.
async fn check_deliverable(store: &StoreHandle, session_id: &str) -> Result<(), String> {
    let ctx = find_json_session_context(store, session_id)
        .await
        .ok_or_else(|| "The session no longer exists.".to_string())?;
    if ctx.session.archived_at.is_some() {
        return Err("The session was archived before this message was due.".to_string());
    }
    if ctx.session.channel != Some(Channel::Json) {
        return Err("The session is no longer a Rich Chat session.".to_string());
    }
    Ok(())
}

async fn deliver_plain(
    row: &vst_types::rest::sessions::ScheduledMessageRow,
    daemon_port: u16,
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    registry: &JsonAgentRegistry<JsonAgentSession>,
    review: Option<(String, json_agent_session::ReviewTurn)>,
) -> Result<EnqueueChatResult, String> {
    let ctx = find_json_session_context(store, &row.session_id)
        .await
        .ok_or_else(|| "The session no longer exists.".to_string())?;
    if ctx.session.archived_at.is_some() {
        return Err("The session was archived before this message was due.".to_string());
    }
    let (turn_id, review) = match review {
        Some((t, r)) => (Some(t), Some(r)),
        None => (None, None),
    };
    let result = enqueue_chat_turn(
        EnqueueChatTurnOpts {
            client_message_id: None,
            session_id: row.session_id.clone(),
            message: row.message.clone(),
            attachments: parse_attachments_json(row.attachments.as_deref()).unwrap_or_default(),
            mentions: vec![],
            daemon_port,
            steer: Some(true),
            send_now: false,
            silent: false,
            turn_id,
            review,
            store: store.clone(),
            broadcaster: broadcaster.clone(),
        },
        registry,
    )
    .await
    .map_err(|e| match e {
        ResolveJsonAgentError::NotFound { .. } => "The session no longer exists.".to_string(),
        ResolveJsonAgentError::NotJson { .. } => {
            "The session is no longer a Rich Chat session.".to_string()
        }
        ResolveJsonAgentError::ModeError(m) => format!("The agent could not be started: {m}"),
        ResolveJsonAgentError::StoreOpen(m) => {
            format!("The chat history could not be opened: {m}")
        }
    })?;
    if let Some(agent) = registry.get(&row.session_id) {
        agent.write_working_for_human_turn().await;
    }
    Ok(result)
}

/// Tell every client a session's scheduled-send state changed. Sends only the
/// scheduled fields (never a full `SessionMeta`): a turn-state snapshot taken
/// here could land after a fresher live `session:meta` and overwrite it.
pub async fn broadcast_scheduled_meta(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    session_id: &str,
) {
    let st = read_schedule_state(store, session_id).await;
    broadcaster.send(ServerEvent::SessionScheduledChanged {
        session_id: session_id.to_string(),
        scheduled_sends: st.sends,
        scheduled_failed: st.failed,
        scheduled_turn_ids: st.turn_ids,
        scheduled_sent: Some(st.sent),
    });
}

/// Latest meta for a session (live if registered, else rebuilt from transcript).
pub async fn read_session_meta(
    ctx: &JsonSessionContext,
    registry: &JsonAgentRegistry<JsonAgentSession>,
) -> SessionMeta {
    if let Some(live) = registry.get(&ctx.session.id) {
        return live.get_meta();
    }
    // No live session — rebuild from the transcript tail.
    let mut cli = NormalizedEventProvider::Claude;
    let mut mode_id = None;
    let mut mode_name = None;
    if let Ok(mode) = resolve_mode(&ctx.session, registry).await {
        cli = mode.cli;
        mode_id = mode.mode_id;
        mode_name = mode.mode_name;
    }
    let cwd = match &ctx.home {
        SessionHome::Project(project) => ctx.worktree.as_ref().map_or_else(
            || project.absolute_path.clone(),
            |w| {
                Paths::default()
                    .project_dir(&project.id)
                    .join("worktrees")
                    .join(&w.id)
                    .display()
                    .to_string()
            },
        ),
        SessionHome::Vibe(vibe) => vibe.folder.clone(),
    };
    let opts = MetaOptions {
        session_id: ctx.session.id.clone(),
        cli: crate::json_agent_session::provider_str(cli),
        mode_id,
        mode_name,
        model_override: ctx.session.model_override.clone(),
        cwd: Some(cwd),
        model_overridden: ctx.session.model_override.is_some(),
    };
    let data_dir = session_data_dir_for(ctx);
    let meta: TranscriptMeta = read_meta_from_data_dir(&data_dir, &ctx.session.id);
    let mut built = build_meta_from_store_meta(&opts, &meta);
    if resolve_plugin(provider_to_cli_id(cli))
        .acp_context_probe()
        .is_some()
    {
        built.usage = None;
    }
    // Dev sandbox only (VST_DEV_KEEP_WORKING): a seeded `working` row with no live turn.
    crate::json_agent_session::dev_hold::overlay_held_meta(
        &mut built,
        ctx.session.lifecycle.state,
        &data_dir,
        vst_git::dev_switch::keep_working(),
    );
    built
}

#[cfg(test)]
mod held_payload_tests {
    use super::held_payload;
    use vst_types::rest::sessions::ScheduledMessageRow;

    fn row(snapshot: Option<&str>) -> ScheduledMessageRow {
        ScheduledMessageRow {
            id: "r1".into(),
            session_id: "s1".into(),
            message: "m".into(),
            attachments: None,
            fire_at: String::new(),
            created_at: String::new(),
            updated_at: String::new(),
            status: "pending".into(),
            sent_at: None,
            sent_turn_id: None,
            failure_reason: None,
            claimed_at: None,
            channel: Some("json".into()),
            delivery_phase: None,
            failure_kind: None,
            comments_snapshot: snapshot.map(str::to_string),
            origin: None,
        }
    }

    #[test]
    fn no_snapshot_is_plain_and_unreadable_snapshot_is_an_error() {
        assert!(held_payload(&row(None)).unwrap().is_none());
        assert!(held_payload(&row(Some("{\"state\":\"future\"}"))).is_err());
    }
}

#[cfg(test)]
mod modes_read_tests {
    use super::*;
    use crate::home::with_home;
    use vst_types::domain::{
        Channel, LifecycleState, SessionLifecycle, SessionRecord, SessionType,
    };

    fn session(mode_id: &str) -> SessionRecord {
        SessionRecord {
            id: "s1".into(),
            worktree_id: None,
            home: vst_types::HomeId::Project("p1".into()),
            is_main: true,
            sort_order: 1.0,
            r#type: SessionType::Agent,
            mode_id: Some(mode_id.into()),
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: "tmux-s1".into(),
            use_tmux: false,
            channel: Some(Channel::Json),
            lifecycle: SessionLifecycle {
                state: LifecycleState::Idle,
                reason: None,
                last_transition_at: "2026-01-01T00:00:00Z".into(),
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
            parent_session_id: None,
            superseded_by: None,
            carry_over: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }

    #[tokio::test]
    async fn garbage_modes_file_is_an_error_not_a_fallback() {
        let home = tempfile::tempdir().unwrap();
        let _guard = with_home(home.path().to_path_buf());
        let dir = home.path().join(".vibe-station");
        std::fs::create_dir_all(&dir).unwrap();

        // Missing file: empty list, so the classic fallback still applies.
        assert!(load_modes().await.unwrap().is_empty());

        std::fs::write(dir.join("modes.json"), "{ not json").unwrap();
        assert!(load_modes().await.is_err());

        let registry = JsonAgentRegistry::new();
        let err = resolve_mode(&session("m1"), &registry).await.unwrap_err();
        assert!(err.starts_with("Couldn't read modes.json: "), "{err}");
    }
}
