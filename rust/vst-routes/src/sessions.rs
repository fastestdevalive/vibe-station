//! `routes/sessions.ts` — Group A (dispatch #1) + Group B1 (dispatch #2) +
//! Group B2 (dispatch #3) + Group C (dispatch #4) + Group D (dispatch #5).
//!
//! Group A ports the slice of `daemon/src/routes/sessions.ts` (lines 1-1069):
//! `findSessionContext`, `findWorktreeContext`, `serializeSession` /
//! `serializeGlobalDraft`, `runAgentSpawnJob` / `runDirectAgentSpawnJob` /
//! `spawnNewSessionForChannel`, and the `GET /sessions`, `GET /sessions/:id`,
//! `GET /sessions/:id/output`, `POST /sessions` handlers.
//!
//! Group B1 ports `DELETE /sessions/:id`, `PATCH .../draft`, `POST .../start`
//! (draft promotion), and `PATCH .../pin|rename|reorder|delink` (lines
//! 1072-~1770).
//!
//! Group B2 ports `POST .../done|resume|reset|handoff` (lines ~1770-2224).
//!
//! Group C ports the send/chat/queue slice (lines 2226-2606): `sendHandler`
//! (`POST .../send`), `POST .../chat`, `.../chat/dismiss-notice`,
//! `.../chat/promote-notice`, `.../chat/stop`,
//! `DELETE .../chat/queue/:turnId`, `.../chat/queue/:turnId/edit|resubmit|promote`,
//! and `PATCH .../chat/model`. These are mostly thin dispatch into
//! `vst-agents::JsonAgentSession` / `json_agent_chat` (part 04c).
//!
//! `.../chat/fork` (edit-a-sent-message) was ported here in dispatch #4 but
//! removed in a later pass per an architecture decision to drop the whole
//! one-shot-per-turn fork path entirely (no ACP equivalent; claude-only;
//! `vst-agents`' underlying `fork_turn`/`get_fork_command` machinery from
//! parts 04a-04c is left in place pending those parts' own descoping — not
//! touched here, since removing it would reopen already-gated crates outside
//! this part's scope).
//!
//! Group D ports `spawnTtyForAgent` helper, `PATCH .../channel`,
//! `GET .../transcript`, and `GET .../meta` (approx lines 2608-3009).
//!
//! Handler bodies are exposed as methods on [`SessionRoutes`] (taking a
//! [`StoreHandle`] plus the runtime handles the spawn paths need) so part 08
//! can wire them to axum. Wire shapes come exclusively from `vst-types::rest`
//! (07a defines no new `Serialize`/`Deserialize` types).

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use vst_agents::agent_setup::{
    resolve_agent_setup, resolve_create_setup, usable_default_mode, AgentSetup, CreateSetupError,
    ResolvedCreateSetup,
};
use vst_agents::chat_idempotency::{AcceptError, AcceptedSend};
use vst_agents::context::{
    ensure_home_folder, resolved_context_of, resolved_context_of_home, session_data_dir_for,
    system_prompt_path_for,
};
use vst_agents::json_agent_chat::{
    cli_id_to_provider, enqueue_chat_turn, find_json_session_context, is_silent_state_reason,
    read_session_page_before, read_session_since, read_session_tail, read_session_transcript,
    resolve_json_agent, start_json_create_turn, EnqueueChatTurnOpts, EnqueueDelivery,
    ResolveJsonAgentError, StartJsonCreateTurnOpts, APPROVAL_REASON,
};
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::{
    carry_session_transcript, JsonAgentSession, SessionBreakMarker,
};
use vst_agents::paths::Paths as AgentPaths;
use vst_agents::plugin::{CaptureArgs, ReadySignal, RestoreArgs};
use vst_agents::prompt_builder::{
    build_direct_prompt, build_prompt, build_vibe_prompt, resolve_self_name, wants_project_icon,
    BuildDirectPromptInput, BuildPromptInput, BuildVibePromptInput, BuiltPrompt,
};
use vst_agents::registry::ensure_binary_on_path;
use vst_agents::transcript_export::{
    export_scrollback, export_transcript_markdown, transcript_instruction,
    TRANSCRIPT_EXPORT_FILENAME,
};
use vst_agents::{resolve_plugin, AgentPlugin, LaunchConfig, PluginContext};
use vst_git::create_worktree_record;
use vst_git::naming::{slugify_prompt, slugify_prompt_with};
use vst_git::paths::Paths;
use vst_git::session_id::{generate_session_id, tmux_name_for_session};
use vst_git::worktree_service::CreateWorktreeOpts;
use vst_git::worktree_service::{in_worktree_list_scope, top_worktree_scope_sort_order};
use vst_lifecycle::channel::{channel_transition, resolve_channel, session_channel};
use vst_lifecycle::handoff::{read_handoff_file_or_null, run_handoff_turn, HandoffError};
use vst_proc::pty::{spawn_child, PtyHandle, SpawnChildOptions};
use vst_proc::resolve_use_tmux::resolve_use_tmux;
use vst_proc::tmux::{CapturePaneOptions, NewSessionOptions, Tmux};
use vst_store::global_drafts::{GlobalDraftPatch, GlobalDraftRow};
use vst_store::{StoreError, StoreHandle};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::ordered_lists::PINNED_ALL;
use vst_types::rest::sessions::{
    AllEvents, ChatBody, CreateDraftSessionBody, CreateScheduledMessageBody,
    CreateScheduledMessageResponse, CreateSessionBody, CreateTarget, DelinkResult, Delivery,
    DraftTarget, EditQueuedResult, EditScheduledMessageBody, EnqueueChatResult, HandoffResult,
    InputBody, PatchChannelBody, PatchChannelResult, PatchDraftBody, PatchModelBody,
    PatchModelResult, PatchSessionModeBody, PatchSessionModeResult, PinResult, QueuedPolicy,
    RenameSessionResult, ReorderSessionResult, ResetBody, ResetResult, ResubmitBody, SessionOutput,
    SincePage, StartDraftBody, StartDraftResult, StopTurnResult, TranscriptPage, TurnActionResult,
    WaitMatch, WaitResult, WhenBusy,
};
use vst_types::rest::shared::{GlobalDraft, Session};
use vst_types::{
    Attachment, CarryOver, Channel, CliId, DraftConfig, DraftEntryPoint, LifecycleState,
    NormalizedEventKind, NormalizedEventProvider, PrStatus, ProjectRecord, SessionBreakKind,
    SessionHome, SessionLifecycle, SessionMeta, SessionNameSource, SessionRecord, SessionType,
    TranscriptKind, TranscriptRef, WorktreeChoice, WorktreeRecord,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

use crate::account_sessions;
use crate::modes::{
    json_unsupported_for_cli, load_modes, mode_not_found_message, resolve_effective_default_channel,
};
use crate::reset_carry::Launch;
use crate::session_teardown::{
    begin_spawn, detached, finish_spawn, reap_if_retired, release_and_mark_done, release_runtime,
    retired_by_row, retired_while_waiting, teardown_session, LiveSessions, Retired,
};
use crate::settings::load_default_channel_overrides;
use crate::terminal_reaper::{find_live_terminal_in_dir, lock_if_guarded};
use crate::vibe_sessions::{data_vibes_root, transcript_ref_for_vibe};
use crate::worktrees::{ensure_git_project, GitGateError};

pub use vst_types::rest::sessions::SessionOrDraft;

/// The `jsonUnsupported` callback's type — factored out to keep `SessionRoutes`
/// well-typed and satisfy clippy's `type_complexity`.
pub type JsonUnsupportedFn = Arc<dyn Fn(&str) -> Option<vst_types::CliId> + Send + Sync>;

/// One of the three places a session can live (mirrors the TS `SessionContext`).
///
/// The `Worktree`/`Direct` variants carry full records; `Global` carries only a
/// small row. The size difference is inherent to the domain model (mirrors the
/// TS shape exactly), so the large-enum-variant lint is deliberately allowed.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug)]
pub enum SessionContext {
    Worktree {
        project: ProjectRecord,
        worktree: WorktreeRecord,
        session: SessionRecord,
    },
    Direct {
        project: ProjectRecord,
        session: SessionRecord,
    },
    Vibe {
        vibe: vst_types::VibeRecord,
        session: SessionRecord,
    },
    Global {
        row: GlobalDraftRow,
    },
}

impl SessionContext {
    pub fn session(&self) -> Option<&SessionRecord> {
        match self {
            SessionContext::Worktree { session, .. }
            | SessionContext::Direct { session, .. }
            | SessionContext::Vibe { session, .. } => Some(session),
            SessionContext::Global { .. } => None,
        }
    }

    pub fn home_id(&self) -> Option<vst_types::HomeId> {
        self.session().map(|s| s.home.clone())
    }
}

/// Locate a session (worktree, direct, Vibe chat, or global draft) across all
/// homes. Mirrors the TS `findSessionContext`.
pub async fn find_session_context(store: &StoreHandle, session_id: &str) -> Option<SessionContext> {
    if let Some((home, session)) = store.find_session(session_id).await {
        return match home {
            vst_types::SessionHome::Project(project) => {
                if let Some(wid) = &session.worktree_id {
                    let worktree = project.worktrees.iter().find(|w| w.id == *wid)?.clone();
                    Some(SessionContext::Worktree {
                        project,
                        worktree,
                        session,
                    })
                } else {
                    Some(SessionContext::Direct { project, session })
                }
            }
            vst_types::SessionHome::Vibe(vibe) => Some(SessionContext::Vibe { vibe, session }),
        };
    }
    store
        .get_global_draft(session_id)
        .await
        .map(|row| SessionContext::Global { row })
}

/// Every session record in a project (worktree sessions, then direct).
fn project_sessions(p: &ProjectRecord) -> impl Iterator<Item = &SessionRecord> {
    p.worktrees
        .iter()
        .flat_map(|w| w.sessions.iter())
        .chain(p.direct_sessions.iter())
}

/// Max `superseded_by` hops followed when resolving a chain head.
const SUPERSEDED_HOP_CAP: usize = 32;

/// Walk `superseded_by` from `start_id` to the live head of its reset chain:
/// the last EXISTING row (a dangling pointer stops the walk on the row that
/// holds it). `None` iff `start_id` itself does not exist in the project.
fn resolve_superseded_head(p: &ProjectRecord, start_id: &str) -> Option<String> {
    let mut cur = project_sessions(p).find(|s| s.id == start_id)?;
    for _ in 0..SUPERSEDED_HOP_CAP {
        let next = cur
            .superseded_by
            .as_deref()
            .and_then(|nid| project_sessions(p).find(|s| s.id == nid));
        match next {
            Some(n) => cur = n,
            None => break,
        }
    }
    Some(cur.id.clone())
}

/// Move pins stranded on hidden superseded rows to their chain head. A row is
/// a candidate iff it is pinned AND its `superseded_by` resolves to an
/// existing row; the head takes the latest candidate `pinned_at` unless it is
/// already pinned. Every candidate's pin is cleared (single pin owner).
/// Returns the `(old_id, head_id)` pairs applied (empty = no-op).
fn repair_pins_in_project(p: &mut ProjectRecord) -> Vec<(String, String)> {
    let candidates: Vec<(String, String, String)> = project_sessions(p)
        .filter_map(|s| {
            let pinned = s.pinned_at.clone()?;
            let next = s.superseded_by.as_deref()?;
            project_sessions(p).find(|x| x.id == next)?;
            let head = resolve_superseded_head(p, &s.id)?;
            // Cycle: the walk came back to the start — leave the pin alone.
            if head == s.id {
                return None;
            }
            // Hop cap exhausted (overlong chain / cycle): the "head" is still
            // superseded by an existing row, so it is not a real head.
            let head_row = project_sessions(p).find(|x| x.id == head)?;
            if let Some(n) = head_row.superseded_by.as_deref() {
                if project_sessions(p).any(|x| x.id == n) {
                    return None;
                }
            }
            Some((s.id.clone(), head, pinned))
        })
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    let mut head_pin: HashMap<String, String> = HashMap::new();
    for (_, head, pinned) in &candidates {
        let e = head_pin
            .entry(head.clone())
            .or_insert_with(|| pinned.clone());
        if pinned > e {
            *e = pinned.clone();
        }
    }
    for s in p
        .worktrees
        .iter_mut()
        .flat_map(|w| w.sessions.iter_mut())
        .chain(p.direct_sessions.iter_mut())
    {
        if candidates.iter().any(|(id, _, _)| *id == s.id) {
            s.pinned_at = None;
        }
        if s.pinned_at.is_none() {
            if let Some(pin) = head_pin.get(&s.id) {
                s.pinned_at = Some(pin.clone());
            }
        }
    }
    candidates
        .into_iter()
        .map(|(old, head, _)| (old, head))
        .collect()
}

/// One-shot boot repair for resets that predate pin carry: a pin stranded on
/// a hidden superseded row moves to the live head of its chain, and the
/// `pinned-all` slot follows. Idempotent; best-effort per project — returns
/// one message per project that failed so the caller can log them. No
/// broadcast (runs before any client can connect).
pub async fn repair_superseded_pins(store: &StoreHandle) -> Vec<String> {
    let mut failures = Vec::new();
    let mut pairs_all: Vec<(String, String)> = Vec::new();
    for project in store.get_all_projects().await {
        let mut probe = project.clone();
        let pairs = repair_pins_in_project(&mut probe);
        if pairs.is_empty() {
            continue;
        }
        match store
            .mutate_project(&project.id, |p| {
                repair_pins_in_project(p);
                Ok(p.clone())
            })
            .await
        {
            Ok(_) => pairs_all.extend(pairs),
            Err(e) => failures.push(format!("{}: {e}", project.id)),
        }
    }
    if !pairs_all.is_empty() {
        let outcome = store
            .update_ordered_list(PINNED_ALL, move |stored| {
                let mut ids = stored.to_vec();
                let mut changed = false;
                for (old, head) in &pairs_all {
                    if let Some(next) = crate::ordered_lists::swap_pinned_all_id(&ids, old, head) {
                        ids = next;
                        changed = true;
                    }
                }
                changed.then_some(ids)
            })
            .await;
        // Boot repair stays silent (no client is connected yet); only log a failure.
        if let Err(e) = outcome {
            tracing::warn!(error = %e, "pinned-all repair failed");
        }
    }
    failures
}

/// Locate a worktree across all projects. Mirrors the TS `findWorktreeContext`.
pub async fn find_worktree_context(
    store: &StoreHandle,
    worktree_id: &str,
) -> Option<(ProjectRecord, WorktreeRecord)> {
    let projects = store.get_all_projects().await;
    for project in projects {
        if let Some(worktree) = project.worktrees.iter().find(|w| w.id == worktree_id) {
            return Some((project.clone(), worktree.clone()));
        }
    }
    None
}

/// The reset's store change: archive the old row and append its replacement,
/// which takes over the old row's pin (single pin owner).
struct ReplacementSwap {
    old_id: String,
    replacement: SessionRecord,
    archived_at: String,
    handoff_summary: Option<String>,
    carry_over: CarryOver,
}

impl ReplacementSwap {
    /// Run inside the home's locked mutation. Re-checks the old row there: a
    /// summary can hold a reset open for up to `handoff_timeout`, so a
    /// concurrent reset/terminate may have archived or removed it since it was
    /// read — never archive twice or push a second replacement.
    fn apply(self, rows: &mut Vec<SessionRecord>) -> Result<(), StoreError> {
        let old = rows
            .iter_mut()
            .find(|s| s.id == self.old_id && s.archived_at.is_none())
            .ok_or_else(|| StoreError::Mutation("Session already archived".to_string()))?;
        old.archived_at = Some(self.archived_at);
        old.handoff_summary = self.handoff_summary;
        old.carry_over = Some(self.carry_over);
        old.is_main = false;
        old.superseded_by = Some(self.replacement.id.clone());
        let mut replacement = self.replacement;
        replacement.pinned_at = old.pinned_at.take();
        rows.push(replacement);
        Ok(())
    }
}

/// Flatten a `SessionRecord` into the REST `Session` wire shape. Mirrors the
/// TS `serializeSession`.
pub fn serialize_session(
    worktree_id: Option<&str>,
    _project_id: &str,
    s: &SessionRecord,
) -> Session {
    let (project_id, vibe_id) = match &s.home {
        vst_types::HomeId::Project(pid) => (Some(pid.clone()), None),
        vst_types::HomeId::Vibe(vid) => (None, Some(vid.clone())),
    };
    Session {
        id: s.id.clone(),
        worktree_id: worktree_id.map(str::to_string),
        project_id,
        vibe_id,
        is_main: s.is_main,
        r#type: s.r#type,
        mode_id: s.mode_id.clone(),
        mode_icon: s.mode_icon.clone(),
        name: s.name.clone(),
        name_source: s.name_source,
        tmux_name: s.tmux_name.clone(),
        use_tmux: s.use_tmux,
        channel: session_channel(s.channel, Some(s.use_tmux)),
        state: s.lifecycle.state,
        state_reason: matches!(
            s.lifecycle.state,
            LifecycleState::Exited | LifecycleState::WaitingForHuman
        )
        .then(|| s.lifecycle.reason.clone())
        .flatten(),
        lifecycle_state: s.lifecycle.state,
        created_at: wire_time(&s.lifecycle.last_transition_at),
        pinned_at: s.pinned_at.as_deref().map(wire_time),
        archived_at: s.archived_at.as_deref().map(wire_time),
        sort_order: s.sort_order,
        handoff_summary: s.handoff_summary.clone(),
        carry_over: s.carry_over,
        parent_session_id: s.parent_session_id.clone(),
        superseded_by: s.superseded_by.clone(),
        pr: s.pr.clone(),
        draft_prompt: s.draft_prompt.clone(),
        draft_config: s.draft_config.clone(),
        last_activity_at: s.last_activity_at.clone(),
        last_line: None, // reserved: legacy stored lines are never served
        last_tool: s.last_tool.clone(),
        account_id: s.account_id.clone(),
        pending_approvals: 0,
        permission_clamped: None,
        dir: s.dir.clone(),
        cli: s.cli,
        model_override: s.model_override.clone(),
        last_turn_ended_at: s.last_turn_ended_at.clone(),
        last_viewed_at: s.last_viewed_at.clone(),
    }
}

/// Flatten a `GlobalDraftRow` into the REST `GlobalDraft` wire shape. Mirrors
/// the TS `serializeGlobalDraft`.
pub fn serialize_global_draft(row: &GlobalDraftRow) -> GlobalDraft {
    let created_at = wire_time(&row.created_at);
    let sort_order = row
        .sort_order
        .unwrap_or_else(|| parse_ms(&created_at).unwrap_or(0.0));
    let draft_config = row
        .draft_config
        .as_deref()
        .and_then(|s| serde_json::from_str::<DraftConfig>(s).ok());
    GlobalDraft {
        id: row.id.clone(),
        worktree_id: None,
        project_id: None,
        vibe_id: None,
        is_main: false,
        r#type: SessionType::Agent,
        mode_id: None,
        name: row.name.clone(),
        name_source: row
            .name_source
            .as_deref()
            .and_then(|s| serde_json::from_str::<SessionNameSource>(&format!("\"{s}\"")).ok()),
        tmux_name: format!("__draft__-{}", row.id),
        use_tmux: false,
        // Placeholder for a drafting-state record's view — NOT a resolved
        // default; the real channel is resolved at draft-start time (see
        // `start_new_worktree`/`start_direct`). Leave as-is.
        channel: Channel::Json,
        state: LifecycleState::Drafting,
        lifecycle_state: LifecycleState::Drafting,
        created_at,
        pinned_at: None,
        archived_at: None,
        sort_order,
        handoff_summary: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        draft_prompt: row.draft_prompt.clone(),
        draft_config,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
    }
}

/// Parse an ISO8601 timestamp as unix-ms (best-effort; `None` on failure).
fn parse_ms(iso: &str) -> Option<f64> {
    let bytes = iso.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let year: i64 = iso.get(0..4)?.parse().ok()?;
    let month: i64 = iso.get(5..7)?.parse().ok()?;
    let day: i64 = iso.get(8..10)?.parse().ok()?;
    let hour: i64 = iso.get(11..13)?.parse().ok()?;
    let min: i64 = iso.get(14..16)?.parse().ok()?;
    let sec: i64 = iso.get(17..19)?.parse().ok()?;
    let days = days_from_civil(year, month, day) as f64;
    let secs = days * 86400.0 + hour as f64 * 3600.0 + min as f64 * 60.0 + sec as f64;
    Some((secs * 1000.0).floor())
}

/// Days since epoch from a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

pub const DEFAULT_HANDOFF_TIMEOUT: Duration = vst_lifecycle::handoff::HANDOFF_TIMEOUT;

/// Upper bound (in characters) of a `clientMessageId`.
pub const MAX_CLIENT_MESSAGE_ID_CHARS: usize = 64;

/// Parameters of `GET /sessions/wait`.
#[derive(Clone, Debug, Default)]
pub struct WaitSessionsParams {
    pub ids: Vec<String>,
    pub parent_id: Option<String>,
    /// `false` (default): return as soon as any target matches.
    /// `true`: wait until every target has matched (or timeout).
    pub all: bool,
    /// Clamped to `1..=3600`; `None` = `300`.
    pub timeout_secs: Option<u64>,
}

/// Errors returned by [`SessionRoutes::wait_sessions`].
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum WaitRouteError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    NotFound(String),
}

impl WaitRouteError {
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::BadRequest(_) => "VALIDATION_ERROR",
            Self::NotFound(_) => "NOT_FOUND",
        }
    }
}

const WAIT_DEFAULT_TIMEOUT_SECS: u64 = 300;
const WAIT_MIN_TIMEOUT_SECS: u64 = 1;
const WAIT_MAX_TIMEOUT_SECS: u64 = 3600;

/// Keep only the last 50 lines of a wait output tail, regardless of how many
/// turns/bytes the session output call returned.
fn clamp_output_tail(output: &str) -> String {
    let lines: Vec<&str> = output.lines().collect();
    if lines.len() <= 50 {
        return output.to_string();
    }
    lines[lines.len() - 50..].join("\n")
}

fn wait_state_str(state: LifecycleState) -> String {
    serde_json::to_value(state)
        .ok()
        .and_then(|v| v.as_str().map(ToString::to_string))
        .unwrap_or_default()
}

/// A `session:state` reason is invisible to the subagent-notify listener when
/// it is one of the silent reasons — except `approval`, which IS a real pause.
fn wait_reason_visible(reason: Option<&str>) -> bool {
    !reason.is_some_and(|r| is_silent_state_reason(r) && r != APPROVAL_REASON)
}

fn wait_lifecycle_matches(state: LifecycleState, reason: Option<&str>) -> bool {
    matches!(
        state,
        LifecycleState::WaitingForHuman | LifecycleState::Done | LifecycleState::Exited
    ) && wait_reason_visible(reason)
}

/// Result of `POST /sessions/:id/chat`: the wire body plus whether it was a
/// duplicate of an already accepted `clientMessageId` (HTTP 200, not 202).
#[derive(Debug)]
pub struct ChatOutcome {
    pub result: EnqueueChatResult,
    pub duplicate: bool,
}

/// How long stop-first waits for a json queue / terminal state to settle.
const STOP_FIRST_TIMEOUT: Duration = Duration::from_secs(10);

/// Outcome of a cancel-aware settle wait.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SettledWait {
    Settled,
    TimedOut,
    Cancelled,
}

/// A queued turn this reset withdrew into the editing hold (so the release
/// does not turn it into a struck-through `cancelled` row).
#[derive(Clone, Debug)]
pub(crate) struct WithdrawnTurn {
    pub(crate) turn_id: String,
    pub(crate) message: String,
    pub(crate) attachments: Vec<Attachment>,
    pub(crate) mentions: Vec<vst_types::domain::Mention>,
    /// The turn's review comments, taken OUT of the turn so the release that
    /// follows never restores them; the reset re-attaches them on failure and
    /// otherwise carries or drops them.
    pub(crate) review: Option<vst_agents::json_agent_session::ReviewTurn>,
}

/// Carried content produced by step 3 of a reset.
#[derive(Clone, Debug, Default)]
struct CarryPrepared {
    handoff_text: Option<String>,
    handoff_turn_id: Option<String>,
    transcript_path: Option<PathBuf>,
}

/// Point-of-no-return phase of an in-flight reset.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum ResetPhase {
    #[default]
    Cancellable,
    Committed,
}

/// Per-reset cancellation flag (plan Decision 5).
#[derive(Debug, Default)]
pub struct ResetFlag {
    cancelled: AtomicBool,
    phase: Mutex<ResetPhase>,
}

impl ResetFlag {
    /// The flag the reset's wait loops poll.
    pub fn cancelled(&self) -> &AtomicBool {
        &self.cancelled
    }

    /// Pass the point of no return. `Err(())` when a cancel won the race.
    pub fn commit(&self) -> Result<(), ()> {
        let mut phase = self.phase.lock().unwrap();
        if self.cancelled.load(AtomicOrdering::SeqCst) {
            return Err(());
        }
        *phase = ResetPhase::Committed;
        Ok(())
    }

    /// Cancel the reset. `false` once it has committed.
    pub fn cancel(&self) -> bool {
        let phase = self.phase.lock().unwrap();
        if *phase == ResetPhase::Committed {
            return false;
        }
        self.cancelled.store(true, AtomicOrdering::SeqCst);
        true
    }
}

/// In-flight reset flags keyed by session id. Cloning shares the SAME map (the
/// `Arc`), like `direct_streams` — never re-created per clone, or `cancel_reset`
/// could not find the flag and `InProgress` would never fire.
#[derive(Clone, Default)]
pub struct ResetCancels(Arc<Mutex<HashMap<String, Arc<ResetFlag>>>>);

impl ResetCancels {
    /// Register a new flag, or `None` when a reset is already in flight.
    pub fn register(&self, id: &str) -> Option<Arc<ResetFlag>> {
        let mut map = self.0.lock().unwrap();
        if map.contains_key(id) {
            return None;
        }
        let flag = Arc::new(ResetFlag::default());
        map.insert(id.to_string(), flag.clone());
        Some(flag)
    }

    /// Drop a finished reset's flag.
    pub fn remove(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }

    /// Look up the in-flight flag for a session.
    pub fn get(&self, id: &str) -> Option<Arc<ResetFlag>> {
        self.0.lock().unwrap().get(id).cloned()
    }
}

/// Removes a reset flag on every exit path of `reset_session`.
struct ResetGuard {
    cancels: ResetCancels,
    id: String,
}

impl Drop for ResetGuard {
    fn drop(&mut self) {
        self.cancels.remove(&self.id);
    }
}

/// Wait until a JSON agent's queue is fully drained, polling `cancelled`.
async fn wait_settled(
    agent: &JsonAgentSession,
    timeout: Duration,
    cancelled: &AtomicBool,
) -> SettledWait {
    if agent.is_settled() {
        return SettledWait::Settled;
    }
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if cancelled.load(AtomicOrdering::SeqCst) {
            return SettledWait::Cancelled;
        }
        if agent.is_settled() {
            return SettledWait::Settled;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return SettledWait::TimedOut;
        }
        tokio::time::sleep(Duration::from_millis(50).min(deadline - now)).await;
    }
}

/// Runtime handles the route handlers need.
pub struct SessionRoutes {
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    /// Live PTYs, their `session:open` streams, subagent-notify state and spawn
    /// locks. One instance, shared with every clone and every other route that
    /// spawns or deletes sessions.
    pub live: LiveSessions,
    pub tmux: Tmux,
    pub daemon_port: u16,
    pub json_unsupported: JsonUnsupportedFn,
    /// Uploaded-attachment registry — resolves `attachmentIds` → `Attachment`
    /// records for `/send`, `/chat`, `/resubmit` (mirrors
    /// `attachmentRegistry.ts`).
    pub attachment_registry: AttachmentRegistry,
    /// Live model catalog shared with `ModeRoutes` (validates `PATCH …/model`).
    pub model_catalog: crate::model_catalog::ModelCatalog,
    /// Bounded timeout for a handoff turn before giving up (default 120s).
    pub handoff_timeout: Duration,
    /// In-flight reset flags (shared `Arc` across clones — see `ResetCancels`).
    pub reset_cancels: ResetCancels,
    /// Terminal (tmux) delivery of scheduled messages: cancel, send-now, reset
    /// and session-delete hooks go through it so its outcome observer hears
    /// every transition of a tmux row exactly once.
    pub terminal_delivery: vst_review::TerminalDeliveryHandle,
    /// The accounts registry (multi-account, Decision 11). `None` in tests and
    /// for a daemon with no registry wired: every session is the System login.
    /// Set by [`SessionRoutes::with_accounts`] from `server.rs`.
    pub accounts: Option<vst_accounts::AccountsHandle>,
}

impl std::fmt::Debug for SessionRoutes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionRoutes").finish_non_exhaustive()
    }
}

impl Clone for SessionRoutes {
    fn clone(&self) -> Self {
        // `SessionRoutes` holds only cheap shared handles. Spawn jobs clone the
        // routes to run in the background, so a PTY they insert must land in
        // the same map (dropping the last handle kills the child).
        SessionRoutes {
            store: self.store.clone(),
            broadcaster: self.broadcaster.clone(),
            json_registry: self.json_registry.clone(),
            live: self.live.clone(),
            tmux: self.tmux.clone(),
            daemon_port: self.daemon_port,
            json_unsupported: self.json_unsupported.clone(),
            attachment_registry: self.attachment_registry.clone(),
            model_catalog: self.model_catalog.clone(),
            handoff_timeout: self.handoff_timeout,
            // Shared `Arc` — never `Default`, or cancel/in-progress would not
            // see the flag registered by the request's own clone.
            reset_cancels: self.reset_cancels.clone(),
            terminal_delivery: self.terminal_delivery.clone(),
            accounts: self.accounts.clone(),
        }
    }
}

impl SessionRoutes {
    /// Override the handoff timeout (default 120s) for testing.
    pub fn with_handoff_timeout(mut self, timeout: Duration) -> Self {
        self.handoff_timeout = timeout;
        self
    }

    /// Install the accounts registry (Decision 11). `None` = every session is
    /// the System login (tests, single-account daemons).
    #[must_use]
    pub fn with_accounts(mut self, accounts: Option<vst_accounts::AccountsHandle>) -> Self {
        self.accounts = accounts;
        self
    }

    /// The registry as the spawn path's [`vst_types::AccountPort`].
    pub(crate) fn accounts_port(&self) -> Option<&dyn vst_types::AccountPort> {
        self.accounts
            .as_ref()
            .map(|a| a as &dyn vst_types::AccountPort)
    }

    /// Fail fast when the session's STORED account can no longer spawn (R7).
    /// The spawn paths still re-validate through `merge_account_env`; this only
    /// turns the refusal into a typed route error instead of a generic spawn
    /// failure.
    fn check_session_account(
        &self,
        cli: &str,
        account_id: Option<&str>,
    ) -> Result<(), crate::account_sessions::AccountProblem> {
        let Some(port) = self.accounts_port() else {
            return Ok(());
        };
        port.resolve(cli, account_id)
            .map(|_| ())
            .map_err(|e| account_sessions::stored_account_problem(e, account_id))
    }

    pub(crate) fn serialize_session_live(
        &self,
        worktree_id: Option<&str>,
        project_id: &str,
        s: &SessionRecord,
    ) -> Session {
        let mut out = serialize_session(worktree_id, project_id, s);
        out.pending_approvals = self
            .json_registry
            .get(&s.id)
            .map(|js| js.pending_permissions_count())
            .unwrap_or(0);
        out
    }

    /// `GET /sessions` — filter by worktree, project, vibe, or all (worktree +
    /// direct + Vibe chats + global drafts).
    pub async fn list_sessions(
        &self,
        worktree: Option<&str>,
        project: Option<&str>,
    ) -> Result<Vec<SessionOrDraft>, String> {
        self.list_sessions_filtered(worktree, project, None).await
    }

    /// `GET /sessions?worktree=&project=&vibeId=`.
    pub async fn list_sessions_filtered(
        &self,
        worktree: Option<&str>,
        project: Option<&str>,
        vibe: Option<&str>,
    ) -> Result<Vec<SessionOrDraft>, String> {
        if let Some(wt_id) = worktree {
            let (project, worktree) = find_worktree_context(&self.store, wt_id)
                .await
                .ok_or_else(|| format!("Worktree '{wt_id}' not found"))?;
            return Ok(worktree
                .sessions
                .iter()
                .map(|s| {
                    SessionOrDraft::Session(self.serialize_session_live(
                        Some(&worktree.id),
                        &project.id,
                        s,
                    ))
                })
                .collect());
        }

        if let Some(project_id) = project {
            let project = self
                .store
                .get_project(project_id)
                .await
                .ok_or_else(|| format!("Project '{project_id}' not found"))?;
            let mut items: Vec<SessionOrDraft> = Vec::new();
            for w in &project.worktrees {
                for s in &w.sessions {
                    items.push(SessionOrDraft::Session(self.serialize_session_live(
                        Some(&w.id),
                        &project.id,
                        s,
                    )));
                }
            }
            for s in &project.direct_sessions {
                items.push(SessionOrDraft::Session(self.serialize_session_live(
                    None,
                    &project.id,
                    s,
                )));
            }
            return Ok(items);
        }

        if let Some(vibe_id) = vibe {
            let vibe = self
                .store
                .get_vibe(vibe_id)
                .await
                .ok_or_else(|| format!("Vibe '{vibe_id}' not found"))?;
            return Ok(vibe
                .chats
                .iter()
                .map(|s| SessionOrDraft::Session(self.serialize_session_live(None, &vibe.id, s)))
                .collect());
        }

        let mut items: Vec<SessionOrDraft> = Vec::new();
        for project in self.store.get_all_projects().await {
            for w in &project.worktrees {
                for s in &w.sessions {
                    items.push(SessionOrDraft::Session(self.serialize_session_live(
                        Some(&w.id),
                        &project.id,
                        s,
                    )));
                }
            }
            for s in &project.direct_sessions {
                items.push(SessionOrDraft::Session(self.serialize_session_live(
                    None,
                    &project.id,
                    s,
                )));
            }
        }
        for vibe in self.store.get_all_vibes().await {
            for s in &vibe.chats {
                items.push(SessionOrDraft::Session(
                    self.serialize_session_live(None, &vibe.id, s),
                ));
            }
        }
        for row in self.store.get_all_global_drafts().await {
            items.push(SessionOrDraft::GlobalDraft(serialize_global_draft(&row)));
        }
        Ok(items)
    }

    /// `GET /sessions/:id`.
    pub async fn get_session(&self, id: &str) -> Result<SessionOrDraft, String> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| format!("Session '{id}' not found"))?;
        match ctx {
            SessionContext::Worktree {
                project,
                worktree,
                session,
            } => Ok(SessionOrDraft::Session(self.serialize_session_live(
                Some(&worktree.id),
                &project.id,
                &session,
            ))),
            SessionContext::Direct { project, session } => Ok(SessionOrDraft::Session(
                self.serialize_session_live(None, &project.id, &session),
            )),
            SessionContext::Vibe { vibe, session } => Ok(SessionOrDraft::Session(
                self.serialize_session_live(None, &vibe.id, &session),
            )),
            SessionContext::Global { row } => {
                Ok(SessionOrDraft::GlobalDraft(serialize_global_draft(&row)))
            }
        }
    }

    /// `GET /sessions/:id/output?lines=N`.
    pub async fn session_output(
        &self,
        id: &str,
        lines: Option<&str>,
    ) -> Result<SessionOutput, String> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| format!("Session '{id}' not found"))?;
        let Some(session) = ctx.session().cloned() else {
            return Ok(SessionOutput {
                id: id.to_string(),
                output: String::new(),
            });
        };
        let n = lines
            .and_then(|l| l.parse::<i64>().ok())
            .unwrap_or(100)
            .clamp(1, 10_000);

        if session_channel(session.channel, Some(session.use_tmux)) == Channel::Json {
            let json_ctx = find_json_session_context(&self.store, id)
                .await
                .ok_or_else(|| format!("json session context missing for '{id}'"))?;
            // Must never cut: the output is the whole of the last `n` turns.
            let page = read_session_tail(&json_ctx, &self.json_registry, n, usize::MAX);
            // A carried (reset/switch) session shows ONLY the conversation after
            // its last session-break marker in `vst agent output` — the old rows
            // are the previous session's history, not this agent's output.
            let output = group_json_output(&drop_through_last_break(page.events));
            return Ok(SessionOutput {
                id: id.to_string(),
                output,
            });
        }

        if !session.use_tmux {
            let output = self
                .live
                .direct_ptys
                .read()
                .unwrap()
                .get(id)
                .map(|h| h.get_recent_output((n as usize).saturating_mul(200)))
                .unwrap_or_default();
            return Ok(SessionOutput {
                id: id.to_string(),
                output,
            });
        }

        let output = self
            .tmux
            .capture_pane(
                &vst_proc::tmux::exact_pane(&session.tmux_name),
                &CapturePaneOptions {
                    escape: false,
                    lines: Some(n as usize),
                },
            )
            .unwrap_or_default();
        Ok(SessionOutput {
            id: id.to_string(),
            output,
        })
    }

    async fn build_wait_match(&self, id: &str, name: Option<String>, state: String) -> WaitMatch {
        let output_tail = if state == "deleted" {
            String::new()
        } else {
            self.session_output(id, Some("50"))
                .await
                .map(|o| clamp_output_tail(&o.output))
                .unwrap_or_default()
        };
        WaitMatch {
            id: id.to_string(),
            name,
            state,
            output_tail,
        }
    }

    /// `GET /sessions/wait` — block until target sessions pause/finish/exit
    /// (or are deleted), or the timeout expires.
    pub async fn wait_sessions(
        &self,
        params: WaitSessionsParams,
    ) -> Result<WaitResult, WaitRouteError> {
        let ids: Vec<String> = params
            .ids
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let parent_id = params
            .parent_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if ids.is_empty() && parent_id.is_none() {
            return Err(WaitRouteError::BadRequest(
                "ids or parent_id is required".to_string(),
            ));
        }

        // Subscribe BEFORE the initial store check so a transition landing
        // between the snapshot and the wait loop cannot be missed.
        let mut rx = self.broadcaster.subscribe();

        // Resolve targets: explicit ids (existing sessions) plus, for
        // parent_id, every non-archived child (even if already terminal).
        let mut targets: Vec<(String, Option<String>, LifecycleState, Option<String>)> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for id in &ids {
            if let Some((_, session)) = self.store.find_session(id).await {
                if seen.insert(session.id.clone()) {
                    targets.push((
                        session.id.clone(),
                        session.name.clone(),
                        session.lifecycle.state,
                        session.lifecycle.reason.clone(),
                    ));
                }
            }
        }
        if let Some(parent_id) = &parent_id {
            let projects = self.store.get_all_projects().await;
            let vibes = self.store.get_all_vibes().await;
            let children = projects
                .iter()
                .flat_map(project_sessions)
                .chain(vibes.iter().flat_map(|v| v.chats.iter()))
                .filter(|s| {
                    s.parent_session_id.as_deref() == Some(parent_id.as_str())
                        && s.archived_at.is_none()
                });
            for session in children {
                if seen.insert(session.id.clone()) {
                    targets.push((
                        session.id.clone(),
                        session.name.clone(),
                        session.lifecycle.state,
                        session.lifecycle.reason.clone(),
                    ));
                }
            }
        }
        if targets.is_empty() {
            return Err(WaitRouteError::NotFound("No matching sessions".to_string()));
        }

        let timeout_secs = params
            .timeout_secs
            .unwrap_or(WAIT_DEFAULT_TIMEOUT_SECS)
            .clamp(WAIT_MIN_TIMEOUT_SECS, WAIT_MAX_TIMEOUT_SECS);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);

        let mut matched: Vec<WaitMatch> = Vec::new();
        let mut matched_ids: HashSet<String> = HashSet::new();
        for (id, name, state, reason) in &targets {
            if wait_lifecycle_matches(*state, reason.as_deref()) {
                matched.push(
                    self.build_wait_match(id, name.clone(), wait_state_str(*state))
                        .await,
                );
                matched_ids.insert(id.clone());
            }
        }

        let target_names: HashMap<String, Option<String>> = targets
            .iter()
            .map(|(id, name, _, _)| (id.clone(), name.clone()))
            .collect();

        loop {
            if (!params.all && !matched.is_empty())
                || (params.all && matched.len() == targets.len())
            {
                return Ok(WaitResult {
                    matched,
                    timed_out: false,
                });
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Ok(WaitResult {
                    matched,
                    timed_out: true,
                });
            }
            use tokio::sync::broadcast::error::RecvError;
            match tokio::time::timeout(remaining, rx.recv()).await {
                Err(_) => {
                    return Ok(WaitResult {
                        matched,
                        timed_out: true,
                    });
                }
                Ok(Err(RecvError::Closed)) => {
                    return Ok(WaitResult {
                        matched,
                        timed_out: true,
                    });
                }
                Ok(Err(RecvError::Lagged(_))) => {
                    // Dropped events: re-read the store for every unmatched target.
                    let targets_snapshot: Vec<(String, Option<String>)> = targets
                        .iter()
                        .map(|(id, name, _, _)| (id.clone(), name.clone()))
                        .collect();
                    for (id, name) in targets_snapshot {
                        if matched_ids.contains(&id) {
                            continue;
                        }
                        match self.store.find_session(&id).await {
                            None => {
                                matched.push(WaitMatch {
                                    id: id.clone(),
                                    name,
                                    state: "deleted".to_string(),
                                    output_tail: String::new(),
                                });
                                matched_ids.insert(id);
                            }
                            Some((_, session)) => {
                                if wait_lifecycle_matches(
                                    session.lifecycle.state,
                                    session.lifecycle.reason.as_deref(),
                                ) {
                                    matched.push(
                                        self.build_wait_match(
                                            &id,
                                            name,
                                            wait_state_str(session.lifecycle.state),
                                        )
                                        .await,
                                    );
                                    matched_ids.insert(id);
                                }
                            }
                        }
                    }
                }
                Ok(Ok(ServerEvent::SessionState {
                    session_id,
                    state,
                    reason,
                })) => {
                    if matched_ids.contains(&session_id) {
                        continue;
                    }
                    let Some(name) = target_names.get(&session_id) else {
                        continue;
                    };
                    if wait_lifecycle_matches(state, reason.as_deref()) {
                        matched.push(
                            self.build_wait_match(&session_id, name.clone(), wait_state_str(state))
                                .await,
                        );
                        matched_ids.insert(session_id);
                    }
                }
                Ok(Ok(ServerEvent::SessionDeleted { session_id })) => {
                    if matched_ids.contains(&session_id) {
                        continue;
                    }
                    let Some(name) = target_names.get(&session_id) else {
                        continue;
                    };
                    matched.push(WaitMatch {
                        id: session_id.clone(),
                        name: name.clone(),
                        state: "deleted".to_string(),
                        output_tail: String::new(),
                    });
                    matched_ids.insert(session_id);
                }
                Ok(Ok(_)) => {}
            }
        }
    }

    /// `POST /sessions` — draft branch and normal create. Returns the created
    /// session/draft (wire shape) on success.
    pub async fn create_session(
        &self,
        body: &serde_json::Value,
    ) -> Result<SessionOrDraft, CreateError> {
        self.create_session_with_caller(body, None).await
    }

    pub async fn create_session_with_caller(
        &self,
        body: &serde_json::Value,
        caller_session_id: Option<&str>,
    ) -> Result<SessionOrDraft, CreateError> {
        if body.get("state").and_then(|v| v.as_str()) == Some("drafting") {
            return self.create_draft_session(body).await;
        }
        let parsed: CreateSessionBody = serde_json::from_value(body.clone())
            .map_err(|e| CreateError::Validation(format!("Validation error: {e}")))?;
        self.create_normal_session(parsed, caller_session_id).await
    }

    async fn create_draft_session(
        &self,
        body: &serde_json::Value,
    ) -> Result<SessionOrDraft, CreateError> {
        let draft: CreateDraftSessionBody = serde_json::from_value(body.clone())
            .map_err(|e| CreateError::Validation(format!("Validation error: {e}")))?;
        let session_type = draft.r#type;

        if draft.target == Some(DraftTarget::Global) {
            let session_id = generate_session_id("global", session_type);
            let row = GlobalDraftRow {
                id: session_id.clone(),
                draft_prompt: draft.draft_prompt.clone(),
                draft_config: draft
                    .draft_config
                    .as_ref()
                    .and_then(|v| serde_json::to_string(v).ok()),
                name: None,
                name_source: None,
                sort_order: Some(ms_now() as f64),
                created_at: now_iso(),
            };
            self.store
                .add_global_draft(&row)
                .await
                .map_err(create_err)?;
            let global_draft = serialize_global_draft(&row);
            self.broadcaster.send(ServerEvent::SessionCreated {
                session_id,
                project_id: None,
                vibe_id: None,
                worktree_id: None,
                session_type: session_type_str(session_type).to_string(),
                mode: None,
                snapshot: Some((&global_draft).into()),
                parent_session_id: None,
            });
            return Ok(SessionOrDraft::GlobalDraft(global_draft));
        }

        let (derived_project_id, derived_worktree_id) = if let Some(wt_id) = &draft.worktree_id {
            let (project, _) = find_worktree_context(&self.store, wt_id)
                .await
                .ok_or_else(|| CreateError::NotFound(format!("Worktree '{wt_id}' not found")))?;
            (Some(project.id), Some(wt_id.clone()))
        } else {
            (draft.project_id.clone(), None)
        };

        let project_id = derived_project_id.ok_or_else(|| {
            CreateError::Validation(
                "projectId or worktreeId is required for draft sessions".to_string(),
            )
        })?;
        if self.store.get_project(&project_id).await.is_none() {
            return Err(CreateError::NotFound(format!(
                "Project '{project_id}' not found"
            )));
        }

        let session_id = generate_session_id(&project_id, session_type);
        let mut record = draft_session_record(
            &session_id,
            &project_id,
            &derived_worktree_id,
            session_type,
            &draft,
        );

        if let Some(wt_id) = &derived_worktree_id {
            let wt_id_c = wt_id.clone();
            let rec = record.clone();
            let updated = self
                .store
                .mutate_project(&project_id, move |p| {
                    for w in &mut p.worktrees {
                        if w.id == wt_id_c {
                            w.sessions.push(rec.clone());
                            return Ok(p.clone());
                        }
                    }
                    Err(vst_store::StoreError::Mutation(format!(
                        "worktree '{wt_id_c}' not found in project"
                    )))
                })
                .await
                .map_err(create_err)?;
            if !record.dir.is_empty() {
                let scope_root = Paths::default().worktree_path(&project_id, wt_id);
                let sessions = updated
                    .worktrees
                    .iter()
                    .find(|w| &w.id == wt_id)
                    .map(|w| w.sessions.as_slice())
                    .unwrap_or(&[]);
                crate::folders::clear_hidden_folder_and_broadcast(
                    &self.store,
                    &self.broadcaster,
                    vst_types::rest::folders::FolderBaseKind::Worktree,
                    wt_id,
                    &scope_root,
                    &record.dir,
                    sessions,
                )
                .await;
            }
        } else {
            let mut rec = record.clone();
            let updated = self
                .store
                .mutate_project(&project_id, move |p| {
                    // A worktree-list draft goes on top of that list (computed on
                    // the live project); direct/tab drafts keep their own slot.
                    if in_worktree_list_scope(&rec) {
                        rec.sort_order = top_worktree_scope_sort_order(p);
                    }
                    p.direct_sessions.push(rec.clone());
                    Ok(p.clone())
                })
                .await
                .map_err(create_err)?;
            if let Some(saved) = updated.direct_sessions.iter().find(|s| s.id == record.id) {
                record.sort_order = saved.sort_order;
            }
            if !record.dir.is_empty() {
                let scope_root = PathBuf::from(&updated.absolute_path);
                crate::folders::clear_hidden_folder_and_broadcast(
                    &self.store,
                    &self.broadcaster,
                    vst_types::rest::folders::FolderBaseKind::Project,
                    &project_id,
                    &scope_root,
                    &record.dir,
                    &updated.direct_sessions,
                )
                .await;
            }
        }

        let serialized = serialize_session(derived_worktree_id.as_deref(), &project_id, &record);
        self.broadcaster.send(ServerEvent::SessionCreated {
            session_id: session_id.clone(),
            project_id: Some(project_id.clone()),
            vibe_id: None,
            worktree_id: derived_worktree_id.clone(),
            session_type: session_type_str(session_type).to_string(),
            mode: None,
            snapshot: Some((&serialized).into()),
            parent_session_id: None,
        });

        Ok(SessionOrDraft::Session(serialized))
    }

    async fn create_normal_session(
        &self,
        mut data: CreateSessionBody,
        caller_session_id: Option<&str>,
    ) -> Result<SessionOrDraft, CreateError> {
        let r#type = data.r#type;
        let prompt = data.prompt.clone();
        let mut mode_id = data.mode_id.clone();
        let mut cli = data.cli;
        let mut model = data.model.clone();
        let mut inherited_channel: Option<Channel> = None;
        let modes = load_modes();
        let vibe_target = data.target == Some(CreateTarget::Vibe) || data.vibe_id.is_some();
        let is_direct = data.target == Some(CreateTarget::Direct) || data.worktree_id.is_none();
        if let Some(source_agent_id) = &data.source_agent_id {
            if let Some(source) = find_session_context(&self.store, source_agent_id).await {
                match &source {
                    SessionContext::Worktree { session, .. }
                    | SessionContext::Direct { session, .. }
                    | SessionContext::Vibe { session, .. } => {
                        if mode_id.is_none() && cli.is_none() {
                            cli = session.cli;
                            mode_id = usable_default_mode(&modes, session.mode_id.clone(), cli);
                        }
                        if model.is_none() && data.mode_id.is_none() && data.cli.is_none() {
                            model = session.model_override.clone();
                        }
                        // `dir` is relative to the parent's base: it means
                        // nothing in another worktree, project or Vibe.
                        let same_base = !vibe_target
                            && match &source {
                                SessionContext::Worktree { worktree, .. } => {
                                    !is_direct && data.worktree_id.as_ref() == Some(&worktree.id)
                                }
                                SessionContext::Direct { project, .. } => {
                                    is_direct && data.project_id.as_ref() == Some(&project.id)
                                }
                                _ => false,
                            };
                        if data.dir.is_none() && same_base && !session.dir.is_empty() {
                            data.dir = Some(session.dir.clone());
                        }
                        if data.channel.is_none() {
                            let parent_setup = self.resolve_session_setup(session);
                            let parent_cli = parent_setup.harness_known.then_some(parent_setup.cli);
                            let child_cli =
                                resolve_create_setup(&modes, mode_id.as_deref(), cli, None)
                                    .ok()
                                    .map(|s| s.cli);
                            if child_cli.is_some() && child_cli == parent_cli {
                                let child_supports_json = child_cli
                                    .map(|c| resolve_plugin(c).supports_json())
                                    .unwrap_or(true);
                                if !(session.channel == Some(Channel::Json) && !child_supports_json)
                                {
                                    inherited_channel = session.channel;
                                }
                            }
                        }
                    }
                    SessionContext::Global { .. } => {}
                }
            }
        }

        if vibe_target && mode_id.is_none() && cli.is_none() {
            if let Some(vid) = &data.vibe_id {
                if let Some(v) = self.store.get_vibe(vid).await {
                    cli = Some(v.default_cli);
                    mode_id = usable_default_mode(&modes, v.default_mode_id.clone(), cli);
                    if model.is_none() {
                        model = v.default_model.clone();
                    }
                } else {
                    return Err(CreateError::NotFound(format!("Vibe '{vid}' not found")));
                }
            }
        }

        let create_setup = if r#type == SessionType::Agent {
            let setup = resolve_create_setup(&modes, mode_id.as_deref(), cli, model).map_err(
                |e| match e {
                    CreateSetupError::ModeNotFound(id) => {
                        CreateError::Validation(mode_not_found_message(&id))
                    }
                    CreateSetupError::CliMismatch { .. } => {
                        CreateError::Validation("mode_cli_mismatch".to_string())
                    }
                    CreateSetupError::MissingModeOrCli => CreateError::Validation(
                        "'modeId' or 'cli' is required for agent sessions".to_string(),
                    ),
                },
            )?;
            mode_id = setup.mode_id.clone();
            Some(setup)
        } else {
            None
        };

        let resolved_channel = data.channel.or(inherited_channel);
        let no_channel = resolved_channel.is_none();
        let no_use_tmux = data.use_tmux.is_none();
        let defaulted_channel = if no_channel && no_use_tmux {
            Some(if r#type == SessionType::Terminal {
                Channel::Tmux
            } else {
                let overrides = load_default_channel_overrides();
                create_setup
                    .as_ref()
                    .map(|s| {
                        resolve_effective_default_channel(
                            &overrides,
                            s.cli,
                            &*resolve_plugin(s.cli),
                        )
                    })
                    .unwrap_or(Channel::Json)
            })
        } else {
            None
        };
        let use_tmux = if let Some(c) = resolved_channel {
            c == Channel::Tmux
        } else if let Some(c) = defaulted_channel {
            c == Channel::Tmux
        } else {
            resolve_use_tmux(data.use_tmux)
        };
        let channel = defaulted_channel
            .or(resolved_channel)
            .unwrap_or_else(|| resolve_channel(use_tmux, false));
        let is_json = channel == Channel::Json;

        if is_json && r#type == SessionType::Agent {
            if let Some(ref s) = create_setup {
                if let Some(cli) = json_unsupported_for_cli(s.cli) {
                    return Err(CreateError::Validation(format!(
                        "{} does not support JSON chat mode",
                        cli_name(cli)
                    )));
                }
            }
        }

        if vibe_target {
            return self
                .create_vibe_session(
                    &data,
                    r#type,
                    mode_id,
                    create_setup.as_ref(),
                    prompt,
                    use_tmux,
                    channel,
                    is_json,
                    caller_session_id,
                )
                .await;
        }
        let (stored_permission_choice, permission_clamped) = if r#type == SessionType::Agent {
            if let Some(ref s) = create_setup {
                let wt_for_perm = if is_direct {
                    None
                } else {
                    data.worktree_id.as_deref()
                };
                crate::permission_routes::validate_new_launch_permissions(
                    &self.store,
                    caller_session_id,
                    data.permission_choice.unwrap_or_default(),
                    wt_for_perm,
                    resolve_plugin(s.cli).as_ref(),
                    channel,
                )
                .await
                .map_err(|e| match e {
                    crate::permission_routes::PermissionRouteError::AskUnsupported(m) => {
                        CreateError::AskUnsupported(m)
                    }
                    other => CreateError::Internal(format!("{other:?}")),
                })?
            } else {
                (vst_types::PermissionChoice::Inherit, false)
            }
        } else {
            (vst_types::PermissionChoice::Inherit, false)
        };

        let mut res = if is_direct {
            self.create_direct_session(
                &data,
                r#type,
                mode_id,
                create_setup.as_ref(),
                prompt,
                use_tmux,
                channel,
                is_json,
                stored_permission_choice,
            )
            .await
        } else {
            self.create_worktree_session(
                &data,
                r#type,
                mode_id,
                create_setup.as_ref(),
                prompt,
                use_tmux,
                channel,
                is_json,
                stored_permission_choice,
            )
            .await
        }?;
        if permission_clamped {
            if let SessionOrDraft::Session(ref mut s) = res {
                s.permission_clamped = Some(true);
            }
        }
        Ok(res)
    }

    /// Resolve + validate the account a session being created runs under
    /// (A3.7a). A non-agent session has no CLI, so it is always the System
    /// login.
    pub(crate) fn new_session_account(
        &self,
        r#type: SessionType,
        cli: Option<CliId>,
        explicit: Option<&str>,
        parent: Option<&SessionRecord>,
    ) -> Result<Option<String>, CreateError> {
        if r#type != SessionType::Agent {
            return Ok(None);
        }
        let Some(cli) = cli else {
            return Ok(None);
        };
        account_sessions::new_session_account(
            self.accounts.as_ref(),
            cli.as_str(),
            explicit,
            parent,
        )
        .map_err(CreateError::Account)
    }

    /// The 8 parameters mirror the TS `POST /sessions` direct arm's destructured
    /// create inputs; a params struct is deferred (07a continuation scope).
    #[allow(clippy::too_many_arguments)]
    async fn create_direct_session(
        &self,
        data: &CreateSessionBody,
        r#type: SessionType,
        mode_id: Option<String>,
        create_setup: Option<&ResolvedCreateSetup>,
        prompt: Option<String>,
        use_tmux: bool,
        channel: Channel,
        is_json: bool,
        stored_permission_choice: vst_types::PermissionChoice,
    ) -> Result<SessionOrDraft, CreateError> {
        // `onlyIfNone` (terminals only): hold the lock across check → spawn →
        // persist, then hand back the live terminal if one already exists.
        let guarded = r#type == SessionType::Terminal && data.only_if_none == Some(true);
        let _create_guard = lock_if_guarded(guarded).await;
        let project_id = data.project_id.clone().ok_or_else(|| {
            CreateError::Validation("projectId is required for direct sessions".to_string())
        })?;
        let project =
            self.store.get_project(&project_id).await.ok_or_else(|| {
                CreateError::NotFound(format!("Project '{project_id}' not found"))
            })?;
        // A direct session has no parent: explicit pick, else the CLI default.
        let account_id = self.new_session_account(
            r#type,
            create_setup.map(|s| s.cli),
            data.account_id.as_deref(),
            None,
        )?;
        let scope_root = PathBuf::from(&project.absolute_path);
        let dir = vst_agents::context::ensure_dir(&scope_root, data.dir.as_deref().unwrap_or(""))
            .map_err(|e| CreateError::Validation(e.code().to_string()))?;
        if guarded {
            if let Some(existing) = find_live_terminal_in_dir(&project.direct_sessions, &dir) {
                return Ok(SessionOrDraft::Session(serialize_session(
                    None,
                    &project.id,
                    existing,
                )));
            }
        }

        let session_id = generate_session_id(&project_id, r#type);
        let tmux_name = if use_tmux {
            vst_git::session_id::tmux_name_for_session(&session_id)
        } else {
            format!("__direct__-{session_id}")
        };
        let next_direct_seq = project.direct_session_seq.unwrap_or(0) + 1;
        let (session_name, name_source) = derive_name(
            &data.name,
            r#type,
            &prompt,
            NameFallback::Direct(next_direct_seq),
        );

        let mut record = SessionRecord {
            id: session_id.clone(),
            worktree_id: None,
            home: vst_types::HomeId::Project(project.id.clone()),
            is_main: false,
            sort_order: ms_now() as f64,
            r#type,
            mode_id: if r#type == SessionType::Agent {
                mode_id.clone()
            } else {
                None
            },
            mode_icon: if r#type == SessionType::Agent {
                create_setup.and_then(|s| s.mode_icon.clone())
            } else {
                None
            },
            account_id,
            name: Some(session_name),
            name_source,
            tmux_name,
            use_tmux,
            channel: Some(channel),
            lifecycle: SessionLifecycle {
                state: LifecycleState::NotStarted,
                reason: None,
                last_transition_at: now_iso(),
            },
            draft_prompt: None,
            draft_config: None,
            initial_prompt: if r#type == SessionType::Agent {
                prompt.clone()
            } else {
                None
            },
            parent_session_id: data.source_agent_id.clone(),
            transcript_ref: transcript_ref_for_direct(project_id.clone(), &session_id, is_json),
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: if r#type == SessionType::Agent {
                create_setup.and_then(|s| s.model_override.clone())
            } else {
                None
            },
            pinned_at: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: dir.clone(),
            cli: if r#type == SessionType::Agent {
                create_setup.map(|s| s.cli)
            } else {
                None
            },
            last_turn_ended_at: None,
            last_viewed_at: None,
        };

        if r#type == SessionType::Terminal {
            let cwd = vst_agents::context::join_scope_dir(&scope_root, &dir)
                .display()
                .to_string();
            let res = self
                .spawn_terminal(&project, &record, Some(&cwd), use_tmux)
                .await;
            match res {
                Ok(()) => {
                    record.lifecycle = SessionLifecycle {
                        state: LifecycleState::Working,
                        reason: None,
                        last_transition_at: now_iso(),
                    };
                }
                Err(e) => {
                    return Err(CreateError::Internal(format!(
                        "Failed to spawn terminal: {e}"
                    )));
                }
            }
        }

        let rec = record.clone();
        let seq = next_direct_seq;
        let updated_project = self
            .store
            .mutate_project(&project.id, move |p| {
                p.direct_session_seq = Some(seq);
                p.direct_sessions.push(rec.clone());
                Ok(p.clone())
            })
            .await
            .inspect_err(|_| self.live.stop_processes(&record, &self.tmux))
            .map_err(create_err)?;

        crate::folders::clear_hidden_folder_and_broadcast(
            &self.store,
            &self.broadcaster,
            vst_types::rest::folders::FolderBaseKind::Project,
            &project.id,
            &scope_root,
            &dir,
            &updated_project.direct_sessions,
        )
        .await;

        if stored_permission_choice != vst_types::PermissionChoice::Inherit {
            self.store
                .set_session_permission_choice(&session_id, stored_permission_choice)
                .await
                .map_err(create_err)?;
        }

        let serialized = serialize_session(None, &project.id, &record);
        self.broadcaster.send(ServerEvent::SessionCreated {
            session_id: session_id.clone(),
            project_id: Some(project.id.clone()),
            vibe_id: None,
            worktree_id: None,
            session_type: session_type_str(r#type).to_string(),
            mode: mode_id.clone(),
            snapshot: Some((&serialized).into()),
            parent_session_id: record.parent_session_id.clone(),
        });

        if data.space_id.is_some() || record.parent_session_id.is_some() {
            let spaces =
                vst_spaces::SpaceService::new(self.store.clone(), self.broadcaster.clone());
            if let Some(ref sid) = data.space_id {
                spaces.join_session(sid, &session_id).await;
            }
            if let Some(ref pid) = record.parent_session_id {
                spaces.join_parent_spaces(pid, &session_id).await;
            }
        }

        if r#type == SessionType::Agent {
            let opts = SpawnChannelOpts {
                project: project.clone(),
                worktree: None,
                session: record.clone(),
                prompt: prompt.clone(),
                daemon_port: self.daemon_port,
                skip_auto_turn: data.skip_auto_turn.unwrap_or(false),
                launch_kind: vst_agents::permissions::LaunchKind::New,
            };
            let routes = self.clone();
            tokio::spawn(async move {
                routes.spawn_new_session_for_channel(opts).await;
            });
        }

        Ok(SessionOrDraft::Session(serialized))
    }

    /// See `create_direct_session`'s comment on the parameter count.
    #[allow(clippy::too_many_arguments)]
    async fn create_worktree_session(
        &self,
        data: &CreateSessionBody,
        r#type: SessionType,
        mode_id: Option<String>,
        create_setup: Option<&ResolvedCreateSetup>,
        prompt: Option<String>,
        use_tmux: bool,
        channel: Channel,
        is_json: bool,
        stored_permission_choice: vst_types::PermissionChoice,
    ) -> Result<SessionOrDraft, CreateError> {
        let worktree_id = data.worktree_id.clone().ok_or_else(|| {
            CreateError::Validation("worktreeId is required for worktree sessions".to_string())
        })?;
        // `onlyIfNone` — see `create_direct_session`.
        let guarded = r#type == SessionType::Terminal && data.only_if_none == Some(true);
        let _create_guard = lock_if_guarded(guarded).await;
        let (project, worktree) = find_worktree_context(&self.store, &worktree_id)
            .await
            .ok_or_else(|| CreateError::NotFound(format!("Worktree '{worktree_id}' not found")))?;
        let scope_root = Paths::default().worktree_path(&project.id, &worktree.id);
        // Explicit pick, else the subagent's parent (source agent), else the
        // worktree's main session (new tab), else the CLI default (Decision 11).
        let parent = match &data.source_agent_id {
            Some(id) => session_record_by_id(&self.store, id).await,
            None => worktree.sessions.iter().find(|s| s.is_main).cloned(),
        };
        let account_id = self.new_session_account(
            r#type,
            create_setup.map(|s| s.cli),
            data.account_id.as_deref(),
            parent.as_ref(),
        )?;

        // Nothing below refuses, so a refused create leaves no folder behind.
        let dir = vst_agents::context::ensure_dir(&scope_root, data.dir.as_deref().unwrap_or(""))
            .map_err(|e| CreateError::Validation(e.code().to_string()))?;
        if guarded {
            if let Some(existing) = find_live_terminal_in_dir(&worktree.sessions, &dir) {
                return Ok(SessionOrDraft::Session(serialize_session(
                    Some(&worktree_id),
                    &project.id,
                    existing,
                )));
            }
        }

        let session_id = generate_session_id(&worktree_id, r#type);
        let tmux_name = if use_tmux {
            vst_git::session_id::tmux_name_for_session(&session_id)
        } else {
            format!("__direct__-{session_id}")
        };

        let mut next_terminal_seq: Option<i64> = None;
        let mut next_agent_seq: Option<i64> = None;
        let (session_name, name_source) = {
            if let Some(n) = data.name.as_ref().filter(|n| !n.is_empty()) {
                (n.clone(), Some(SessionNameSource::User))
            } else if r#type == SessionType::Agent
                && prompt.as_deref().is_some_and(|p| !p.is_empty())
            {
                let slug = slugify_prompt(prompt.as_deref().unwrap_or(""));
                if !slug.is_empty() {
                    (slug, Some(SessionNameSource::Auto))
                } else {
                    let seq = worktree.agent_seq.unwrap_or(0) + 1;
                    next_agent_seq = Some(seq);
                    (format!("Agent {seq}"), None)
                }
            } else if r#type == SessionType::Terminal {
                let seq = worktree.terminal_seq.unwrap_or(0) + 1;
                next_terminal_seq = Some(seq);
                (format!("Terminal {seq}"), None)
            } else {
                let seq = worktree.agent_seq.unwrap_or(0) + 1;
                next_agent_seq = Some(seq);
                (format!("Agent {seq}"), None)
            }
        };
        if r#type == SessionType::Agent && next_agent_seq.is_none() {
            next_agent_seq = Some(worktree.agent_seq.unwrap_or(0) + 1);
        }

        let mut record = SessionRecord {
            id: session_id.clone(),
            worktree_id: Some(worktree_id.clone()),
            home: vst_types::HomeId::Project(project.id.clone()),
            is_main: false,
            sort_order: ms_now() as f64,
            r#type,
            mode_id: if r#type == SessionType::Agent {
                mode_id.clone()
            } else {
                None
            },
            mode_icon: if r#type == SessionType::Agent {
                create_setup.and_then(|s| s.mode_icon.clone())
            } else {
                None
            },
            account_id,
            name: Some(session_name),
            name_source,
            tmux_name,
            use_tmux,
            channel: Some(channel),
            transcript_ref: transcript_ref_for_worktree(
                project.id.clone(),
                &worktree_id,
                &session_id,
                is_json,
            ),
            lifecycle: SessionLifecycle {
                state: LifecycleState::NotStarted,
                reason: None,
                last_transition_at: now_iso(),
            },
            draft_prompt: None,
            draft_config: None,
            initial_prompt: if r#type == SessionType::Agent {
                prompt.clone()
            } else {
                None
            },
            parent_session_id: data.source_agent_id.clone(),
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: if r#type == SessionType::Agent {
                create_setup.and_then(|s| s.model_override.clone())
            } else {
                None
            },
            pinned_at: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: dir.clone(),
            cli: if r#type == SessionType::Agent {
                create_setup.map(|s| s.cli)
            } else {
                None
            },
            last_turn_ended_at: None,
            last_viewed_at: None,
        };

        if r#type == SessionType::Terminal {
            let wt_path = vst_agents::context::join_scope_dir(&scope_root, &dir)
                .display()
                .to_string();
            let res = self
                .spawn_terminal(&project, &record, Some(&wt_path), use_tmux)
                .await;
            match res {
                Ok(()) => {
                    record.lifecycle = SessionLifecycle {
                        state: LifecycleState::Working,
                        reason: None,
                        last_transition_at: now_iso(),
                    };
                }
                Err(e) => {
                    return Err(CreateError::Internal(format!(
                        "Failed to spawn terminal: {e}"
                    )));
                }
            }
        }

        let rec = record.clone();
        let wt_id = worktree_id.clone();
        let term_seq = next_terminal_seq;
        let agent_seq = next_agent_seq;
        let updated_project = self
            .store
            .mutate_project(&project.id, move |p| {
                for w in &mut p.worktrees {
                    if w.id == wt_id {
                        if let Some(t) = term_seq {
                            w.terminal_seq = Some(t);
                        }
                        if let Some(a) = agent_seq {
                            w.agent_seq = Some(a);
                        }
                        w.sessions.push(rec.clone());
                        return Ok(p.clone());
                    }
                }
                Err(vst_store::StoreError::Mutation(format!(
                    "worktree '{wt_id}' not found in project"
                )))
            })
            .await
            // Deleted while the terminal spawned: nothing else can stop it.
            .inspect_err(|_| self.live.stop_processes(&record, &self.tmux))
            .map_err(create_err)?;

        let wt_sessions = updated_project
            .worktrees
            .iter()
            .find(|w| w.id == worktree_id)
            .map(|w| w.sessions.as_slice())
            .unwrap_or(&[]);
        crate::folders::clear_hidden_folder_and_broadcast(
            &self.store,
            &self.broadcaster,
            vst_types::rest::folders::FolderBaseKind::Worktree,
            &worktree_id,
            &scope_root,
            &dir,
            wt_sessions,
        )
        .await;

        if stored_permission_choice != vst_types::PermissionChoice::Inherit {
            self.store
                .set_session_permission_choice(&session_id, stored_permission_choice)
                .await
                .map_err(create_err)?;
        }

        // This is the "new agent tab inside an already-open worktree" path —
        // a live TabsStrip is almost certainly already mounted and listening
        // for this exact broadcast (bug #3: previously silently dropped
        // twice over, both by the subscriber-only routing this event never
        // qualified for, and by the missing `snapshot` every listener gates
        // on — see `spawn_event_fanout`'s and `SessionCreated`'s comments).
        let serialized = serialize_session(Some(&worktree_id), &project.id, &record);
        self.broadcaster.send(ServerEvent::SessionCreated {
            session_id: session_id.clone(),
            project_id: Some(project.id.clone()),
            vibe_id: None,
            worktree_id: Some(worktree_id.clone()),
            session_type: session_type_str(r#type).to_string(),
            mode: mode_id.clone(),
            snapshot: Some((&serialized).into()),
            parent_session_id: record.parent_session_id.clone(),
        });

        if data.space_id.is_some() || record.parent_session_id.is_some() {
            let spaces =
                vst_spaces::SpaceService::new(self.store.clone(), self.broadcaster.clone());
            if let Some(ref sid) = data.space_id {
                spaces.join_session(sid, &session_id).await;
            }
            if let Some(ref pid) = record.parent_session_id {
                spaces.join_parent_spaces(pid, &session_id).await;
            }
        }

        if r#type == SessionType::Agent {
            let opts = SpawnChannelOpts {
                project: project.clone(),
                worktree: Some(worktree.clone()),
                session: record.clone(),
                prompt: prompt.clone(),
                daemon_port: self.daemon_port,
                skip_auto_turn: data.skip_auto_turn.unwrap_or(false),
                launch_kind: vst_agents::permissions::LaunchKind::New,
            };
            let routes = self.clone();
            tokio::spawn(async move {
                routes.spawn_new_session_for_channel(opts).await;
            });
        }

        Ok(SessionOrDraft::Session(serialized))
    }

    /// Spawn a terminal session's TTY (tmux or direct pty). Mirrors the
    /// type=terminal branch of `POST /sessions`.
    async fn spawn_terminal(
        &self,
        project: &ProjectRecord,
        session: &SessionRecord,
        worktree_path: Option<&str>,
        use_tmux: bool,
    ) -> Result<(), String> {
        let cwd = worktree_path
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(&project.absolute_path));
        if use_tmux {
            self.tmux
                .new_session(&NewSessionOptions {
                    name: session.tmux_name.clone(),
                    cwd: Some(cwd),
                    env: HashMap::new(),
                    command: None,
                    remain_on_exit: false,
                })
                .map_err(|e| e.to_string())
        } else {
            let handle = spawn_child(SpawnChildOptions {
                command: std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string()),
                args: vec![],
                cwd,
                env: HashMap::new(),
                cols: 80,
                rows: 24,
                session_id: session.id.clone(),
                home: session.home.clone(),
                worktree_id: None,
            })
            .map_err(|e| e.to_string())?;
            self.live.register_direct_pty(&session.id, handle);
            Ok(())
        }
    }

    /// `spawnNewSessionForChannel` — branch a freshly-created agent session's
    /// runtime on its channel: JSON never spawns a TTY at create; tmux/pty go
    /// through the guarded spawn jobs.
    pub async fn spawn_new_session_for_channel(&self, opts: SpawnChannelOpts) {
        let _ = self.spawn_new_session_for_channel_checked(opts).await;
    }

    /// [`spawn_new_session_for_channel`](Self::spawn_new_session_for_channel)
    /// reporting how the launch ended. A JSON target spawns nothing at create
    /// (its turn 1 is enqueued detached), so it is `Delivered` at once.
    pub async fn spawn_new_session_for_channel_checked(
        &self,
        opts: SpawnChannelOpts,
    ) -> Result<Launch, String> {
        let is_json = opts.session.channel == Some(Channel::Json);
        if is_json {
            if opts.skip_auto_turn {
                return Ok(Launch::Delivered);
            }
            let routes = self.clone();
            let registry = self.json_registry.clone();
            tokio::spawn(async move {
                start_json_create_turn(
                    StartJsonCreateTurnOpts {
                        review: None,
                        turn_id: None,
                        silent: false,
                        session_id: opts.session.id.clone(),
                        prompt: opts.prompt.clone(),
                        daemon_port: opts.daemon_port,
                        store: routes.store.clone(),
                        broadcaster: routes.broadcaster.clone(),
                    },
                    &registry,
                )
                .await;
            });
            return Ok(Launch::Delivered);
        }
        if opts.worktree.is_some() {
            self.run_agent_spawn_job(opts).await
        } else {
            self.run_direct_agent_spawn_job(opts).await
        }
    }

    async fn run_agent_spawn_job(&self, opts: SpawnChannelOpts) -> Result<Launch, String> {
        let spawned = opts.session.clone();
        let Some(_lock) = begin_spawn(&self.store, &self.live, &self.tmux, &spawned).await else {
            return Ok(Launch::NotDelivered);
        };
        let result = self.try_run_agent_spawn_job(opts).await;
        self.finish_spawn_job(&spawned, result).await
    }

    async fn run_direct_agent_spawn_job(&self, opts: SpawnChannelOpts) -> Result<Launch, String> {
        let spawned = opts.session.clone();
        let Some(_lock) = begin_spawn(&self.store, &self.live, &self.tmux, &spawned).await else {
            return Ok(Launch::NotDelivered);
        };
        let result = self.try_run_direct_agent_spawn_job(opts).await;
        self.finish_spawn_job(&spawned, result).await
    }

    pub(crate) async fn finish_spawn_job(
        &self,
        spawned: &SessionRecord,
        result: Result<(), String>,
    ) -> Result<Launch, String> {
        let wanted = finish_spawn(
            &self.store,
            &self.broadcaster,
            &self.live,
            &self.tmux,
            spawned,
            result.clone().map(|()| None),
        )
        .await;
        result.map(|()| match wanted {
            true => Launch::Delivered,
            false => Launch::NotDelivered,
        })
    }

    async fn try_run_agent_spawn_job(&self, opts: SpawnChannelOpts) -> Result<(), String> {
        let setup = self.resolve_session_setup(&opts.session);
        if !setup.harness_known {
            return Err("Session has no mode or cli".to_string());
        }
        let plugin = resolve_plugin(setup.cli);
        let worktree = opts
            .worktree
            .clone()
            .ok_or_else(|| "worktree context missing".to_string())?;
        let built = build_prompt(&BuildPromptInput {
            project: opts.project.clone(),
            worktree: worktree.clone(),
            dir: opts.session.dir.clone(),
            mode_context: setup.instructions.clone(),
            user_prompt: opts.prompt.clone(),
            rich_chat: false,
            self_name: resolve_self_name(&opts.session, Some(&worktree)),
            project_icon: wants_project_icon(&opts.session, &opts.project),
        });
        let channel = session_channel(opts.session.channel, Some(opts.session.use_tmux));
        let permission = vst_agents::permissions::resolve_launch_level(
            &self.store,
            &opts.session.id,
            Some(&worktree.id),
            plugin.ask_support(channel),
            opts.launch_kind,
        )
        .await?;
        let captured_chat_id = spawn_session(&SpawnSessionOpts {
            project: &opts.project,
            worktree: Some(&worktree),
            session: &opts.session,
            plugin: &*plugin,
            daemon_port: opts.daemon_port,
            system_prompt: built.system_prompt,
            task_prompt: built.task_prompt,
            model: setup.model,
            tmux: &self.tmux,
            live: &self.live,
            accounts: self.accounts_port(),
            permission,
        })
        .await?;
        let _ = self
            .store
            .set_launched_permission_level(&opts.session.id, permission)
            .await;
        if let Some(id) = captured_chat_id {
            self.persist_agent_chat_id(&opts.session.id, id).await;
        }
        Ok(())
    }

    async fn try_run_direct_agent_spawn_job(&self, opts: SpawnChannelOpts) -> Result<(), String> {
        let setup = self.resolve_session_setup(&opts.session);
        if !setup.harness_known {
            return Err("Session has no mode or cli".to_string());
        }
        let plugin = resolve_plugin(setup.cli);
        let built = build_direct_prompt(&BuildDirectPromptInput {
            project: opts.project.clone(),
            dir: opts.session.dir.clone(),
            mode_context: setup.instructions.clone(),
            user_prompt: opts.prompt.clone(),
            rich_chat: false,
            self_name: resolve_self_name(&opts.session, None),
            project_icon: wants_project_icon(&opts.session, &opts.project),
        });
        let channel = session_channel(opts.session.channel, Some(opts.session.use_tmux));
        let permission = vst_agents::permissions::resolve_launch_level(
            &self.store,
            &opts.session.id,
            None,
            plugin.ask_support(channel),
            opts.launch_kind,
        )
        .await?;
        let captured_chat_id = spawn_session(&SpawnSessionOpts {
            project: &opts.project,
            worktree: None,
            session: &opts.session,
            plugin: &*plugin,
            daemon_port: opts.daemon_port,
            system_prompt: built.system_prompt,
            task_prompt: built.task_prompt,
            model: setup.model,
            tmux: &self.tmux,
            live: &self.live,
            accounts: self.accounts_port(),
            permission,
        })
        .await?;
        let _ = self
            .store
            .set_launched_permission_level(&opts.session.id, permission)
            .await;
        if let Some(id) = captured_chat_id {
            self.persist_agent_chat_id(&opts.session.id, id).await;
        }
        Ok(())
    }

    pub(crate) async fn reap_if_retired(&self, spawned: &SessionRecord) -> Option<Retired> {
        reap_if_retired(&self.store, &self.live, &self.tmux, spawned).await
    }

    /// Self-heal a chat id captured post-spawn (`capture_chat_id`, called
    /// from `try_run_agent_spawn_job`/`try_run_direct_agent_spawn_job`,
    /// which can't mutate `session` themselves — it's borrowed immutably
    /// through `spawn_session`). Only ever writes when the field is still
    /// unset; never overwrites. See
    /// .vibekit/reports/2026-09-22-opencode-toggle-empty-then-syncs.md (B6/A2).
    pub(crate) async fn persist_agent_chat_id(&self, session_id: &str, agent_chat_id: String) {
        let Some(ctx) = find_session_context(&self.store, session_id).await else {
            return;
        };
        let sid = session_id.to_string();
        let chat_id = agent_chat_id.clone();
        match ctx {
            SessionContext::Worktree {
                project, worktree, ..
            } => {
                let wt_id = worktree.id.clone();
                let _ = self
                    .store
                    .mutate_project(&project.id, move |p| {
                        for wt in &mut p.worktrees {
                            if wt.id == wt_id {
                                for s in &mut wt.sessions {
                                    if s.id == sid && s.agent_chat_id.is_none() {
                                        s.agent_chat_id = Some(chat_id.clone());
                                    }
                                }
                            }
                        }
                        Ok(p.clone())
                    })
                    .await;
            }
            SessionContext::Direct { project, .. } => {
                let _ = self
                    .store
                    .mutate_project(&project.id, move |p| {
                        for s in &mut p.direct_sessions {
                            if s.id == sid && s.agent_chat_id.is_none() {
                                s.agent_chat_id = Some(chat_id.clone());
                            }
                        }
                        Ok(p.clone())
                    })
                    .await;
            }
            SessionContext::Vibe { vibe, .. } => {
                let _ = self
                    .store
                    .mutate_vibe(&vibe.id, move |v| {
                        for s in &mut v.chats {
                            if s.id == sid && s.agent_chat_id.is_none() {
                                s.agent_chat_id = Some(chat_id.clone());
                            }
                        }
                        Ok(v.clone())
                    })
                    .await;
            }
            SessionContext::Global { .. } => {}
        }
    }

    // ---------------------------------------------------------------------
    // Group B1: DELETE /sessions/:id, PATCH .../draft, POST .../start,
    // PATCH .../pin|rename|reorder|delink
    // ---------------------------------------------------------------------

    /// `DELETE /sessions/:id`. Global drafts are removed directly; direct
    /// sessions are plain-deleted; worktree sessions re-derive the
    /// main/promotion decision INSIDE the locked `mutate_project` callback
    /// (never off pre-lock state) — this closes the promotion race.
    pub async fn delete_session(&self, id: &str) -> Result<DeleteResult, DeleteError> {
        let (routes, id) = (self.clone(), id.to_string());
        detached(
            async move { routes.delete_session_inner(&id).await },
            DeleteError::Internal,
        )
        .await
    }

    async fn delete_session_inner(&self, id: &str) -> Result<DeleteResult, DeleteError> {
        if self.store.get_global_draft(id).await.is_some() {
            let removed = self
                .store
                .remove_global_draft(id)
                .await
                .map_err(|e| DeleteError::Internal(e.to_string()))?;
            if !removed {
                return Err(DeleteError::NotFound(format!("Session '{id}' not found")));
            }
            self.broadcaster.send(ServerEvent::SessionDeleted {
                session_id: id.to_string(),
            });
            return Ok(DeleteResult {
                promoted_session_id: None,
            });
        }

        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| DeleteError::NotFound(format!("Session '{id}' not found")))?;
        if matches!(ctx, SessionContext::Global { .. }) {
            return Err(DeleteError::NotFound(format!("Session '{id}' not found")));
        }

        match &ctx {
            SessionContext::Direct { project, session } => {
                let session = session.clone();
                let project_id = project.id.clone();
                let sid = id.to_string();
                let pid = project_id.clone();
                let removed = Arc::new(Mutex::new(None));
                let taken = removed.clone();
                self.store
                    .mutate_project(&pid, move |p| {
                        *taken.lock().unwrap() =
                            p.direct_sessions.iter().find(|s| s.id == sid).cloned();
                        p.direct_sessions.retain(|s| s.id != sid);
                        Ok(p.clone())
                    })
                    .await
                    .map_err(delete_err)?;
                // The row may have changed since the snapshot (channel switch).
                let session = removed.lock().unwrap().take().unwrap_or(session);
                self.teardown_deleted_session(&session).await;
                cleanup_direct_session_data_dir(&project_id, id);
                // No FK to cascade — drop the session's scheduled messages here.
                if self.restore_review_snapshots(id).await {
                    let _ = self.store.delete_scheduled_messages_for_session(id).await;
                }
                let _ = self.store.clear_session_permissions(id).await;
                crate::cleanup::purge_after_delete(
                    &self.store,
                    &self.broadcaster,
                    crate::cleanup::DeleteTarget::Session {
                        session_id: id,
                        scope_kind: Some(vst_types::artifacts::ScopeKind::Project),
                        scope_id: Some(&project_id),
                        dir: &session.dir,
                    },
                )
                .await;
                self.broadcaster.send(ServerEvent::SessionDeleted {
                    session_id: id.to_string(),
                });
                Ok(DeleteResult {
                    promoted_session_id: None,
                })
            }
            SessionContext::Worktree {
                project,
                worktree,
                session,
            } => {
                self.delete_worktree_session(project, worktree, session)
                    .await
            }
            SessionContext::Vibe { vibe, session } => {
                let session = session.clone();
                let vibe_id = vibe.id.clone();
                let sid = id.to_string();
                let removed = Arc::new(Mutex::new(None));
                let taken = removed.clone();
                self.store
                    .mutate_vibe(&vibe_id, move |v| {
                        *taken.lock().unwrap() = v.chats.iter().find(|s| s.id == sid).cloned();
                        v.chats.retain(|s| s.id != sid);
                        Ok(v.clone())
                    })
                    .await
                    .map_err(delete_err)?;
                let session = removed.lock().unwrap().take().unwrap_or(session);
                self.teardown_deleted_session(&session).await;
                let data_dir =
                    vst_agents::paths::Paths::default().vibe_session_data_dir(&vibe_id, id);
                let _ = std::fs::remove_dir_all(data_dir);
                if self.restore_review_snapshots(id).await {
                    let _ = self.store.delete_scheduled_messages_for_session(id).await;
                }
                let _ = self.store.clear_session_permissions(id).await;
                crate::cleanup::purge_after_delete(
                    &self.store,
                    &self.broadcaster,
                    crate::cleanup::DeleteTarget::Session {
                        session_id: id,
                        scope_kind: Some(vst_types::artifacts::ScopeKind::Vibe),
                        scope_id: Some(&vibe_id),
                        dir: &session.dir,
                    },
                )
                .await;
                self.broadcaster.send(ServerEvent::SessionDeleted {
                    session_id: id.to_string(),
                });
                Ok(DeleteResult {
                    promoted_session_id: None,
                })
            }
            SessionContext::Global { .. } => {
                Err(DeleteError::NotFound(format!("Session '{id}' not found")))
            }
        }
    }

    /// `DELETE /sessions/:id` for a worktree session — the promotion-critical
    /// path. See [`SessionRoutes::delete_session`].
    async fn delete_worktree_session(
        &self,
        project: &ProjectRecord,
        worktree: &WorktreeRecord,
        session: &SessionRecord,
    ) -> Result<DeleteResult, DeleteError> {
        const NO_SIBLING_ERROR: &str =
            "Cannot delete the main session: no other agent session exists in this worktree \
             to promote to main. Use DELETE /worktrees/:id to remove the whole worktree.";

        let id = session.id.clone();
        let wt_id = worktree.id.clone();
        let project_id = project.id.clone();

        // Fast-path pre-check OUTSIDE the lock — a pure optimization so the
        // common "main, sole session" case 400s without a DB round trip. It is
        // NOT authoritative; the real check happens inside the locked callback
        // (a false negative here only skips the optimization).
        if session.is_main {
            let has_any = worktree.sessions.iter().any(|s| {
                s.id != id
                    && s.r#type == SessionType::Agent
                    && s.archived_at.is_none()
                    && s.lifecycle.state != LifecycleState::Drafting
            });
            if !has_any {
                return Err(DeleteError::NoEligibleSibling(NO_SIBLING_ERROR.to_string()));
            }
        }

        let decision = Arc::new(Mutex::new(DeleteDecision::GenuineError));
        let decision_c = decision.clone();
        let session_id = id.clone();
        let wt_id_c = wt_id.clone();
        let removed = Arc::new(Mutex::new(None));
        let taken = removed.clone();
        let res = self
            .store
            .mutate_project(&project_id, move |p| {
                let Some(w) = p.worktrees.iter_mut().find(|x| x.id == wt_id_c) else {
                    return Err(StoreError::Mutation(format!(
                        "Worktree '{}' not found",
                        wt_id_c
                    )));
                };
                let Some(fresh) = w.sessions.iter().find(|s| s.id == session_id).cloned() else {
                    *decision_c.lock().unwrap() = DeleteDecision::SessionGone;
                    return Err(StoreError::Mutation("session gone at commit".into()));
                };
                *taken.lock().unwrap() = Some(fresh.clone());
                if !fresh.is_main {
                    w.sessions.retain(|s| s.id != session_id);
                    return Ok(p.clone());
                }
                let mut siblings: Vec<SessionRecord> = w
                    .sessions
                    .iter()
                    .filter(|s| {
                        s.id != session_id
                            && s.r#type == SessionType::Agent
                            && s.archived_at.is_none()
                            && s.lifecycle.state != LifecycleState::Drafting
                    })
                    .cloned()
                    .collect();
                siblings.sort_by(|a, b| {
                    a.sort_order
                        .partial_cmp(&b.sort_order)
                        .unwrap_or(Ordering::Equal)
                });
                let Some(promoted) = siblings.into_iter().next() else {
                    *decision_c.lock().unwrap() = DeleteDecision::NoSibling;
                    return Err(StoreError::Mutation("no eligible sibling at commit".into()));
                };
                let promoted_id = promoted.id.clone();
                let promoted_pr = fresh.pr.clone();
                *decision_c.lock().unwrap() = DeleteDecision::Promoted {
                    promoted_id: promoted_id.clone(),
                    promoted_pr: promoted_pr.clone(),
                };
                for s in &mut w.sessions {
                    if s.id == promoted_id {
                        s.is_main = true;
                        s.pr = promoted_pr.clone();
                    }
                }
                w.sessions.retain(|s| s.id != session_id);
                Ok(p.clone())
            })
            .await;

        match res {
            Ok(_) => {
                let promoted = match &*decision.lock().unwrap() {
                    DeleteDecision::Promoted {
                        promoted_id,
                        promoted_pr,
                    } => Some((promoted_id.clone(), promoted_pr.clone())),
                    _ => None,
                };
                let session = removed
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap_or_else(|| session.clone());
                self.teardown_deleted_session(&session).await;
                cleanup_session_data_dir(&project_id, &wt_id, &id);
                if let Some((promoted_id, promoted_pr)) = &promoted {
                    self.broadcaster.send(ServerEvent::SessionUpdated {
                        session_id: promoted_id.clone(),
                        pinned_at: None,
                        channel: None,
                        name: None,
                        archived_at: None,
                        sort_order: None,
                        pr: promoted_pr.clone().map(Box::new),
                        superseded_by: None,
                        is_main: Some(true),
                        parent_session_id: None,
                        worktree_id: None,
                        draft_prompt: None,
                        draft_config: None,
                        mode_id: None,
                        mode_icon: None,
                    });
                }
                // No FK to cascade — drop the session's scheduled messages here.
                if self.restore_review_snapshots(&id).await {
                    let _ = self.store.delete_scheduled_messages_for_session(&id).await;
                }
                let _ = self.store.clear_session_permissions(&id).await;
                crate::cleanup::purge_after_delete(
                    &self.store,
                    &self.broadcaster,
                    crate::cleanup::DeleteTarget::Session {
                        session_id: &id,
                        scope_kind: Some(vst_types::artifacts::ScopeKind::Worktree),
                        scope_id: Some(&wt_id),
                        dir: &session.dir,
                    },
                )
                .await;
                self.broadcaster.send(ServerEvent::SessionDeleted {
                    session_id: id.clone(),
                });
                Ok(DeleteResult {
                    promoted_session_id: promoted.map(|(pid, _)| pid),
                })
            }
            Err(_) => match *decision.lock().unwrap() {
                DeleteDecision::SessionGone => {
                    Err(DeleteError::NotFound(format!("Session '{id}' not found")))
                }
                DeleteDecision::NoSibling => {
                    Err(DeleteError::NoEligibleSibling(NO_SIBLING_ERROR.to_string()))
                }
                DeleteDecision::GenuineError => Err(DeleteError::Internal(format!(
                    "Failed to delete session '{id}'"
                ))),
                DeleteDecision::Promoted { .. } => Err(DeleteError::Internal(format!(
                    "Unexpected error deleting session '{id}'"
                ))),
            },
        }
    }

    /// `PATCH /sessions/:id/draft` — update `draftPrompt`/`draftConfig` on a
    /// drafting session, deriving a slug name when `nameSource != "user"`.
    pub async fn patch_session_draft(
        &self,
        id: &str,
        body: &PatchDraftBody,
    ) -> Result<DraftPatchResult, DraftError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| DraftError::NotFound(format!("Session '{id}' not found")))?;

        if let SessionContext::Global { row } = &ctx {
            let mut patch = GlobalDraftPatch::default();
            let mut derived_name: Option<String> = None;
            if let Some(p) = body
                .draft_prompt
                .as_deref()
                .filter(|p| !p.trim().is_empty())
            {
                let slug = slugify_prompt_with(p, 5, 60);
                derived_name = if slug.is_empty() { None } else { Some(slug) };
            }
            let should_rename =
                derived_name.is_some() && row.name_source.as_deref() != Some("user");
            if let Some(p) = &body.draft_prompt {
                patch.draft_prompt = Some(p.clone());
            }
            if let Some(c) = &body.draft_config {
                patch.draft_config = Some(serde_json::to_string(c).unwrap_or_default());
            }
            if should_rename {
                patch.name = derived_name.clone();
                patch.name_source = Some("auto".into());
            }
            self.store
                .update_global_draft(id, patch)
                .await
                .map_err(|e| DraftError::Internal(e.to_string()))?;
            self.broadcaster.send(ServerEvent::SessionUpdated {
                session_id: id.to_string(),
                pinned_at: None,
                channel: None,
                name: if should_rename {
                    derived_name.clone()
                } else {
                    None
                },
                archived_at: None,
                sort_order: None,
                pr: None,
                superseded_by: None,
                is_main: None,
                parent_session_id: None,
                worktree_id: None,
                draft_prompt: body.draft_prompt.clone(),
                draft_config: body.draft_config.clone().map(Box::new),
                mode_id: None,
                mode_icon: None,
            });
            return Ok(DraftPatchResult {
                ok: true,
                name: if should_rename { derived_name } else { None },
            });
        }

        let (session, project_id) = match &ctx {
            SessionContext::Worktree {
                project, session, ..
            }
            | SessionContext::Direct { project, session } => (session, project.id.clone()),
            // Vibe chats are never drafts (a draft has a project or no home).
            SessionContext::Vibe { .. } => {
                return Err(DraftError::NotDrafting(
                    "Session is not in drafting state".to_string(),
                ));
            }
            SessionContext::Global { .. } => {
                return Err(DraftError::NotFound(format!("Session '{id}' not found")));
            }
        };
        if session.lifecycle.state != LifecycleState::Drafting {
            return Err(DraftError::NotDrafting(
                "Session is not in drafting state".to_string(),
            ));
        }

        let mut derived_name: Option<String> = None;
        if let Some(p) = body
            .draft_prompt
            .as_deref()
            .filter(|p| !p.trim().is_empty())
        {
            let slug = slugify_prompt_with(p, 5, 60);
            derived_name = if slug.is_empty() { None } else { Some(slug) };
        }
        let should_rename =
            derived_name.is_some() && session.name_source != Some(SessionNameSource::User);

        let worktree_id = match &ctx {
            SessionContext::Worktree { worktree, .. } => Some(worktree.id.clone()),
            _ => None,
        };
        let sid = id.to_string();
        let draft_prompt = body.draft_prompt.clone();
        let draft_config = body.draft_config.clone();
        let rename = if should_rename {
            derived_name.clone()
        } else {
            None
        };
        self.store
            .mutate_project(&project_id, move |p| match &worktree_id {
                Some(wt_id) => {
                    for w in &mut p.worktrees {
                        if w.id == *wt_id {
                            for s in &mut w.sessions {
                                if s.id == sid {
                                    if let Some(dp) = &draft_prompt {
                                        s.draft_prompt = Some(dp.clone());
                                    }
                                    if let Some(dc) = &draft_config {
                                        s.draft_config = serde_json::from_value(dc.clone()).ok();
                                    }
                                    if let Some(n) = &rename {
                                        s.name = Some(n.clone());
                                        s.name_source = Some(SessionNameSource::Auto);
                                    }
                                }
                            }
                            return Ok(p.clone());
                        }
                    }
                    Err(StoreError::Mutation(format!(
                        "worktree '{wt_id}' not found"
                    )))
                }
                None => {
                    for s in &mut p.direct_sessions {
                        if s.id == sid {
                            if let Some(dp) = &draft_prompt {
                                s.draft_prompt = Some(dp.clone());
                            }
                            if let Some(dc) = &draft_config {
                                s.draft_config = serde_json::from_value(dc.clone()).ok();
                            }
                            if let Some(n) = &rename {
                                s.name = Some(n.clone());
                                s.name_source = Some(SessionNameSource::Auto);
                            }
                        }
                    }
                    Ok(p.clone())
                }
            })
            .await
            .map_err(|e| DraftError::Internal(e.to_string()))?;

        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: id.to_string(),
            pinned_at: None,
            channel: None,
            name: if should_rename {
                derived_name.clone()
            } else {
                None
            },
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: None,
            parent_session_id: None,
            worktree_id: None,
            draft_prompt: body.draft_prompt.clone(),
            draft_config: body.draft_config.clone().map(Box::new),
            mode_id: None,
            mode_icon: None,
        });
        Ok(DraftPatchResult {
            ok: true,
            name: if should_rename { derived_name } else { None },
        })
    }

    /// `POST /sessions/:id/start` — promote a drafting session to not_started
    /// and spawn. Builds its response from fully-persisted state BEFORE the
    /// fire-and-forget spawn (invariant #2).
    pub async fn start_session(
        &self,
        id: &str,
        body: &StartDraftBody,
    ) -> Result<StartDraftResult, StartError> {
        self.start_session_with_caller(id, body, None).await
    }

    /// `start_session` with the calling agent's session id (the
    /// `x-vst-session` header), so the draft's launch is clamped to it.
    pub async fn start_session_with_caller(
        &self,
        id: &str,
        body: &StartDraftBody,
        caller_session_id: Option<&str>,
    ) -> Result<StartDraftResult, StartError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| StartError::NotFound(format!("Session '{id}' not found")))?;
        let (session, project) = match &ctx {
            SessionContext::Worktree {
                project, session, ..
            }
            | SessionContext::Direct { project, session } => (session.clone(), project.clone()),
            SessionContext::Vibe { .. } => {
                return Err(StartError::NotDrafting(
                    "Session is not in drafting state".to_string(),
                ));
            }
            SessionContext::Global { .. } => {
                return Err(StartError::Validation(
                    "A global draft must have a project selected before it can be started"
                        .to_string(),
                ));
            }
        };
        if session.lifecycle.state != LifecycleState::Drafting {
            return Err(StartError::NotDrafting(
                "Session is not in drafting state".to_string(),
            ));
        }

        let trimmed_prompt = body.draft_prompt.trim().to_string();
        let review_ids: Vec<String> = body.review_comment_ids.clone().unwrap_or_default();
        // Review comments are a first turn of their own: the prompt may be empty
        // when they are present.
        if trimmed_prompt.is_empty() && review_ids.is_empty() {
            return Err(StartError::Validation(
                "draftPrompt cannot be empty".to_string(),
            ));
        }
        if !review_ids.is_empty() && body.skip_auto_turn.unwrap_or(false) {
            return Err(StartError::Validation(
                "review comments need the session's first turn".to_string(),
            ));
        }

        let draft_config = &body.draft_config;
        let skip_auto_turn = body.skip_auto_turn.unwrap_or(false);
        let daemon_port = self.daemon_port;

        let modes = load_modes();
        let (setup, store_cli) = match resolve_create_setup(
            &modes,
            draft_config.mode_id.as_deref(),
            draft_config.cli,
            draft_config.model.clone(),
        ) {
            Ok(s) => {
                let c = s.cli;
                (s, Some(c))
            }
            Err(CreateSetupError::ModeNotFound(id)) if draft_config.cli.is_none() => (
                ResolvedCreateSetup {
                    cli: CliId::Claude,
                    model: draft_config.model.clone(),
                    model_override: draft_config.model.clone(),
                    mode_id: Some(id),
                    mode_icon: None,
                    instructions: None,
                },
                None,
            ),
            Err(CreateSetupError::ModeNotFound(id)) => {
                return Err(StartError::Validation(mode_not_found_message(&id)));
            }
            Err(CreateSetupError::CliMismatch { .. }) => {
                return Err(StartError::Validation("mode_cli_mismatch".to_string()));
            }
            Err(CreateSetupError::MissingModeOrCli) => {
                return Err(StartError::Validation(
                    "draftConfig.modeId or draftConfig.cli is required to start a session"
                        .to_string(),
                ));
            }
        };

        // Generic capability gate: a draft explicitly carrying channel "json"
        // for a CLI that can't run Rich Chat (e.g. pi — `supports_json()` is
        // false) must be rejected on start rather than silently promoted.
        if draft_config.channel == Some(Channel::Json) {
            if let Some(cli) = json_unsupported_for_cli(setup.cli) {
                return Err(StartError::Validation(format!(
                    "{} does not support JSON chat mode",
                    cli_name(cli)
                )));
            }
        }

        let entry_point = draft_config.entry_point;
        // "global" and "direct" both render the New/Existing worktree radios
        // + worktree select whenever `useWorktree` is checked
        // (DraftComposer.tsx's `entryPoint !== "tab" && useWorktree` guard),
        // so both must honor `worktreeChoice`/`existingWorktreeId` here — not
        // just entryPoint "worktree". Mirrors the identical fix in
        // `daemon/src/routes/sessions.ts` (TS had the exact same bug: (a)
        // "global" + useWorktree unconditionally minted a NEW worktree
        // regardless of an "existing worktree" selection, live-reproduced
        // against :7141; (b) "direct" ignored `useWorktree` entirely).
        let wants_new_worktree = (entry_point == DraftEntryPoint::Worktree
            && draft_config.worktree_choice == Some(WorktreeChoice::New))
            || ((entry_point == DraftEntryPoint::Global || entry_point == DraftEntryPoint::Direct)
                && draft_config.use_worktree == Some(true)
                && draft_config.worktree_choice != Some(WorktreeChoice::Existing));
        let is_worktree_new = wants_new_worktree;
        let is_direct = entry_point == DraftEntryPoint::Tab
            || (entry_point == DraftEntryPoint::Worktree
                && draft_config.worktree_choice == Some(WorktreeChoice::Existing))
            || (entry_point == DraftEntryPoint::Global && draft_config.use_worktree == Some(false))
            || ((entry_point == DraftEntryPoint::Global || entry_point == DraftEntryPoint::Direct)
                && draft_config.use_worktree == Some(true)
                && draft_config.worktree_choice == Some(WorktreeChoice::Existing))
            // entryPoint "direct" with no worktree opinion at all
            // (`use_worktree` unset) keeps its original meaning: stay
            // direct/in-place. This must NOT be widened to also swallow
            // entryPoint "global" with no `use_worktree` opinion, which
            // must fall through to the "Unknown entryPoint" validation
            // error below — see `start_unknown_entry_point_400`, which
            // constructs exactly that case (`DraftEntryPoint::Global` with
            // `use_worktree: None`) and expects it to be neither direct
            // nor worktree-new.
            || (entry_point == DraftEntryPoint::Direct && draft_config.use_worktree != Some(true));

        if is_worktree_new && !review_ids.is_empty() {
            // A new worktree would change the comments' scope.
            return Err(StartError::ScopeChanged(
                "Starting in a new worktree would leave the comments' scope".to_string(),
            ));
        }
        if is_worktree_new {
            return self
                .start_new_worktree(
                    &project,
                    &session,
                    draft_config,
                    &trimmed_prompt,
                    &setup,
                    store_cli,
                    skip_auto_turn,
                    daemon_port,
                    caller_session_id,
                )
                .await;
        }

        if is_direct {
            return self
                .start_direct(
                    &project,
                    &session,
                    draft_config,
                    &trimmed_prompt,
                    &setup,
                    store_cli,
                    skip_auto_turn,
                    daemon_port,
                    &review_ids,
                    caller_session_id,
                )
                .await;
        }

        Err(StartError::Validation(format!(
            "Unknown entryPoint: {}",
            entry_point_str(entry_point)
        )))
    }

    /// `POST /start` — the isWorktreeNew arm: create a new git worktree and
    /// promote the drafting session into it as its main session.
    #[allow(clippy::too_many_arguments)]
    async fn start_new_worktree(
        &self,
        project: &ProjectRecord,
        session: &SessionRecord,
        draft_config: &DraftConfig,
        trimmed_prompt: &str,
        setup: &ResolvedCreateSetup,
        store_cli: Option<CliId>,
        skip_auto_turn: bool,
        daemon_port: u16,
        caller_session_id: Option<&str>,
    ) -> Result<StartDraftResult, StartError> {
        // R11: same git gate as WorktreeRoutes::create_worktree — a non-git
        // project must not reach raw git commands here (which would 500), and a
        // project git-init'd out-of-band self-heals into being usable.
        let project = ensure_git_project(&self.store, project)
            .await
            .map_err(|e| match e {
                GitGateError::NotGit => StartError::NotGit,
                GitGateError::Internal(m) => StartError::Internal(m),
            })?;

        let channel = draft_config.channel.unwrap_or_else(|| {
            let overrides = load_default_channel_overrides();
            resolve_effective_default_channel(&overrides, setup.cli, &*resolve_plugin(setup.cli))
        });

        let stored_permission_choice = {
            let (stored, _) = crate::permission_routes::validate_new_launch_permissions(
                &self.store,
                caller_session_id,
                draft_config.permission_choice.unwrap_or_default(),
                None,
                resolve_plugin(setup.cli).as_ref(),
                channel,
            )
            .await
            .map_err(|e| match e {
                crate::permission_routes::PermissionRouteError::AskUnsupported(m) => {
                    StartError::AskUnsupported(m)
                }
                other => StartError::Internal(format!("{other:?}")),
            })?;
            stored
        };

        // Before anything is created: a refused account must leave no branch.
        let account_id =
            self.promoted_account(setup.cli, draft_config.account_id.as_deref(), None)?;

        let base_branch = draft_config
            .base_branch
            .clone()
            .unwrap_or_else(|| "main".to_string());
        let new_worktree = create_worktree_record(
            &self.store,
            &Paths::default(),
            CreateWorktreeOpts {
                project: project.clone(),
                branch: draft_config.branch.clone(),
                base_branch,
                prompt: Some(trimmed_prompt.to_string()),
                name: None,
                name_source: None,
                // The draft's slot in the sidebar list carries over to the worktree.
                sort_order: Some(session.sort_order),
                build_sessions: Box::new(|_| vec![]),
            },
        )
        .await
        .map_err(|e| StartError::Internal(format!("Failed to create worktree: {e}")))?;

        let wt_id = new_worktree.id.clone();
        let dir = if let Some(raw_dir) = draft_config.dir.as_deref().filter(|d| !d.is_empty()) {
            let wt_path = Paths::default().worktree_path(&project.id, &wt_id);
            match vst_agents::context::ensure_dir(&wt_path, raw_dir) {
                Ok(d) => d,
                Err(e) => {
                    crate::worktrees::discard_new_worktree(
                        &self.store,
                        &project,
                        &new_worktree,
                        &self.tmux,
                        &self.live.direct_ptys,
                        &Paths::default(),
                    )
                    .await;
                    return Err(StartError::Validation(e.code().to_string()));
                }
            }
        } else {
            String::new()
        };
        if stored_permission_choice != vst_types::PermissionChoice::Inherit {
            self.store
                .set_session_permission_choice(&session.id, stored_permission_choice)
                .await
                .map_err(|e| StartError::Internal(e.to_string()))?;
        }
        let use_tmux = channel == Channel::Tmux;
        let is_json = channel == Channel::Json;
        let new_tmux_name = if use_tmux {
            tmux_name_for_session(&session.id)
        } else {
            format!("__direct__-{}", session.id)
        };

        let updated_session = self.build_promoted_session(
            session,
            Some(&wt_id),
            true,
            use_tmux,
            channel,
            &new_tmux_name,
            trimmed_prompt,
            setup,
            store_cli,
            is_json,
            &project.id,
            account_id.clone(),
            dir,
        );

        let sid = session.id.clone();
        let wt_id_c = wt_id.clone();
        let project_id = project.id.clone();
        let us = updated_session.clone();
        self.store
            .mutate_project(&project_id, move |p| {
                p.direct_sessions.retain(|s| s.id != sid);
                for w in &mut p.worktrees {
                    if w.id == wt_id_c {
                        w.sessions = vec![us.clone()];
                        return Ok(p.clone());
                    }
                }
                Err(StoreError::Mutation(format!(
                    "worktree '{wt_id_c}' not found"
                )))
            })
            .await
            .map_err(|e| StartError::Internal(e.to_string()))?;

        // Serialize the FULLY-PERSISTED worktree (with the real promoted
        // session attached) so `mainSessionId` resolves correctly — never the
        // pre-mutation `sessions: []` object.
        let mut wt_with_session = new_worktree.clone();
        wt_with_session.sessions = vec![updated_session.clone()];
        let serialized_wt = crate::worktrees::serialize_worktree_json_with_store(
            &self.store,
            &project.id,
            &wt_with_session,
        )
        .await;

        self.broadcaster.send(ServerEvent::WorktreeCreated {
            worktree: serialized_wt.clone(),
        });
        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: session.id.clone(),
            pinned_at: None,
            channel: updated_session.channel,
            name: None,
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: Some(true),
            parent_session_id: None,
            worktree_id: Some(wt_id.clone()),
            draft_prompt: None,
            draft_config: None,
            mode_id: None,
            mode_icon: None,
        });
        if let Some(ref sid) = draft_config.space_id {
            vst_spaces::SpaceService::new(self.store.clone(), self.broadcaster.clone())
                .join_session(sid, &session.id)
                .await;
        }
        self.broadcaster.send(ServerEvent::SessionState {
            session_id: session.id.clone(),
            state: LifecycleState::NotStarted,
            reason: None,
        });

        let opts = SpawnChannelOpts {
            project: project.clone(),
            worktree: Some(new_worktree),
            session: updated_session,
            prompt: Some(trimmed_prompt.to_string()),
            daemon_port,
            skip_auto_turn,
            launch_kind: vst_agents::permissions::LaunchKind::New,
        };
        let routes = self.clone();
        tokio::spawn(async move {
            routes.spawn_new_session_for_channel(opts).await;
        });

        // Report the full worktree record too, not just its id — the web-ui
        // navigates off this HTTP response synchronously, before the
        // `worktree:created` broadcast above is guaranteed to have been
        // processed by this same client. Without it the caller has no way to
        // register the worktree in its store immediately and has to wait on
        // that broadcast to land; if it's ever delayed (reconnect, event
        // ordering), the pane stays blank until a manual refresh re-fetches
        // everything over REST.
        Ok(StartDraftResult {
            ok: true,
            worktree_id: Some(wt_id),
            worktree: Some(serialized_wt),
            account_id,
        })
    }

    /// `POST /start` — the isDirect arm: promote the draft into a direct
    /// session or an existing worktree.
    #[allow(clippy::too_many_arguments)]
    async fn start_direct(
        &self,
        project: &ProjectRecord,
        session: &SessionRecord,
        draft_config: &DraftConfig,
        trimmed_prompt: &str,
        setup: &ResolvedCreateSetup,
        store_cli: Option<CliId>,
        skip_auto_turn: bool,
        daemon_port: u16,
        review_ids: &[String],
        caller_session_id: Option<&str>,
    ) -> Result<StartDraftResult, StartError> {
        let mut existing_worktree: Option<WorktreeRecord> = None;
        // Determine worktree if the user picked "Existing worktree" — for
        // entryPoint "worktree" directly, or for "global"/"direct" when
        // `useWorktree` is checked (see `is_direct`'s comment in the
        // caller for why all three need this; mirrors
        // `daemon/src/routes/sessions.ts`'s identical fix).
        let wants_existing_worktree = matches!(
            draft_config.entry_point,
            DraftEntryPoint::Worktree | DraftEntryPoint::Global | DraftEntryPoint::Direct
        ) && draft_config.worktree_choice
            == Some(WorktreeChoice::Existing);
        if wants_existing_worktree {
            if let Some(wt_id) = &draft_config.existing_worktree_id {
                let (_, wt) = find_worktree_context(&self.store, wt_id)
                    .await
                    .ok_or_else(|| {
                        StartError::NotFound("Existing worktree not found".to_string())
                    })?;
                existing_worktree = Some(wt);
            }
        }
        if draft_config.entry_point == DraftEntryPoint::Tab {
            if let Some(wt_id) = &session.worktree_id {
                if let Some((_, wt)) = find_worktree_context(&self.store, wt_id).await {
                    existing_worktree = Some(wt);
                }
            }
        }

        let channel = draft_config.channel.unwrap_or_else(|| {
            let overrides = load_default_channel_overrides();
            resolve_effective_default_channel(&overrides, setup.cli, &*resolve_plugin(setup.cli))
        });
        let use_tmux = channel == Channel::Tmux;
        let is_json = channel == Channel::Json;
        let new_tmux_name = if use_tmux {
            tmux_name_for_session(&session.id)
        } else {
            format!("__direct__-{}", session.id)
        };

        let target_wt_id = existing_worktree.as_ref().map(|w| w.id.clone());
        let worktree_id = target_wt_id.clone().or_else(|| session.worktree_id.clone());
        let scope_root = vst_agents::context::scope_root_for_home(
            &vst_types::SessionHome::Project(project.clone()),
            existing_worktree.as_ref(),
        );
        let raw_dir = draft_config.dir.as_deref().unwrap_or(session.dir.as_str());
        // Syntax only: the folder is made once nothing else can refuse.
        vst_agents::context::normalize_dir_syntax(raw_dir)
            .map_err(|e| StartError::Validation(e.code().to_string()))?;

        let stored_permission_choice = {
            let (stored, _) = crate::permission_routes::validate_new_launch_permissions(
                &self.store,
                caller_session_id,
                draft_config.permission_choice.unwrap_or_default(),
                worktree_id.as_deref(),
                resolve_plugin(setup.cli).as_ref(),
                channel,
            )
            .await
            .map_err(|e| match e {
                crate::permission_routes::PermissionRouteError::AskUnsupported(m) => {
                    StartError::AskUnsupported(m)
                }
                other => StartError::Internal(format!("{other:?}")),
            })?;
            stored
        };

        let parent = existing_worktree
            .as_ref()
            .and_then(|w| w.sessions.iter().find(|s| s.is_main).cloned());
        let account_id = self.promoted_account(
            setup.cli,
            draft_config.account_id.as_deref(),
            parent.as_ref(),
        )?;
        // Review comments leave the panel only once every check that can refuse
        // the promotion has passed; a failure below restores them.
        let review = self
            .hold_start_review(
                review_ids,
                project,
                session,
                worktree_id.as_deref(),
                channel == Channel::Json,
                trimmed_prompt,
            )
            .await?;
        let dir = match vst_agents::context::ensure_dir(&scope_root, raw_dir) {
            Ok(dir) => dir,
            Err(e) => {
                if let Some(r) = &review {
                    self.restore_hold(
                        &r.hold.hold_id,
                        vst_types::review::RestoreReason::SendFailed,
                    )
                    .await;
                }
                return Err(StartError::Validation(e.code().to_string()));
            }
        };
        if stored_permission_choice != vst_types::PermissionChoice::Inherit {
            self.store
                .set_session_permission_choice(&session.id, stored_permission_choice)
                .await
                .map_err(|e| StartError::Internal(e.to_string()))?;
        }
        let updated_session = self.build_promoted_session(
            session,
            worktree_id.as_deref(),
            session.is_main,
            use_tmux,
            channel,
            &new_tmux_name,
            trimmed_prompt,
            setup,
            store_cli,
            is_json,
            &project.id,
            account_id.clone(),
            dir,
        );

        let sid = session.id.clone();
        let project_id = project.id.clone();
        let us = updated_session.clone();
        let mutated: Result<(), StartError> = if let Some(wt) = &existing_worktree {
            let wt_id = wt.id.clone();
            self.store
                .mutate_project(&project_id, move |p| {
                    p.direct_sessions.retain(|s| s.id != sid);
                    for w in &mut p.worktrees {
                        if w.id == wt_id {
                            w.sessions.retain(|s| s.id != sid);
                            w.sessions.push(us.clone());
                            return Ok(p.clone());
                        }
                    }
                    Err(StoreError::Mutation(format!(
                        "worktree '{wt_id}' not found"
                    )))
                })
                .await
                .map(|_| ())
                .map_err(|e| StartError::Internal(e.to_string()))
        } else {
            self.store
                .mutate_project(&project_id, move |p| {
                    for s in &mut p.direct_sessions {
                        if s.id == sid {
                            s.overwrite_preserving_explicit_name(us.clone());
                        }
                    }
                    Ok(p.clone())
                })
                .await
                .map(|_| ())
                .map_err(|e| StartError::Internal(e.to_string()))
        };
        if let Err(e) = mutated {
            if let Some(r) = &review {
                self.restore_hold(
                    &r.hold.hold_id,
                    vst_types::review::RestoreReason::SendFailed,
                )
                .await;
            }
            return Err(e);
        }

        if let Some(wt) = &existing_worktree {
            self.broadcaster.send(ServerEvent::SessionUpdated {
                session_id: session.id.clone(),
                pinned_at: None,
                channel: updated_session.channel,
                name: None,
                archived_at: None,
                sort_order: None,
                pr: None,
                superseded_by: None,
                is_main: None,
                parent_session_id: None,
                worktree_id: Some(wt.id.clone()),
                draft_prompt: None,
                draft_config: None,
                mode_id: None,
                mode_icon: None,
            });
        } else {
            self.broadcaster.send(ServerEvent::SessionUpdated {
                session_id: session.id.clone(),
                pinned_at: None,
                channel: updated_session.channel,
                name: None,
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
            });
        }
        self.broadcaster.send(ServerEvent::SessionState {
            session_id: session.id.clone(),
            state: LifecycleState::NotStarted,
            reason: None,
        });

        if let Some(ref sid) = draft_config.space_id {
            vst_spaces::SpaceService::new(self.store.clone(), self.broadcaster.clone())
                .join_session(sid, &session.id)
                .await;
        }

        let opts = SpawnChannelOpts {
            project: project.clone(),
            worktree: existing_worktree,
            session: updated_session,
            prompt: Some(trimmed_prompt.to_string()),
            daemon_port,
            skip_auto_turn,
            launch_kind: vst_agents::permissions::LaunchKind::New,
        };
        let routes = self.clone();
        tokio::spawn(async move {
            routes.spawn_started_draft(opts, review).await;
        });

        // Report the worktree even though it already existed (entryPoint
        // "tab", or "worktree" with an existing choice) — without this the
        // caller sees `worktreeId: undefined`/`None` and falls back to the
        // direct-session `/session/:id` route, even though this session now
        // lives inside a worktree.
        Ok(StartDraftResult {
            ok: true,
            worktree_id: target_wt_id,
            worktree: None,
            account_id,
        })
    }

    /// Resolve + validate the account a promoted draft runs under (A3.7a):
    /// `DraftConfig.accountId`, else the parent (existing worktree's main
    /// session), else the CLI default.
    fn promoted_account(
        &self,
        cli: CliId,
        explicit: Option<&str>,
        parent: Option<&SessionRecord>,
    ) -> Result<Option<String>, StartError> {
        account_sessions::new_session_account(
            self.accounts.as_ref(),
            cli.as_str(),
            explicit,
            parent,
        )
        .map_err(StartError::Account)
    }

    /// Build the promoted `SessionRecord` shared by the `start` arms.
    #[allow(clippy::too_many_arguments)]
    fn build_promoted_session(
        &self,
        session: &SessionRecord,
        worktree_id: Option<&str>,
        is_main: bool,
        use_tmux: bool,
        channel: Channel,
        new_tmux_name: &str,
        trimmed_prompt: &str,
        setup: &ResolvedCreateSetup,
        store_cli: Option<CliId>,
        is_json: bool,
        project_id: &str,
        account_id: Option<String>,
        dir: String,
    ) -> SessionRecord {
        let transcript_ref = if is_json {
            let path = match worktree_id {
                Some(wt_id) => format!(
                    "{}/messages.jsonl",
                    Paths::default()
                        .session_data_dir(project_id, wt_id, &session.id)
                        .display()
                ),
                None => format!(
                    "{}/messages.jsonl",
                    Paths::default()
                        .direct_session_data_dir(project_id, &session.id)
                        .display()
                ),
            };
            Some(TranscriptRef {
                kind: TranscriptKind::VstJson,
                path: Some(path),
            })
        } else {
            None
        };
        SessionRecord {
            id: session.id.clone(),
            worktree_id: worktree_id.map(str::to_string),
            home: vst_types::HomeId::Project(project_id.to_string()),
            is_main,
            sort_order: session.sort_order,
            r#type: session.r#type,
            mode_id: setup.mode_id.clone(),
            mode_icon: setup
                .mode_icon
                .clone()
                .or_else(|| session.mode_icon.clone()),
            account_id,
            name: session.name.clone(),
            name_source: session.name_source,
            tmux_name: new_tmux_name.to_string(),
            use_tmux,
            channel: Some(channel),
            lifecycle: SessionLifecycle {
                state: LifecycleState::NotStarted,
                reason: None,
                last_transition_at: now_iso(),
            },
            transcript_ref,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: setup
                .model_override
                .clone()
                .or_else(|| session.model_override.clone()),
            pinned_at: session.pinned_at.clone(),
            initial_prompt: Some(trimmed_prompt.to_string()),
            draft_prompt: None,
            draft_config: None,
            archived_at: session.archived_at.clone(),
            handoff_summary: session.handoff_summary.clone(),
            carry_over: session.carry_over,
            parent_session_id: session.parent_session_id.clone(),
            superseded_by: session.superseded_by.clone(),
            pr: session.pr.clone(),
            last_activity_at: session.last_activity_at.clone(),
            last_line: session.last_line.clone(),
            last_tool: session.last_tool.clone(),
            dir,
            cli: store_cli,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }

    /// `PATCH /sessions/:id/pin` — idempotent toggle of `pinnedAt`.
    ///
    /// A superseded id (reset replaced it) acts on the live head of its
    /// `superseded_by` chain: head resolution and the write both happen under
    /// the project lock, so a hidden row never becomes a second pin owner.
    pub async fn pin_session(&self, id: &str, pinned: bool) -> Result<PinResult, MutateError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| MutateError::NotFound(format!("Session '{id}' not found")))?;
        let project = match &ctx {
            SessionContext::Worktree { project, .. } | SessionContext::Direct { project, .. } => {
                project
            }
            SessionContext::Vibe { vibe, .. } => {
                return self.pin_vibe_session(vibe, id, pinned).await;
            }
            SessionContext::Global { .. } => {
                return Err(MutateError::NotFound(format!("Session '{id}' not found")));
            }
        };
        // Fast path (no write, no broadcast) decided on the head of the
        // pre-lock snapshot; the authoritative decision repeats under the lock.
        if let Some(head) = resolve_superseded_head(project, id)
            .and_then(|hid| project_sessions(project).find(|s| s.id == hid))
        {
            if head.pinned_at.is_some() == pinned {
                return Ok(PinResult {
                    ok: true,
                    pinned_at: head.pinned_at.clone(),
                });
            }
        }
        let project_id = project.id.clone();
        let start_id = id.to_string();
        let now = now_iso();
        let changed = Arc::new(AtomicBool::new(false));
        let changed_in = changed.clone();
        let updated = self
            .store
            .mutate_project(&project_id, move |p| {
                let head_id = resolve_superseded_head(p, &start_id).ok_or_else(|| {
                    StoreError::Mutation(format!("Session '{start_id}' not found"))
                })?;
                let head = p
                    .worktrees
                    .iter_mut()
                    .flat_map(|w| w.sessions.iter_mut())
                    .chain(p.direct_sessions.iter_mut())
                    .find(|s| s.id == head_id);
                if let Some(head) = head {
                    if pinned {
                        if head.pinned_at.is_none() {
                            head.pinned_at = Some(now.clone());
                            changed_in.store(true, AtomicOrdering::Relaxed);
                        }
                    } else {
                        if head.pinned_at.is_some() {
                            changed_in.store(true, AtomicOrdering::Relaxed);
                        }
                        head.pinned_at = None;
                    }
                }
                Ok(p.clone())
            })
            .await
            .map_err(|e| match e {
                StoreError::Mutation(m) => MutateError::NotFound(m),
                other => MutateError::Internal(other.to_string()),
            })?;
        let head_id = resolve_superseded_head(&updated, id)
            .ok_or_else(|| MutateError::NotFound(format!("Session '{id}' not found")))?;
        let head_pinned_at = project_sessions(&updated)
            .find(|s| s.id == head_id)
            .and_then(|s| s.pinned_at.clone());
        // Any agent session (direct or worktree) enters `pinned-all` on pin.
        let head_is_agent = project_sessions(&updated)
            .find(|s| s.id == head_id)
            .is_some_and(|s| s.r#type == SessionType::Agent);
        // `pinned-all` first, then the entity event. An unpin of an absent id
        // is a no-op.
        if changed.load(AtomicOrdering::Relaxed) {
            if pinned {
                if head_is_agent {
                    crate::ordered_lists::pin_to_top(&self.store, &self.broadcaster, &head_id)
                        .await;
                }
            } else {
                crate::ordered_lists::unpin_remove(&self.store, &self.broadcaster, &head_id).await;
            }
        }
        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: head_id,
            pinned_at: Some(head_pinned_at.clone()),
            channel: None,
            name: None,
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
        });
        Ok(PinResult {
            ok: true,
            pinned_at: head_pinned_at,
        })
    }

    /// `PATCH /sessions/:id/rename` — set a user override name; empty clears it.
    pub async fn rename_session(
        &self,
        id: &str,
        name: &str,
    ) -> Result<RenameSessionResult, MutateError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| MutateError::NotFound(format!("Session '{id}' not found")))?;
        if matches!(ctx, SessionContext::Global { .. }) {
            return Err(MutateError::NotFound(format!("Session '{id}' not found")));
        }
        let trimmed = name.trim();
        let value = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(60).collect::<String>())
        };
        let value_for_broadcast = value.clone();
        let f: Arc<dyn Fn(&mut SessionRecord) + Send + Sync> = Arc::new(move |s| {
            s.name_source = Some(SessionNameSource::User);
            s.name = value.clone();
        });
        self.apply_session_mutation(&ctx, id, f).await?;
        self.broadcaster.send(ServerEvent::session_renamed(
            id,
            value_for_broadcast.clone(),
        ));
        Ok(RenameSessionResult {
            ok: true,
            name: value_for_broadcast,
        })
    }

    /// `PATCH /sessions/:id/reorder` — persist a display-order rank.
    pub async fn reorder_session(
        &self,
        id: &str,
        sort_order: f64,
    ) -> Result<ReorderSessionResult, MutateError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| MutateError::NotFound(format!("Session '{id}' not found")))?;
        if let SessionContext::Global { .. } = &ctx {
            let patch = GlobalDraftPatch {
                sort_order: Some(sort_order),
                ..Default::default()
            };
            self.store
                .update_global_draft(id, patch)
                .await
                .map_err(|e| MutateError::Internal(e.to_string()))?;
            self.broadcaster.send(ServerEvent::SessionUpdated {
                session_id: id.to_string(),
                pinned_at: None,
                channel: None,
                name: None,
                archived_at: None,
                sort_order: Some(sort_order),
                pr: None,
                superseded_by: None,
                is_main: None,
                parent_session_id: None,
                worktree_id: None,
                draft_prompt: None,
                draft_config: None,
                mode_id: None,
                mode_icon: None,
            });
            return Ok(ReorderSessionResult {
                ok: true,
                sort_order,
            });
        }
        let f: Arc<dyn Fn(&mut SessionRecord) + Send + Sync> =
            Arc::new(move |s| s.sort_order = sort_order);
        self.apply_session_mutation(&ctx, id, f).await?;
        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: id.to_string(),
            pinned_at: None,
            channel: None,
            name: None,
            archived_at: None,
            sort_order: Some(sort_order),
            pr: None,
            superseded_by: None,
            is_main: None,
            parent_session_id: None,
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
            mode_id: None,
            mode_icon: None,
        });
        Ok(ReorderSessionResult {
            ok: true,
            sort_order,
        })
    }

    /// `PATCH /sessions/:id/delink` — clear `parentSessionId`.
    pub async fn delink_session(&self, id: &str) -> Result<DelinkResult, MutateError> {
        self.patch_session_parent(id, None)
            .await
            .map(|_| DelinkResult {})
            .map_err(|e| match e {
                crate::session_parent::PatchSessionParentError::NotFound(m) => {
                    MutateError::NotFound(m)
                }
                crate::session_parent::PatchSessionParentError::BadRequest(m) => {
                    MutateError::Archived(m)
                }
                crate::session_parent::PatchSessionParentError::Internal(m) => {
                    MutateError::Internal(m)
                }
            })
    }

    // ---------------------------------------------------------------------
    // Group B2: POST /sessions/:id/done, /resume, /reset, /handoff
    // ---------------------------------------------------------------------

    /// `POST /sessions/:id/done` — retire an agent session: release its runtime
    /// resources and mark it `done`. Everything a later `POST /:id/resume`
    /// needs survives (the manifest record with its `agentChatId`, data dir,
    /// attachments, CLI history) — "done" is a pause, not a delete. Terminals
    /// have no "done" concept, so reject them.
    pub async fn done_session(&self, id: &str) -> Result<DoneResult, DoneError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| DoneError::NotFound(format!("Session '{id}' not found")))?;
        let session = match &ctx {
            SessionContext::Worktree { session, .. }
            | SessionContext::Direct { session, .. }
            | SessionContext::Vibe { session, .. } => session,
            SessionContext::Global { .. } => {
                return Err(DoneError::NotFound(format!("Session '{id}' not found")));
            }
        };
        if session.r#type != SessionType::Agent {
            return Err(DoneError::NotAgent(
                "Only agent sessions can be marked done.".to_string(),
            ));
        }
        // Idempotent: a repeat call has nothing left to release. A Done session
        // that is being resumed is rewritten, so the resume sees a newer Done.
        if session.lifecycle.state == LifecycleState::Done && !self.live.is_spawning(id) {
            return Ok(DoneResult { ok: true });
        }

        // Released BEFORE persisting so the `done` broadcast is the last word
        // the clients hear (mirrors the TS ordering).
        release_and_mark_done(
            session,
            false,
            &self.store,
            &self.json_registry,
            &self.live,
            &self.tmux,
        )
        .await
        .map_err(|e| DoneError::Internal(e.to_string()))?;
        self.broadcaster.send(ServerEvent::SessionState {
            session_id: id.to_string(),
            state: LifecycleState::Done,
            reason: None,
        });

        // Clean up notify state for the done session.
        self.live.subagent_notify.forget_subagent_notify(id);

        // Drop the replay-only initial prompt now the session is explicitly
        // done — a future resume must never re-issue it.
        if session.initial_prompt.is_some() {
            self.apply_session_mutation(&ctx, id, Arc::new(|s| s.initial_prompt = None))
                .await
                .map_err(|e| DoneError::Internal(mutate_err_str(e)))?;
        }
        Ok(DoneResult { ok: true })
    }

    /// `POST /sessions/:id/resume` — bring a done/exited agent (or terminal)
    /// session back up. Branches on restore-argv vs fresh-launch, self-heals a
    /// missing `agentChatId`, and deliberately resets the lifecycle axis to
    /// `working` (mirrors the two-axis lifecycle model — this is a documented
    /// invariant, see docs/STATUS-INDICATORS.md).
    pub async fn resume_session(&self, id: &str) -> Result<Session, ResumeError> {
        let (routes, id) = (self.clone(), id.to_string());
        detached(
            async move { routes.resume_session_inner(&id).await },
            ResumeError::Internal,
        )
        .await
    }

    async fn resume_session_inner(&self, id: &str) -> Result<Session, ResumeError> {
        let not_found = || ResumeError::NotFound(format!("Session '{id}' not found"));
        let asked = find_session_context(&self.store, id)
            .await
            .ok_or_else(not_found)?;
        let _lock = self.live.lock_spawn(id).await;
        // Read again: another spawn, Done or delete may have run meanwhile.
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(not_found)?;
        if retired_while_waiting(&asked, &ctx) {
            return Err(ResumeError::NotRunning(
                "Session was retired while it was waiting to resume".to_string(),
            ));
        }
        let (home, worktree, session) = match ctx.clone() {
            SessionContext::Worktree {
                project,
                worktree,
                session,
            } => (SessionHome::Project(project), Some(worktree), session),
            SessionContext::Direct { project, session } => {
                (SessionHome::Project(project), None, session)
            }
            SessionContext::Vibe { vibe, session } => (SessionHome::Vibe(vibe), None, session),
            SessionContext::Global { .. } => {
                return Err(ResumeError::NotRunning(
                    "Session is not running — start a new session instead".to_string(),
                ));
            }
        };
        // An archived session is retired history — never resume against it.
        if session.archived_at.is_some() {
            return Err(ResumeError::Archived(
                "Session is archived — start a new session instead".to_string(),
            ));
        }

        // A deleted Vibe folder is recreated (no-op for projects).
        ensure_home_folder(&home).map_err(ResumeError::NotRunning)?;
        let ctx_resolved = resolved_context_of_home(home.clone(), worktree.clone(), &session.dir);
        let scope_root = ctx_resolved.scope_root.clone();
        let cwd = ctx_resolved.cwd.clone();
        vst_agents::context::validate_dir(std::path::Path::new(&scope_root), &session.dir)
            .map_err(|e| ResumeError::BadRequest(e.code().to_string()))?;

        // Rich Chat (`Channel::Json`) sessions are lazily spawned on the next
        // turn rather than holding a tmux pane/direct PTY. Resuming a done or
        // exited Rich Chat session brings it back to `waiting_for_human(ready)`
        // without spawning a turn; a live Rich Chat session is already up.
        if session_channel(session.channel, Some(session.use_tmux)) == Channel::Json {
            if !matches!(
                session.lifecycle.state,
                LifecycleState::Done | LifecycleState::Exited
            ) {
                return Ok(serialize_session(
                    worktree.as_ref().map(|w| w.id.as_str()),
                    home.id(),
                    &session,
                ));
            }
            let reason = Some(vst_agents::json_agent_chat::READY_REASON.to_string());
            let mut updated = session.clone();
            updated.lifecycle = SessionLifecycle {
                state: LifecycleState::WaitingForHuman,
                reason: reason.clone(),
                last_transition_at: now_iso(),
            };
            let lifecycle = updated.lifecycle.clone();
            let resumed_from = session.lifecycle.clone();
            let retired = Arc::new(AtomicBool::new(false));
            let retired_in = retired.clone();
            self.apply_session_mutation(
                &ctx,
                id,
                Arc::new(move |s| {
                    if retired_by_row(s, &resumed_from) {
                        retired_in.store(true, AtomicOrdering::SeqCst);
                        return;
                    }
                    s.lifecycle = lifecycle.clone();
                }),
            )
            .await
            .map_err(resume_mutate_err)?;
            // Nothing to stop: a Rich Chat resume starts no process.
            if retired.load(AtomicOrdering::SeqCst) {
                return Err(ResumeError::NotRunning(
                    "Session was retired while it was resuming".to_string(),
                ));
            }
            self.broadcaster.send(ServerEvent::SessionState {
                session_id: id.to_string(),
                state: LifecycleState::WaitingForHuman,
                reason,
            });
            return Ok(serialize_session(
                worktree.as_ref().map(|w| w.id.as_str()),
                home.id(),
                &updated,
            ));
        }

        // Already-running guard: a live pane/pty must not be torn down by a
        // redundant resume (double-click, or resume racing the create-time
        // spawn). If something is already alive, report current state.
        if self.live.is_running(&session, &self.tmux) {
            return Ok(serialize_session(
                worktree.as_ref().map(|w| w.id.as_str()),
                home.id(),
                &session,
            ));
        }

        let resumed = self
            .resume_spawn(&home, &worktree, &session, &scope_root, &cwd)
            .await;
        match self.reap_if_retired(&session).await {
            Some(Retired::Deleted) => {
                return Err(ResumeError::NotFound(format!("Session '{id}' not found")))
            }
            Some(Retired::Done) => {
                return Err(ResumeError::NotRunning(
                    "Session was retired while it was resuming".to_string(),
                ))
            }
            None => {}
        }
        let (restored_from_history, newly_captured_chat_id) = resumed?;

        let mut updated = session.clone();
        // Self-heal only — never overwrite an already-known id (matches the
        // guard every other capture call site in this file uses). Before
        // spawn_session's fresh-launch branch threaded its own captured id
        // back through, this path was unreachable with agent_chat_id
        // already Some (the restore-argv branch already gates its own
        // capture attempt on is_none()) — now that fresh-launch can also
        // return a captured id (e.g. a plugin's provide_chat_id minting one
        // unconditionally on every spawn), this needs its own explicit
        // guard too.
        if session.agent_chat_id.is_none() && newly_captured_chat_id.is_some() {
            updated.agent_chat_id = newly_captured_chat_id;
        }
        updated.lifecycle = SessionLifecycle {
            state: LifecycleState::Working,
            reason: None,
            last_transition_at: now_iso(),
        };

        // Only the fields resume owns: the spawn above takes seconds, and the
        // row may have changed under our snapshot.
        let lifecycle = updated.lifecycle.clone();
        let chat_id = updated.agent_chat_id.clone();
        let spawned_from = session.lifecycle.clone();
        let retired = Arc::new(AtomicBool::new(false));
        let retired_in = retired.clone();
        self.apply_session_mutation(
            &ctx,
            id,
            Arc::new(move |s| {
                if retired_by_row(s, &spawned_from) {
                    retired_in.store(true, AtomicOrdering::SeqCst);
                    return;
                }
                s.lifecycle = lifecycle.clone();
                if s.agent_chat_id.is_none() {
                    s.agent_chat_id.clone_from(&chat_id);
                }
            }),
        )
        .await
        .map_err(resume_mutate_err)?;
        if retired.load(AtomicOrdering::SeqCst) {
            self.live.stop_processes(&session, &self.tmux);
            return Err(ResumeError::NotRunning(
                "Session was retired while it was resuming".to_string(),
            ));
        }

        // Cross-part gap: `ServerEvent` has no `SessionResumed` variant (the
        // wire `ServerMessage::SessionResumed` exists but the internal event +
        // vst-ws mapping lack it), so we emit the lifecycle `working` change
        // instead — the status signal the client's `sessionStates` resolution
        // needs. `restoredFromHistory` is therefore not delivered on the wire.
        let _ = restored_from_history;
        self.broadcaster.send(ServerEvent::SessionState {
            session_id: id.to_string(),
            state: LifecycleState::Working,
            reason: None,
        });

        Ok(serialize_session(
            worktree.as_ref().map(|w| w.id.as_str()),
            home.id(),
            &updated,
        ))
    }

    /// The agent-or-terminal spawn branch of `resume_session`. Returns
    /// `(restored_from_history, newly_captured_chat_id)`.
    async fn resume_spawn(
        &self,
        home: &SessionHome,
        worktree: &Option<WorktreeRecord>,
        session: &SessionRecord,
        scope_root: &str,
        cwd: &str,
    ) -> Result<(bool, Option<String>), ResumeError> {
        if session.r#type == SessionType::Agent {
            let setup = self.resolve_session_setup(session);
            let plugin = resolve_plugin(setup.cli);
            let channel = session_channel(session.channel, Some(session.use_tmux));
            let ask_support = if setup.harness_known {
                plugin.ask_support(channel)
            } else {
                vst_types::AskSupport::Unsupported {
                    reason: "This agent's mode was deleted.",
                }
            };
            let base_id = session
                .home
                .permission_base_id(worktree.as_ref().map(|w| w.id.as_str()));
            let effective = vst_agents::permissions::resolve_for_session(
                &self.store,
                &session.id,
                base_id.as_deref(),
            )
            .await
            .map_err(|e| ResumeError::Internal(format!("Failed to resolve permissions: {e}")))?;
            let permission =
                vst_agents::permissions::decision_level(vst_agents::permissions::launch_decision(
                    effective,
                    ask_support,
                    vst_agents::permissions::LaunchKind::Relaunch,
                ))
                .ok_or_else(|| {
                    ResumeError::AskUnsupported(if setup.harness_known {
                        crate::permission_routes::format_ask_unsupported_message(
                            plugin.as_ref(),
                            channel,
                        )
                    } else {
                        crate::permission_routes::DELETED_MODE_ASK_MESSAGE.to_string()
                    })
                })?;
            let model = setup
                .harness_known
                .then_some(setup.model.as_deref())
                .flatten();
            let mut launch_cfg = LaunchConfig {
                home: home.clone(),
                ctx: PluginContext {
                    scope_root: PathBuf::from(&scope_root),
                    cwd: PathBuf::from(cwd),
                    home: session.home.clone(),
                    worktree: worktree.clone(),
                },
                session: session.clone(),
                daemon_port: self.daemon_port,
                model: model.map(str::to_string),
                account_dir: None,
                permission,
            };
            // The account is applied BEFORE the restore command is built: the
            // CLI-store readers need the account folder, and a broken account
            // must refuse the spawn (R7, Decision 3/6).
            let (mut env, resolved) = account_sessions::account_launch_env(
                plugin.as_ref(),
                self.accounts_port(),
                setup.cli.as_str(),
                &launch_cfg,
            )
            .map_err(|e| {
                ResumeError::Account(account_sessions::stored_account_problem(
                    e,
                    session.account_id.as_deref(),
                ))
            })?;
            let account_dir = resolved.dir.clone();
            launch_cfg.account_dir = account_dir.clone();
            let restore_argv = plugin
                .get_restore_command(RestoreArgs {
                    session,
                    home,
                    scope_root: &scope_root,
                    cwd,
                    model,
                    account_dir: account_dir.clone(),
                    permission,
                })
                .await;

            if let Some(mut argv) = restore_argv {
                // Resume path: spawn from explicit restore argv.
                plugin.setup_workspace_hooks(&scope_root).await;
                ensure_binary_on_path(plugin.as_ref(), &env).map_err(ResumeError::Internal)?;
                // Unset first (inner wrapper), then the tmux key wrapper (outer).
                argv = account_sessions::account_unset_argv(
                    plugin.as_ref(),
                    &resolved,
                    &mut env,
                    argv,
                );
                if session.use_tmux {
                    argv = account_sessions::tmux_key_safe_launch(
                        plugin.as_ref(),
                        &resolved,
                        &mut env,
                        argv,
                    );
                }
                let ready = plugin.get_ready_signal();
                self.spawn_session_from_argv(
                    session,
                    cwd,
                    worktree.as_ref().map(|w| w.id.as_str()),
                    argv,
                    env,
                    &ready,
                )
                .await
                .map_err(ResumeError::Internal)?;
                let _ = self
                    .store
                    .set_launched_permission_level(&session.id, permission)
                    .await;

                // Self-heal a missing chat id (fills a GAP — never overwrites).
                let mut captured = None;
                if session.agent_chat_id.is_none() {
                    if let Some(cid) = plugin
                        .capture_chat_id(CaptureArgs {
                            session,
                            home,
                            scope_root: &scope_root,
                            cwd,
                            worktree: worktree.as_ref(),
                            account_dir: account_dir.clone(),
                        })
                        .await
                    {
                        captured = Some(cid);
                    }
                }
                return Ok((true, captured));
            }

            // Fresh launch path: re-deliver the original create prompt ONLY
            // when no conversation was ever established (`agentChatId` absent,
            // or the stored id has no real conversation — Decision 5).
            let mut established = true;
            if session.agent_chat_id.is_some() {
                established = plugin
                    .chat_established(RestoreArgs {
                        session,
                        home,
                        scope_root: &scope_root,
                        cwd,
                        model,
                        account_dir: account_dir.clone(),
                        permission,
                    })
                    .await;
            }
            let replay_initial_prompt = session.initial_prompt.is_some()
                && (session.agent_chat_id.is_none() || !established);
            let user_prompt = if replay_initial_prompt {
                session.initial_prompt.clone()
            } else {
                None
            };
            let built = launch_prompt(
                home,
                worktree.as_ref(),
                session,
                setup.instructions.clone(),
                user_prompt,
            );
            let captured = spawn_session_for_home(
                home,
                worktree.as_ref(),
                session,
                &*plugin,
                self.daemon_port,
                built.system_prompt,
                built.task_prompt,
                model.map(str::to_string),
                &self.tmux,
                &self.live,
                self.accounts_port(),
                permission,
            )
            .await
            .map_err(ResumeError::Internal)?;
            let _ = self
                .store
                .set_launched_permission_level(&session.id, permission)
                .await;
            return Ok((false, captured));
        }

        // Terminal session — spawn a new shell session (best-effort).
        match home {
            SessionHome::Project(project) => {
                let wt_path = worktree.as_ref().map(|_| cwd);
                self.spawn_terminal(project, session, wt_path, session.use_tmux)
                    .await
            }
            SessionHome::Vibe(vibe) => {
                self.spawn_vibe_terminal(vibe, session, session.use_tmux)
                    .await
            }
        }
        .map_err(ResumeError::Internal)?;
        Ok((false, None))
    }

    /// Resolve an agent session's harness, model, and mode instructions
    /// through the unified `resolve_agent_setup` resolver.
    pub(crate) fn resolve_session_setup(&self, session: &SessionRecord) -> AgentSetup {
        let modes = load_modes();
        let live_cli = self
            .json_registry
            .get(&session.id)
            .map(|live| provider_to_cli(live.get_cli()));
        resolve_agent_setup(session, &modes, live_cli)
    }

    /// `spawnSessionFromArgv` orchestration (services/spawn.ts) — spawn a
    /// session from an explicit argv with no prompt composition. Ported here
    /// because the resume path needs it and no other crate exposes it.
    ///
    /// Waits for the plugin's ready sentinel (bounded by `ready.fallback_ms`)
    /// instead of sleeping the full fallback unconditionally: both callers
    /// (`POST /sessions/:id/resume`, `PATCH /sessions/:id/channel`) hold their
    /// HTTP response open for this, and opencode's fallback alone is 10s.
    ///
    /// A pane/PTY that is already gone once the wait ends means the CLI died on
    /// startup — e.g. an argv the installed version rejects. That is reported as
    /// an error rather than success: silently returning `Ok` is what let a
    /// channel flip persist onto a dead terminal (`state=exited`, nothing ever
    /// drawn). See
    /// `.vibekit/reports/2026-10-22-opencode-rich-chat-to-terminal-resume.md`.
    pub(crate) async fn spawn_session_from_argv(
        &self,
        session: &SessionRecord,
        cwd: &str,
        worktree_id: Option<&str>,
        argv: Vec<String>,
        env: HashMap<String, String>,
        ready: &ReadySignal,
    ) -> Result<(), String> {
        if !session.use_tmux {
            let command = argv.first().cloned().unwrap_or_default();
            let args = if argv.len() > 1 {
                argv[1..].to_vec()
            } else {
                vec![]
            };
            let handle = spawn_child(SpawnChildOptions {
                command,
                args,
                cwd: PathBuf::from(cwd),
                env,
                cols: 80,
                rows: 24,
                session_id: session.id.clone(),
                home: session.home.clone(),
                worktree_id: worktree_id.map(str::to_string),
            })
            .map_err(|e| e.to_string())?;
            let live = &self.live;
            live.register_direct_pty(&session.id, handle.clone());
            if let Err(err) = await_ready_pty(&handle, ready, &argv).await {
                // Nothing usable to leave behind: drop it from the registry (so
                // the caller doesn't think a stream exists) and reap it.
                live.remove_direct_pty_if(&session.id, &handle);
                handle.kill();
                return Err(err);
            }
            return Ok(());
        }
        if self.tmux.has_session(&session.tmux_name) {
            self.tmux.kill_session(&session.tmux_name);
        }
        self.tmux
            .new_session(&NewSessionOptions {
                name: session.tmux_name.clone(),
                cwd: Some(PathBuf::from(cwd)),
                env,
                command: Some(argv.clone()),
                remain_on_exit: true,
            })
            .map_err(|e| e.to_string())?;
        await_ready_tmux(&self.tmux, &session.tmux_name, ready, &argv).await
    }

    /// `POST /sessions/:id/reset` — archive the current agent session and spawn
    /// a fresh one in its place: same tab position (isMain/sortOrder/worktreeId
    /// inherited), same name unless a new prompt re-derives it. Optionally
    /// switches mode (reset-with-mode-switch). The archive + replacement happen
    /// in the SAME `mutate_project` call so a worktree never has zero live main
    /// sessions in persisted state (Risk #2).
    ///
    /// Ordered so a data-loss step can never happen before validation
    /// (plan Decision 4): validate/move ids up → stop-first → summary/export →
    /// commit (point of no return) → release → carry rows → archive → spawn.
    pub async fn reset_session(
        &self,
        id: &str,
        body: &ResetBody,
    ) -> Result<ResetResult, ResetError> {
        self.reset_session_with_caller(id, body, None).await
    }

    pub async fn reset_session_with_caller(
        &self,
        id: &str,
        body: &ResetBody,
        caller_session_id: Option<&str>,
    ) -> Result<ResetResult, ResetError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| ResetError::NotFound(format!("Session '{id}' not found")))?;
        let (home, worktree, session) = match &ctx {
            SessionContext::Worktree {
                project,
                worktree,
                session,
            } => (
                vst_types::SessionHome::Project(project.clone()),
                Some(worktree.clone()),
                session.clone(),
            ),
            SessionContext::Direct { project, session } => (
                vst_types::SessionHome::Project(project.clone()),
                None,
                session.clone(),
            ),
            SessionContext::Vibe { vibe, session } => (
                vst_types::SessionHome::Vibe(vibe.clone()),
                None,
                session.clone(),
            ),
            SessionContext::Global { .. } => {
                return Err(ResetError::NotFound(format!("Session '{id}' not found")));
            }
        };
        let base_id = session
            .home
            .permission_base_id(worktree.as_ref().map(|w| w.id.as_str()));
        if session.r#type != SessionType::Agent {
            return Err(ResetError::NotAgent(
                "Reset only applies to agent sessions".to_string(),
            ));
        }
        if session.archived_at.is_some() {
            return Err(ResetError::Archived("Session already archived".to_string()));
        }

        // --- Step 1: validate everything before any teardown -----------------
        if self
            .json_registry
            .get(id)
            .is_some_and(|a| a.has_pending_permissions())
        {
            return Err(ResetError::SessionBusy(
                "Answer or stop the approval first.".to_string(),
            ));
        }
        if session.use_tmux
            && self
                .is_terminal_awaiting_approval(&session, base_id.as_deref())
                .await
        {
            return Err(ResetError::AwaitingApproval(
                "Waiting for approval in the terminal.".to_string(),
            ));
        }
        // The account planner runs first: it decides the replacement's account,
        // the hand-over, and (for an explicit switch) the carry + break kind
        // (Decision 7). Everything else stays this function's existing logic.
        let plan = self.plan_account_switch(&session, body).await?;
        // Carry precedence: `carryOver` wins; else `handoffText` ⇒ summary; else
        // `handoff: true` ⇒ summary; else nothing. An explicit account switch
        // overrides it with the carry its hand-over implies.
        let carry_over = plan.carry_over().unwrap_or(match body.carry_over {
            Some(c) => c,
            None => {
                if body.handoff_text.is_some() || body.handoff.unwrap_or(false) {
                    CarryOver::Summary
                } else {
                    CarryOver::Nothing
                }
            }
        });
        let when_busy = body.when_busy.unwrap_or(WhenBusy::Stop);
        let queued = body.queued.unwrap_or(QueuedPolicy::Carry);
        if carry_over == CarryOver::Nothing && body.handoff_text.is_some() {
            return Err(ResetError::BadRequest(
                "carryOver \"none\" cannot be combined with handoffText".to_string(),
            ));
        }

        // reset-with-mode-switch: resolve + validate the REQUESTED mode (id or
        let modes = load_modes();
        let current_setup = self.resolve_session_setup(&session);
        let (requested_mode_id, effective_mode_id, effective_cli, effective_mode_icon, to_mode) =
            if body.mode_id.is_some() || body.cli.is_some() {
                let setup = resolve_create_setup(
                    &modes,
                    body.mode_id.as_deref(),
                    body.cli,
                    body.model.clone(),
                )
                .map_err(|e| match e {
                    CreateSetupError::ModeNotFound(id) => {
                        ResetError::ModeNotFound(mode_not_found_message(&id))
                    }
                    CreateSetupError::CliMismatch { .. } => {
                        ResetError::BadRequest("mode_cli_mismatch".to_string())
                    }
                    CreateSetupError::MissingModeOrCli => {
                        ResetError::NoMode("Session has no mode or cli; cannot reset".to_string())
                    }
                })?;
                let to_mode = setup
                    .mode_id
                    .as_deref()
                    .and_then(|id| modes.iter().find(|m| m.id == id))
                    .map(|m| m.name.clone());
                (
                    setup.mode_id.clone(),
                    setup.mode_id,
                    setup.cli,
                    setup.mode_icon,
                    to_mode,
                )
            } else {
                if !current_setup.harness_known {
                    if let Some(mid) = &session.mode_id {
                        return Err(ResetError::ModeNotFound(mode_not_found_message(mid)));
                    }
                    return Err(ResetError::NoMode(
                        "Session has no mode; cannot reset".to_string(),
                    ));
                }
                let eff_mode_id = current_setup.mode.as_ref().map(|m| m.id.clone());
                let eff_icon = current_setup
                    .mode
                    .as_ref()
                    .and_then(|m| m.icon.clone())
                    .or_else(|| session.mode_icon.clone());
                let to_mode = current_setup.mode.as_ref().map(|m| m.name.clone());
                (None, eff_mode_id, current_setup.cli, eff_icon, to_mode)
            };

        // Channel resolution moved up from after the release: an early return
        // here must never happen once the old runtime is gone.
        let explicit_channel = body.channel;
        if explicit_channel == Some(Channel::Pty) {
            return Err(ResetError::BadRequest(
                "Reset cannot replace a session with the pty channel; choose a terminal or rich chat channel"
                    .to_string(),
            ));
        }
        let base_channel: Option<Channel> = explicit_channel.or(session.channel);
        let wants_json = base_channel == Some(Channel::Json);
        let json_unsupported = json_unsupported_for_cli(effective_cli).is_some();
        if explicit_channel == Some(Channel::Json) && json_unsupported {
            return Err(ResetError::JsonUnsupported(
                "The target mode's CLI does not support Rich Chat (json)".to_string(),
            ));
        }
        let downgrade_to_tmux = wants_json && json_unsupported && explicit_channel.is_none();
        let is_json_channel = wants_json && !downgrade_to_tmux;
        let new_channel = if downgrade_to_tmux {
            Channel::Tmux
        } else {
            base_channel.unwrap_or(Channel::Tmux)
        };
        let new_use_tmux = if downgrade_to_tmux {
            true
        } else if explicit_channel.is_some() {
            new_channel == Channel::Tmux
        } else {
            session.use_tmux
        };
        let old_channel = session_channel(session.channel, Some(session.use_tmux));
        crate::permission_routes::validate_relaunch_permissions(
            &self.store,
            id,
            base_id.as_deref(),
            resolve_plugin(effective_cli).as_ref(),
            new_channel,
            self.current_ask_support(&session),
        )
        .await
        .map_err(|e| match e {
            crate::permission_routes::PermissionRouteError::AskUnsupported(m) => {
                ResetError::AskUnsupported(m)
            }
            other => ResetError::Internal(format!("{other:?}")),
        })?;
        // The replacement launches on the target's STORED choice, which can
        // differ from what the target runs now (Terminal: flip pending a
        // restart). An Ask agent may not cause either to be Auto-approve.
        if let Some(caller) = caller_session_id.filter(|c| *c != id) {
            let resolved =
                vst_agents::permissions::resolve_for_session(&self.store, id, base_id.as_deref())
                    .await
                    .map_err(|e| ResetError::Internal(e.to_string()))?;
            let replacement_level =
                vst_agents::permissions::decision_level(vst_agents::permissions::launch_decision(
                    resolved,
                    resolve_plugin(effective_cli).ask_support(new_channel),
                    vst_agents::permissions::LaunchKind::Relaunch,
                ))
                .unwrap_or(vst_types::PermissionLevel::AutoApprove);
            if replacement_level == vst_types::PermissionLevel::AutoApprove {
                self.check_agent_caller_may_target(
                    Some(caller),
                    vst_types::PermissionLevel::AutoApprove,
                )
                .await
                .map_err(|e| match e {
                    ChatRouteError::PermissionAgentCaller(m) => {
                        ResetError::PermissionAgentCaller(m)
                    }
                    other => ResetError::Internal(format!("{other:?}")),
                })?;
            }
        }
        // A plain (non-tmux) terminal has no scrollback to capture.
        if carry_over == CarryOver::Transcript && old_channel == Channel::Pty {
            return Err(ResetError::BadRequest(
                "Transcript export is not available for plain (non-tmux) terminals".to_string(),
            ));
        }

        // Break kind (plan Decision 2): `switch` iff the requested mode resolves
        // to a DIFFERENT mode id than the current one, else `reset`. An explicit
        // account switch is always `switch`.
        let break_kind = plan.break_kind().unwrap_or(match &requested_mode_id {
            Some(m) if session.mode_id.as_deref() != Some(m.as_str()) => SessionBreakKind::Switch,
            _ => SessionBreakKind::Reset,
        });
        let old_cli = current_setup.harness_known.then_some(current_setup.cli);
        // A model override belongs to the CLI and mode it was picked under.
        let mode_requested = body.mode_id.is_some() || body.cli.is_some();
        let same_setup = old_cli == Some(effective_cli)
            && (!mode_requested || effective_mode_id == session.mode_id);
        let new_model_override = body
            .model
            .clone()
            .or_else(|| same_setup.then(|| session.model_override.clone()).flatten());
        let from_provider = old_cli.map(|c| c.as_str().to_string());
        let to_provider = Some(effective_cli.as_str().to_string());
        let from_mode = current_setup.mode.as_ref().map(|m| m.name.clone());
        let effective_cli = Some(effective_cli);

        // Name: keep the old name UNLESS an explicit new prompt was given.
        let new_name = match &body.prompt {
            Some(p) => {
                let slug = slugify_prompt(p);
                if slug.is_empty() {
                    session.name.clone().unwrap_or_default()
                } else {
                    slug
                }
            }
            None => session.name.clone().unwrap_or_default(),
        };

        let home_id = match &session.home {
            vst_types::HomeId::Project(pid) => pid.clone(),
            vst_types::HomeId::Vibe(vid) => vid.clone(),
        };
        let scope_id = worktree
            .as_ref()
            .map(|w| w.id.clone())
            .unwrap_or_else(|| home_id.clone());
        let new_id = generate_session_id(&scope_id, SessionType::Agent);

        let wt_id = worktree.as_ref().map(|w| w.id.as_str());
        let old_dir =
            AgentPaths::default().home_session_data_dir(&session.home, wt_id, &session.id);
        let new_dir = AgentPaths::default().home_session_data_dir(&session.home, wt_id, &new_id);

        // A Terminal target carries queued review comments on its launch prompt,
        // which tmux caps: refuse up front (blocks alone; the full quoted prompt
        // is re-checked once the summary and queued turns are known), before
        // anything is stopped.
        if !is_json_channel && old_channel == Channel::Json && queued == QueuedPolicy::Carry {
            if let Some(agent) = self.json_registry.get(&session.id) {
                let blocks: String = agent
                    .queued_reviews()
                    .iter()
                    .map(|r| crate::reset_carry::carried_message_with_review("", r))
                    .collect::<Vec<_>>()
                    .join(crate::reset_carry::LAUNCH_PART_SEP);
                if let Some(too_large) =
                    crate::reset_carry::terminal_launch_prompt_too_large(&blocks)
                {
                    return Err(ResetError::Review(too_large));
                }
            }
        }

        // Register the in-flight flag (second concurrent reset ⇒ InProgress).
        // The drop guard removes it on every exit path, including errors.
        let flag = self.reset_cancels.register(&session.id).ok_or_else(|| {
            ResetError::InProgress("A reset is already in progress for this session".to_string())
        })?;
        let cancelled = flag.cancelled();
        let _reset_guard = ResetGuard {
            cancels: self.reset_cancels.clone(),
            id: session.id.clone(),
        };

        // --- Step 2: stop-first ---------------------------------------------
        let (mut withdrawn, interrupted) = self
            .stop_for_reset(&session, old_channel, when_busy, carry_over, cancelled)
            .await?;

        // --- Step 3: summary / transcript export ----------------------------
        let prepared = match self
            .prepare_carry(
                &session,
                body,
                carry_over,
                interrupted,
                old_channel,
                &old_dir,
                &new_dir,
                cancelled,
            )
            .await
        {
            Ok(p) => p,
            Err(e) => {
                self.cleanup_failed_reset(&session.id, &withdrawn, &new_dir)
                    .await;
                return Err(e);
            }
        };

        // The base of the replacement's prompt (summary / transcript pointer, then
        // the user's prompt), known before the point of no return so the Terminal
        // launch cap can see the WHOLE quoted prompt.
        let marker_text = match carry_over {
            CarryOver::Nothing => None,
            CarryOver::Summary => prepared.handoff_text.clone(),
            CarryOver::Transcript => prepared
                .transcript_path
                .as_ref()
                .map(|p| transcript_instruction(p)),
            // The model already has its own context: rows are carried and the
            // replacement resumes the copied native chat id, so no text.
            CarryOver::Native => None,
        };

        let mut prompt_parts: Vec<String> = Vec::new();
        // `marker_text` is daemon-made plain text (summary / instruction) but the
        // prompt pipeline expects wire form, so escape it; `body.prompt` already is.
        if let Some(t) = &marker_text {
            prompt_parts.push(vst_agents::skill_tokens::escape_skill_text(t));
        }
        if let Some(p) = &body.prompt {
            prompt_parts.push(p.clone());
        }
        // A Terminal target's launch prompt carries review blocks in the tmux
        // command line (capped): refuse before the old agent is touched.
        if !is_json_channel
            && queued == QueuedPolicy::Carry
            && withdrawn.iter().any(|t| t.review.is_some())
        {
            let parts = crate::reset_carry::terminal_launch_parts(
                &prompt_parts,
                withdrawn
                    .iter()
                    .map(|t| (t.message.as_str(), t.review.as_ref())),
            );
            if let Some(too_large) = crate::reset_carry::terminal_launch_prompt_too_large(
                &parts.join(crate::reset_carry::LAUNCH_PART_SEP),
            ) {
                self.cleanup_failed_reset(&session.id, &withdrawn, &new_dir)
                    .await;
                return Err(ResetError::Review(too_large));
            }
        }

        // The native hand-over copies this session's history into the target
        // account BEFORE the point of no return: a failure aborts with the old
        // session intact (Decision 7).
        if let Err(e) = plan.apply_transfers() {
            tracing::warn!(session_id = %session.id, error = ?e, "account hand-over refused; session left unchanged");
            self.cleanup_failed_reset(&session.id, &withdrawn, &new_dir)
                .await;
            return Err(e);
        }

        // --- Step 4: point of no return -------------------------------------
        if flag.commit().is_err() {
            self.cleanup_failed_reset(&session.id, &withdrawn, &new_dir)
                .await;
            return Err(ResetError::Cancelled(
                "The reset was cancelled; the old agent is unchanged.".to_string(),
            ));
        }

        // --- Step 5: final sweep + release ----------------------------------
        if old_channel == Channel::Json {
            let mut swept = self.sweep_queued_turns(&session.id);
            withdrawn.append(&mut swept);
        }
        self.release_session_runtime(&session, false).await;
        // A dropped queued turn's comments go back to the panel; a carried one
        // keeps its hold (rehomed below to the turn that delivers it).
        if queued != QueuedPolicy::Carry {
            for review in withdrawn.iter().filter_map(|t| t.review.as_ref()) {
                self.restore_hold(
                    &review.hold_id,
                    vst_types::review::RestoreReason::TurnCancelled,
                )
                .await;
            }
        }

        // --- Step 6: carry rows + break marker ------------------------------
        // The replacement's Rich Chat runtime opens its transcript store in this
        // dir; with Carry over = Nothing nothing else creates it before then,
        // and opening a store in a missing dir panics.
        if is_json_channel {
            let _ = std::fs::create_dir_all(&new_dir);
        }
        // (text, mentions, review): a Rich Chat target keeps each carried turn's
        // sidecar and its review comments.
        let carried_messages: Vec<crate::reset_carry::CarriedMessage> =
            if queued == QueuedPolicy::Carry {
                withdrawn
                    .iter()
                    .map(|t| (t.message.clone(), t.mentions.clone(), t.review.clone()))
                    .collect()
            } else {
                Vec::new()
            };
        // A terminal target cannot take separate queued turns, so its carried
        // queued text rides on the persisted initial prompt (and opts.prompt).
        // Its review comments ride only the LAUNCH prompt (rendered, escaped into
        // wire form), never the persisted one: comment text is not stored on the
        // session record.
        let launch_parts = if is_json_channel {
            prompt_parts.clone()
        } else {
            let parts = crate::reset_carry::terminal_launch_parts(
                &prompt_parts,
                carried_messages
                    .iter()
                    .map(|(m, _, r)| (m.as_str(), r.as_ref())),
            );
            prompt_parts.extend(carried_messages.iter().map(|(m, _, _)| m.clone()));
            parts
        };
        let new_initial_prompt = if prompt_parts.is_empty() {
            None
        } else {
            Some(prompt_parts.join("\n\n---\n\n"))
        };
        let launch_prompt = if launch_parts.is_empty() {
            None
        } else {
            Some(launch_parts.join(crate::reset_carry::LAUNCH_PART_SEP))
        };

        let mut new_session = SessionRecord {
            id: new_id.clone(),
            worktree_id: session.worktree_id.clone(),
            home: session.home.clone(),
            is_main: session.is_main,
            sort_order: session.sort_order,
            r#type: SessionType::Agent,
            mode_id: effective_mode_id.clone(),
            mode_icon: effective_mode_icon,
            account_id: plan.target_account(),
            name: Some(new_name),
            name_source: if body.prompt.is_some() {
                Some(SessionNameSource::Auto)
            } else {
                session.name_source
            },
            tmux_name: tmux_name_for_session(&new_id),
            use_tmux: new_use_tmux,
            channel: Some(new_channel),
            lifecycle: SessionLifecycle {
                state: LifecycleState::NotStarted,
                reason: None,
                last_transition_at: now_iso(),
            },
            initial_prompt: new_initial_prompt.clone(),
            parent_session_id: session.parent_session_id.clone(),
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            superseded_by: None,
            pr: None,
            transcript_ref: match &home {
                vst_types::SessionHome::Project(p) => match &worktree {
                    Some(w) => {
                        transcript_ref_for_worktree(p.id.clone(), &w.id, &new_id, is_json_channel)
                    }
                    None => transcript_ref_for_direct(p.id.clone(), &new_id, is_json_channel),
                },
                vst_types::SessionHome::Vibe(v) => {
                    transcript_ref_for_vibe(&v.id, &new_id, is_json_channel)
                }
            },
            draft_prompt: None,
            draft_config: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: new_model_override,
            pinned_at: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: session.dir.clone(),
            cli: effective_cli,
            last_turn_ended_at: None,
            last_viewed_at: session.last_viewed_at.clone(),
        };
        plan.finish_record(&mut new_session);

        let marker_accounts = plan.marker_accounts();
        // Carry the old transcript into the replacement (plan Decision 1): only
        // for `summary`/`transcript`, and only when BOTH the old and final
        // channels are Rich Chat (json). Runs BEFORE `mutate_project` so the new
        // store is fully filled before the replacement record is announced.
        // A Rich Chat account switch always writes the marker, any carry (A9).
        if (carry_over != CarryOver::Nothing || plan.is_account_switch())
            && old_channel == Channel::Json
            && is_json_channel
        {
            match effective_cli {
                Some(cli) => {
                    let old_id = session.id.clone();
                    let new_id_c = new_id.clone();
                    let marker = SessionBreakMarker {
                        kind: break_kind,
                        from_provider: from_provider.clone(),
                        to_provider: to_provider.clone(),
                        provider: cli_id_to_provider(cli),
                        summary: marker_text.clone(),
                        carry_over: Some(carry_over),
                        from_mode: from_mode.clone(),
                        to_mode: to_mode.clone(),
                        ts: now_iso(),
                        from_account: marker_accounts.0.clone(),
                        to_account: marker_accounts.1.clone(),
                    };
                    let mut skip_turn_ids: Vec<String> =
                        withdrawn.iter().map(|t| t.turn_id.clone()).collect();
                    if let Some(h) = &prepared.handoff_turn_id {
                        skip_turn_ids.push(h.clone());
                    }
                    let carry_dir = new_dir.clone();
                    if let Err(e) = tokio::task::spawn_blocking(move || {
                        carry_session_transcript(
                            &old_dir,
                            &old_id,
                            &carry_dir,
                            &new_id_c,
                            marker,
                            &skip_turn_ids,
                        )
                    })
                    .await
                    {
                        eprintln!(
                            "reset: transcript carry failed for {} -> {}: {e}",
                            session.id, new_id
                        );
                    }
                }
                None => eprintln!(
                    "reset: effective mode '{effective_mode_id:?}' vanished; skipping transcript carry"
                ),
            }
        }

        // Held terminal deliveries must leave the old session BEFORE it is
        // archived: afterwards a poll would resolve it `gone` and fail them.
        // Their jobs stop and immediate sends fail; schedule rows stay claimed
        // and `waiting` (so the poller cannot re-claim one for the old session)
        // until `reassign_scheduled_messages` below un-claims and moves them in
        // one statement. A failed archive re-arms them in place.
        self.terminal_delivery.stop_for_reset(&session.id).await;

        // --- Step 7: archive + replacement in one locked mutation -----------
        // `handoffSummary` is the summary for `summary`, absent otherwise.
        let archived_summary = if carry_over == CarryOver::Summary {
            prepared.handoff_text.clone()
        } else {
            None
        };
        let archived_at = now_iso();
        let old_id = session.id.clone();
        // Copy the old session's permission choice (or its absence) to the
        // new id before the swap. Allowed kinds are not copied.
        if let Err(e) = self
            .store
            .copy_session_permission_choice(&old_id, &new_id)
            .await
        {
            let _ = tokio::fs::remove_dir_all(&new_dir).await;
            self.terminal_delivery
                .rearm_after_failed_reset(&session.id)
                .await;
            for review in withdrawn.iter().filter_map(|t| t.review.as_ref()) {
                self.restore_hold(
                    &review.hold_id,
                    vst_types::review::RestoreReason::SendFailed,
                )
                .await;
            }
            return Err(ResetError::Internal(e.to_string()));
        }
        let wt_id_opt = worktree.as_ref().map(|w| w.id.clone());
        let swap = ReplacementSwap {
            old_id: old_id.clone(),
            replacement: new_session.clone(),
            archived_at: archived_at.clone(),
            handoff_summary: archived_summary,
            carry_over,
        };
        // Both arms yield the pin the locked mutation actually moved: that is
        // authoritative for everything downstream (swap, snapshot, spawn), not
        // the pre-read `session.pinned_at`.
        let new_id_c = new_id.clone();
        let mutated: Result<Option<String>, StoreError> = match &home {
            vst_types::SessionHome::Project(project) => self
                .store
                .mutate_project(&project.id, move |p| {
                    let rows = match &wt_id_opt {
                        Some(wt_id) => {
                            &mut p
                                .worktrees
                                .iter_mut()
                                .find(|w| &w.id == wt_id)
                                .ok_or_else(|| {
                                    StoreError::Mutation(format!("worktree '{wt_id}' not found"))
                                })?
                                .sessions
                        }
                        None => &mut p.direct_sessions,
                    };
                    swap.apply(rows)?;
                    Ok(p.clone())
                })
                .await
                .map(|p| {
                    project_sessions(&p)
                        .find(|s| s.id == new_id_c)
                        .and_then(|s| s.pinned_at.clone())
                }),
            vst_types::SessionHome::Vibe(vibe) => self
                .store
                .mutate_vibe(&vibe.id, move |v| {
                    swap.apply(&mut v.chats)?;
                    Ok(v.clone())
                })
                .await
                .map(|v| {
                    v.chats
                        .iter()
                        .find(|s| s.id == new_id_c)
                        .and_then(|s| s.pinned_at.clone())
                }),
        };
        let carried = match mutated {
            Ok(carried) => carried,
            Err(e) => {
                // The export above may have created the new session's data dir; a
                // failed mutation means no replacement record exists, so remove it
                // (the same AgentPaths the carry used) to avoid leaking an orphaned
                // store (plan 2.5).
                let _ = tokio::fs::remove_dir_all(&new_dir).await;
                let _ = self.store.clear_session_permissions(&new_id).await;
                // The old session stays: its stopped terminal rows go back to the
                // poller, and the holds of carried (withdrawn) turns - kept for the
                // replacement that will never exist - return to the panel. A
                // restore of a hold step 5 already restored is a no-op.
                self.terminal_delivery
                    .rearm_after_failed_reset(&session.id)
                    .await;
                for review in withdrawn.iter().filter_map(|t| t.review.as_ref()) {
                    self.restore_hold(
                        &review.hold_id,
                        vst_types::review::RestoreReason::SendFailed,
                    )
                    .await;
                }
                let msg = e.to_string();
                return Err(if msg.contains("Session already archived") {
                    ResetError::Archived("Session already archived".to_string())
                } else {
                    ResetError::Internal(msg)
                });
            }
        };
        new_session.pinned_at = carried.clone();

        let _ = self.store.clear_allowed_kinds(&old_id).await;

        self.live.subagent_notify.forget_subagent_notify(&old_id);

        // Scheduled messages follow the user to the replacement session — they
        // would otherwise fire at the archived one and fail out of sight.
        if let Ok(n) = self
            .store
            .reassign_scheduled_messages(&old_id, &new_id, &now_iso())
            .await
        {
            if n > 0 {
                self.broadcast_scheduled_meta(&new_id).await;
            }
        }

        // The replacement takes the old id's `pinned-all` slot BEFORE it is
        // announced, so it first renders already in position. Only a moved pin
        // touches the list (an unpinned old id is never in it).
        if carried.is_some() {
            let (swap_old, swap_new) = (old_id.clone(), new_id.clone());
            let swapped = self
                .store
                .update_ordered_list(PINNED_ALL, move |ids| {
                    crate::ordered_lists::swap_pinned_all_id(ids, &swap_old, &swap_new)
                })
                .await;
            crate::ordered_lists::announce_pinned_all(&self.broadcaster, swapped, &new_id);
        }

        let wt_id_for_serialize = worktree.as_ref().map(|w| w.id.clone());
        // Re-read the pin right before snapshotting: a `pin_session` landing
        // after the locked mutation must not be lost from the announcement.
        let latest_pin = match find_session_context(&self.store, &new_id).await {
            Some(ctx) => ctx.session().and_then(|s| s.pinned_at.clone()),
            None => carried.clone(),
        };
        new_session.pinned_at = latest_pin;
        let new_session_serialized =
            serialize_session(wt_id_for_serialize.as_deref(), &home_id, &new_session);
        let (event_project_id, event_vibe_id) = match &new_session.home {
            vst_types::HomeId::Project(pid) => (Some(pid.clone()), None),
            vst_types::HomeId::Vibe(vid) => (None, Some(vid.clone())),
        };
        self.broadcaster.send(ServerEvent::SessionCreated {
            session_id: new_id.clone(),
            worktree_id: wt_id_for_serialize,
            project_id: event_project_id,
            vibe_id: event_vibe_id,
            session_type: "agent".to_string(),
            mode: Some(new_session.mode_id.clone().unwrap_or_default()),
            snapshot: Some((&new_session_serialized).into()),
            parent_session_id: new_session.parent_session_id.clone(),
        });
        // Superseded-by AFTER the replacement is announced: clients follow the
        // active selection to `superseded_by` on this event, so the new id must
        // already be in their session list or they fall back to the project home.
        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: old_id.clone(),
            // `Some(None)` clears the old row's pin — only when one moved.
            pinned_at: carried.is_some().then_some(None),
            channel: None,
            name: None,
            archived_at: Some(archived_at),
            sort_order: None,
            pr: None,
            superseded_by: Some(new_id.clone()),
            is_main: Some(false),
            parent_session_id: None,
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
            mode_id: None,
            mode_icon: None,
        });

        vst_spaces::SpaceService::new(self.store.clone(), self.broadcaster.clone())
            .swap_session_id(&old_id, &new_id)
            .await;

        // --- Step 8/9: spawn the replacement (detached) ----------------------
        let session_id = new_session.id.clone();
        let daemon_port = self.daemon_port;
        let json_prompt = new_initial_prompt.clone();
        let routes = self.clone();
        let json_target = is_json_channel;
        // The carried summary / "read the previous chat" instruction belongs
        // behind the break card's toggle, so it goes out as a silent first turn
        // (the agent still receives it). Only when the card actually exists:
        // the rows were carried (old and new channel both Rich Chat).
        let silent_marker = ((carry_over != CarryOver::Nothing || plan.is_account_switch())
            && old_channel == Channel::Json
            && is_json_channel)
            .then(|| {
                marker_text
                    .as_deref()
                    .map(vst_agents::skill_tokens::escape_skill_text)
            })
            .flatten();
        let user_prompt = body.prompt.clone();
        let terminal_native = plan.is_account_switch() && !json_target && plan.handover_is_native();
        tokio::spawn(async move {
            if json_target {
                // Step 9: for a json target call `start_json_create_turn`
                // directly. `spawn_new_session_for_channel` wraps it in its own
                // `tokio::spawn` and returns at once, so a message enqueued
                // after it could run first and take the system prompt.
                let (first_prompt, first_silent) = match &silent_marker {
                    Some(m) => (Some(m.clone()), true),
                    None => (json_prompt, false),
                };
                let prompt = first_prompt.filter(|p| !p.trim().is_empty());
                // A native hand-over opens the session on the copied native
                // chat id and sends nothing (touch 8).
                if prompt.is_some()
                    || carried_messages.is_empty()
                    || carry_over == CarryOver::Native
                {
                    start_json_create_turn(
                        StartJsonCreateTurnOpts {
                            review: None,
                            turn_id: None,
                            session_id: session_id.clone(),
                            prompt,
                            silent: first_silent,
                            daemon_port,
                            store: routes.store.clone(),
                            broadcaster: routes.broadcaster.clone(),
                        },
                        &routes.json_registry,
                    )
                    .await;
                }
                // The user's own prompt follows the silent marker as an
                // ordinary (visible) turn, FIFO.
                let mut later: Vec<crate::reset_carry::CarriedMessage> = Vec::new();
                if silent_marker.is_some() {
                    later.extend(
                        user_prompt
                            .filter(|p| !p.trim().is_empty())
                            .map(|p| (p, Vec::new(), None)),
                    );
                }
                // Carried queued messages go FIFO strictly after turn 1.
                later.extend(carried_messages);
                crate::reset_carry::carry_to_json(&routes, &session_id, daemon_port, later).await;
            } else {
                // A Terminal target receives carried comments inside its launch
                // prompt: the holds follow the new session and are consumed once
                // the spawn succeeded, restored if it failed.
                let holds = crate::reset_carry::terminal_holds(&carried_messages);
                crate::reset_carry::rehome_terminal_holds(&routes, &holds, &session_id).await;
                // A Terminal native switch resumes the copied chat id instead
                // of launching fresh (touch 9; Decision 7 channel table).
                let spawned = if terminal_native {
                    routes
                        .resume_session(&session_id)
                        .await
                        // A resume sends no launch prompt.
                        .map(|_| Launch::NotDelivered)
                        .map_err(|e| match e {
                            ResumeError::Account(problem) => problem.message(),
                            ResumeError::NotFound(m)
                            | ResumeError::NotRunning(m)
                            | ResumeError::Archived(m)
                            | ResumeError::BadRequest(m)
                            | ResumeError::AskUnsupported(m)
                            | ResumeError::Internal(m) => m,
                        })
                } else {
                    match home {
                        vst_types::SessionHome::Project(project) => {
                            routes
                                .spawn_new_session_for_channel_checked(SpawnChannelOpts {
                                    project,
                                    worktree,
                                    session: new_session,
                                    prompt: launch_prompt,
                                    daemon_port,
                                    skip_auto_turn: false,
                                    launch_kind: vst_agents::permissions::LaunchKind::Relaunch,
                                })
                                .await
                        }
                        vst_types::SessionHome::Vibe(vibe) => {
                            routes
                                .run_vibe_agent_spawn_job(
                                    &vibe,
                                    &new_session,
                                    launch_prompt.as_deref(),
                                    vst_agents::permissions::LaunchKind::Relaunch,
                                )
                                .await
                        }
                    }
                };
                crate::reset_carry::settle_terminal_holds(&routes, &holds, &spawned).await;
            }
        });

        Ok(ResetResult {
            ok: true,
            archived_session_id: old_id,
            new_session_id: new_id,
            account_switch: plan.result(),
            // A Rich Chat account switch always writes a card, any carry (A9).
            break_kind: (carry_over != CarryOver::Nothing || plan.is_account_switch())
                .then_some(break_kind),
            carry_over,
        })
    }

    /// Stop the old agent's running turn (stop-first, plan Decision 4 step 2).
    ///
    /// JSON: withdraw every queued turn into the editing hold (whether the
    /// policy is `carry` or `drop`) and record only the ones THIS reset moved —
    /// turns the user was already editing stay held and untouched. Then stop
    /// the active turn and wait (bounded) for the queue to settle; a timeout
    /// resubmits exactly the recorded turns. `whenBusy=wait` just waits for the
    /// queue to drain (bounded by the opt-in queue cap) and carries nothing.
    ///
    /// Terminal: `whenBusy=wait` polls the stored lifecycle; `summary` on a
    /// working tmux session sends the plugin's `interrupt_keys` first. Returns
    /// `(withdrawn turns, whether a running turn was interrupted)`.
    async fn stop_for_reset(
        &self,
        session: &SessionRecord,
        channel: Channel,
        when_busy: WhenBusy,
        carry_over: CarryOver,
        cancelled: &AtomicBool,
    ) -> Result<(Vec<WithdrawnTurn>, bool), ResetError> {
        match channel {
            Channel::Json => {
                let Some(agent) = self.json_registry.get(&session.id) else {
                    return Ok((Vec::new(), false));
                };
                match when_busy {
                    WhenBusy::Wait => {
                        match wait_settled(&agent, HANDOFF_QUEUE_WAIT, cancelled).await {
                            SettledWait::Settled => Ok((Vec::new(), false)),
                            SettledWait::Cancelled => Err(ResetError::Cancelled(
                                "The reset was cancelled; the old agent is unchanged.".to_string(),
                            )),
                            SettledWait::TimedOut => Err(ResetError::BusyTimeout(
                                "The agent is still busy with its current turn; nothing changed."
                                    .to_string(),
                            )),
                        }
                    }
                    WhenBusy::Stop => {
                        let meta = agent.get_meta();
                        if meta.active_turn_id.is_none() && agent.is_settled() {
                            return Ok((Vec::new(), false));
                        }
                        let mut withdrawn = Self::withdraw_queued_turns(&agent, &meta);
                        let had_active = agent.stop_active_turn(None);
                        match wait_settled(&agent, STOP_FIRST_TIMEOUT, cancelled).await {
                            SettledWait::Settled => {}
                            SettledWait::Cancelled => {
                                self.restore_withdrawn(&agent, &withdrawn).await;
                                return Err(ResetError::Cancelled(
                                    "The reset was cancelled; the old agent is unchanged."
                                        .to_string(),
                                ));
                            }
                            SettledWait::TimedOut => {
                                self.restore_withdrawn(&agent, &withdrawn).await;
                                return Err(ResetError::BusyTimeout(
                                    "The agent did not stop within 10 seconds; the messages this reset moved were restored."
                                        .to_string(),
                                ));
                            }
                        }
                        // Sweep once more: turns may have arrived during the wait.
                        let meta = agent.get_meta();
                        withdrawn.extend(Self::withdraw_queued_turns(&agent, &meta));
                        Ok((withdrawn, had_active))
                    }
                }
            }
            _ => {
                if when_busy == WhenBusy::Wait {
                    return match self
                        .wait_terminal_idle(&session.id, HANDOFF_QUEUE_WAIT, cancelled)
                        .await
                    {
                        SettledWait::Settled => Ok((Vec::new(), false)),
                        SettledWait::Cancelled => Err(ResetError::Cancelled(
                            "The reset was cancelled; the old agent is unchanged.".to_string(),
                        )),
                        SettledWait::TimedOut => Err(ResetError::BusyTimeout(
                            "The agent is still busy with its current turn; nothing changed."
                                .to_string(),
                        )),
                    };
                }
                // Only a summary needs the old agent to run one more turn; for
                // `nothing`/`transcript` releasing the runtime is the stop.
                if carry_over != CarryOver::Summary {
                    return Ok((Vec::new(), false));
                }
                let state = self.stored_lifecycle_state(&session.id).await;
                if state != Some(LifecycleState::Working) {
                    return Ok((Vec::new(), false));
                }
                // An Escape into an idle Claude Code TUI opens rewind, so keys
                // are only sent when the stored state says it is working.
                if session.use_tmux {
                    let setup = self.resolve_session_setup(session);
                    if setup.harness_known {
                        let plugin = resolve_plugin(setup.cli);
                        let keys: Vec<String> = plugin
                            .interrupt_keys()
                            .iter()
                            .map(|s| (*s).to_string())
                            .collect();
                        let tmux = self.tmux.clone();
                        let target = vst_proc::tmux::exact_pane(&session.tmux_name);
                        let _ = tokio::task::spawn_blocking(move || {
                            for key in keys {
                                let _ = tmux.send_keys(&target, &key, false);
                            }
                        })
                        .await;
                    }
                }
                match self
                    .wait_terminal_idle(&session.id, STOP_FIRST_TIMEOUT, cancelled)
                    .await
                {
                    SettledWait::Settled => Ok((Vec::new(), true)),
                    SettledWait::Cancelled => Err(ResetError::Cancelled(
                        "The reset was cancelled; the old agent is unchanged.".to_string(),
                    )),
                    SettledWait::TimedOut => Err(ResetError::BusyTimeout(
                        "The agent did not stop within 10 seconds; nothing changed.".to_string(),
                    )),
                }
            }
        }
    }

    /// Withdraw every queued turn not already held, recording the ones moved.
    fn withdraw_queued_turns(agent: &JsonAgentSession, meta: &SessionMeta) -> Vec<WithdrawnTurn> {
        let held: HashSet<String> = meta.editing_turn_ids.iter().cloned().collect();
        let mut out = Vec::new();
        for turn_id in &meta.queued_turn_ids {
            if held.contains(turn_id) {
                continue;
            }
            if let Some(edit) = agent.begin_edit_queued_turn(turn_id) {
                // Detach the review BEFORE any release: `release()` cancels the
                // held turns and would otherwise restore comments that are about
                // to be carried (both panel and agent would then have them).
                let review = agent.take_review(turn_id);
                out.push(WithdrawnTurn {
                    turn_id: turn_id.clone(),
                    message: edit.message,
                    attachments: edit.attachments,
                    mentions: edit.mentions,
                    review,
                });
            }
        }
        out
    }

    /// Withdraw any turns queued after the stop step so the release does not
    /// turn them into struck-through `cancelled` rows.
    fn sweep_queued_turns(&self, session_id: &str) -> Vec<WithdrawnTurn> {
        let Some(agent) = self.json_registry.get(session_id) else {
            return Vec::new();
        };
        let meta = agent.get_meta();
        Self::withdraw_queued_turns(&agent, &meta)
    }

    /// Remove the new data dir and restore the withdrawn turns after a failure.
    async fn cleanup_failed_reset(
        &self,
        session_id: &str,
        withdrawn: &[WithdrawnTurn],
        new_dir: &Path,
    ) {
        if let Some(agent) = self.json_registry.get(session_id) {
            self.restore_withdrawn(&agent, withdrawn).await;
        }
        let _ = tokio::fs::remove_dir_all(new_dir).await;
    }

    /// Stored lifecycle state of a session (terminal stop-first polling).
    async fn stored_lifecycle_state(&self, session_id: &str) -> Option<LifecycleState> {
        find_session_context(&self.store, session_id)
            .await
            .and_then(|ctx| ctx.session().map(|s| s.lifecycle.state))
    }

    /// Poll a terminal session's stored lifecycle until it leaves `working`.
    async fn wait_terminal_idle(
        &self,
        session_id: &str,
        timeout: Duration,
        cancelled: &AtomicBool,
    ) -> SettledWait {
        if self.stored_lifecycle_state(session_id).await != Some(LifecycleState::Working) {
            return SettledWait::Settled;
        }
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if cancelled.load(AtomicOrdering::SeqCst) {
                return SettledWait::Cancelled;
            }
            if self.stored_lifecycle_state(session_id).await != Some(LifecycleState::Working) {
                return SettledWait::Settled;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return SettledWait::TimedOut;
            }
            tokio::time::sleep(Duration::from_millis(100).min(deadline - now)).await;
        }
    }

    /// Produce the carried content for `summary`/`transcript` (step 3).
    #[allow(clippy::too_many_arguments)]
    async fn prepare_carry(
        &self,
        session: &SessionRecord,
        body: &ResetBody,
        carry_over: CarryOver,
        interrupted: bool,
        old_channel: Channel,
        old_dir: &Path,
        new_dir: &Path,
        cancelled: &AtomicBool,
    ) -> Result<CarryPrepared, ResetError> {
        match carry_over {
            CarryOver::Nothing => Ok(CarryPrepared::default()),
            // Native hand-over copies the CLI's own session store instead of
            // preparing a summary/transcript; nothing to prepare here.
            CarryOver::Native => Ok(CarryPrepared::default()),
            CarryOver::Summary => {
                // The CLI `--summary-file` path sends both fields: use the text
                // and run no handoff turn.
                if let Some(text) = body.handoff_text.clone() {
                    return Ok(CarryPrepared {
                        handoff_text: Some(text),
                        ..Default::default()
                    });
                }
                let handoff_path = handoff_path_for(&session.id);
                let instruction = handoff_instruction(&handoff_path, interrupted);
                let (text, turn_id) = self
                    .run_handoff(session, &handoff_path, &instruction, cancelled)
                    .await
                    .map_err(|f| match f {
                        HandoffFailure::Cancelled => ResetError::Cancelled(f.message()),
                        other => ResetError::HandoffFailed(other.message()),
                    })?;
                Ok(CarryPrepared {
                    handoff_text: Some(text),
                    handoff_turn_id: turn_id,
                    transcript_path: None,
                })
            }
            CarryOver::Transcript => {
                let out = new_dir.join(TRANSCRIPT_EXPORT_FILENAME);
                if old_channel == Channel::Json {
                    let old_id = session.id.clone();
                    let old_dir = old_dir.to_path_buf();
                    let out_c = out.clone();
                    tokio::task::spawn_blocking(move || {
                        export_transcript_markdown(&old_dir, &old_id, &out_c)
                    })
                    .await
                    .map_err(|e| ResetError::Internal(format!("transcript export failed: {e}")))?
                    .map_err(|e| ResetError::Internal(format!("transcript export failed: {e}")))?;
                } else {
                    let scrollback = self
                        .tmux
                        .capture_pane(
                            &vst_proc::tmux::exact_pane(&session.tmux_name),
                            &CapturePaneOptions {
                                lines: Some(10_000),
                                escape: false,
                            },
                        )
                        .map_err(|e| {
                            ResetError::Internal(format!("terminal scrollback export failed: {e}"))
                        })?;
                    let out_c = out.clone();
                    tokio::task::spawn_blocking(move || export_scrollback(&scrollback, &out_c))
                        .await
                        .map_err(|e| {
                            ResetError::Internal(format!("transcript export failed: {e}"))
                        })?
                        .map_err(|e| {
                            ResetError::Internal(format!("transcript export failed: {e}"))
                        })?;
                }
                Ok(CarryPrepared {
                    transcript_path: Some(out),
                    ..Default::default()
                })
            }
        }
    }

    /// `POST /sessions/:id/reset/cancel` — flip the in-flight reset's flag.
    /// Returns `false` when no reset is running or it already passed its point
    /// of no return (plan Decision 5).
    pub fn cancel_reset(&self, id: &str) -> bool {
        self.reset_cancels
            .get(id)
            .map(|flag| flag.cancel())
            .unwrap_or(false)
    }

    /// `POST /sessions/:id/handoff` — write-only: runs the handoff turn but
    /// does NOT archive or respawn (unlike reset's `--handoff` option). No
    /// archivedAt guard for terminal sessions (a standalone handoff summary is
    /// meaningful even after a session is archived); an archived Rich Chat
    /// session returns no summary without being run, so no runtime is revived.
    pub async fn handoff_session(&self, id: &str) -> Result<HandoffResult, HandoffRouteError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| HandoffRouteError::NotFound(format!("Session '{id}' not found")))?;
        let session = match &ctx {
            SessionContext::Worktree { session, .. }
            | SessionContext::Direct { session, .. }
            | SessionContext::Vibe { session, .. } => session,
            SessionContext::Global { .. } => {
                return Err(HandoffRouteError::NotFound(format!(
                    "Session '{id}' not found"
                )));
            }
        };
        if session.r#type != SessionType::Agent {
            return Err(HandoffRouteError::NotAgent(
                "Handoff only applies to agent sessions".to_string(),
            ));
        }

        let handoff_path = handoff_path_for(&session.id);
        let instruction = handoff_instruction(&handoff_path, false);
        let never_cancelled = AtomicBool::new(false);
        let summary = self
            .run_handoff(session, &handoff_path, &instruction, &never_cancelled)
            .await
            .ok()
            .map(|(s, _turn_id)| s);
        Ok(HandoffResult {
            ok: true,
            handoff_summary: summary,
        })
    }

    /// Run a bounded handoff turn for a session, returning the summary text if written
    /// plus the handoff turn's id for the `json` channel (`None` for terminal/pty).
    ///
    /// For Rich Chat (`Channel::Json`), delivers the handoff instruction as a chat turn
    /// and waits for the session to settle (up to `self.handoff_timeout`).
    /// For terminal sessions (tmux/pty), pastes to tmux or writes to pty and polls for the file.
    /// `cancelled` aborts either wait promptly (plan Decision 5).
    async fn run_handoff(
        &self,
        session: &SessionRecord,
        path: &Path,
        instruction: &str,
        cancelled: &AtomicBool,
    ) -> Result<(String, Option<String>), HandoffFailure> {
        let channel = session_channel(session.channel, Some(session.use_tmux));
        match channel {
            Channel::Json => {
                self.run_json_handoff_turn(session, path, instruction, cancelled)
                    .await
            }
            _ => match run_handoff_turn(&session.tmux_name, channel, path, instruction, cancelled)
                .await
            {
                Ok(true) => match read_handoff_file_or_null(path).await {
                    Ok(Some(text)) if !text.is_empty() => Ok((text, None)),
                    _ => Err(HandoffFailure::NoSummary),
                },
                Err(HandoffError::Cancelled) => Err(HandoffFailure::Cancelled),
                _ => Err(HandoffFailure::NoSummary),
            },
        }
    }

    async fn run_json_handoff_turn(
        &self,
        session: &SessionRecord,
        path: &Path,
        instruction: &str,
        cancelled: &AtomicBool,
    ) -> Result<(String, Option<String>), HandoffFailure> {
        // An archived session must not get a live runtime spun back up for it
        // (`resolve_json_agent` re-creates released agents).
        if session.archived_at.is_some() {
            return Err(HandoffFailure::EnqueueFailed);
        }
        if path.exists() {
            let _ = tokio::fs::remove_file(path).await;
        }

        let opts = EnqueueChatTurnOpts {
            client_message_id: None,
            silent: false,
            session_id: session.id.clone(),
            // Daemon-made plain text; the chat pipeline expects wire form.
            message: vst_agents::skill_tokens::escape_skill_text(instruction),
            attachments: vec![],
            mentions: vec![],
            daemon_port: self.daemon_port,
            // FIFO, never steer: the instruction waits behind any running turn.
            // (A UI reset on a busy agent therefore waits for that turn, bounded
            // separately by HANDOFF_QUEUE_WAIT.)
            steer: Some(false),
            send_now: false,
            turn_id: None,
            review: None,
            store: self.store.clone(),
            broadcaster: self.broadcaster.clone(),
        };

        let enqueue_res = match enqueue_chat_turn(opts, &self.json_registry).await {
            Ok(res) => res,
            Err(e) => {
                eprintln!("handoff: {}: {:?}", session.id, e);
                return Err(HandoffFailure::EnqueueFailed);
            }
        };
        let turn_id = enqueue_res.turn_id;

        let agent = match self.json_registry.get(&session.id) {
            Some(a) => a,
            None => return Err(HandoffFailure::EnqueueFailed),
        };

        let phase = || {
            let meta = agent.get_meta();
            if meta.active_turn_id.as_deref() == Some(&turn_id) {
                HandoffTurnPhase::Running
            } else if meta.queued_turn_ids.iter().any(|id| id == &turn_id)
                || meta.editing_turn_ids.iter().any(|id| id == &turn_id)
            {
                HandoffTurnPhase::Queued
            } else {
                HandoffTurnPhase::Gone
            }
        };

        let started = wait_for_turn_start(
            phase,
            HANDOFF_QUEUE_WAIT,
            Duration::from_millis(250),
            cancelled,
        )
        .await;

        if !started {
            cleanup_failed_handoff(&agent, &turn_id, path).await;
            return Err(if cancelled.load(AtomicOrdering::SeqCst) {
                HandoffFailure::Cancelled
            } else {
                HandoffFailure::QueueTimeout
            });
        }

        let summary = wait_for_handoff_file(
            path,
            self.handoff_timeout,
            HANDOFF_IDLE_GRACE,
            || agent.is_settled(),
            || agent.settled(),
            cancelled,
        )
        .await;

        match summary {
            Some(s) => Ok((s, Some(turn_id))),
            None => {
                cleanup_failed_handoff(&agent, &turn_id, path).await;
                if cancelled.load(AtomicOrdering::SeqCst) {
                    Err(HandoffFailure::Cancelled)
                } else {
                    eprintln!("handoff: {}: no summary written", session.id);
                    Err(HandoffFailure::NoSummary)
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Group C — send / chat / queue (lines 2226-2606)
    // -----------------------------------------------------------------------

    pub(crate) async fn is_terminal_awaiting_approval(
        &self,
        session: &SessionRecord,
        worktree_id: Option<&str>,
    ) -> bool {
        if session.r#type != SessionType::Agent
            || !session.use_tmux
            || matches!(
                session.lifecycle.state,
                LifecycleState::Done
                    | LifecycleState::Exited
                    | LifecycleState::NotStarted
                    | LifecycleState::Drafting
            )
        {
            return false;
        }
        let resolved =
            vst_agents::permissions::resolve_for_session(&self.store, &session.id, worktree_id)
                .await
                .ok();
        let launched = self
            .store
            .get_launched_permission_level(&session.id)
            .await
            .ok()
            .flatten();
        let on_ask = resolved.is_some_and(|r| r.level == vst_types::PermissionLevel::Ask)
            || launched == Some(vst_types::PermissionLevel::Ask);
        if !on_ask {
            return false;
        }
        let setup = self.resolve_session_setup(session);
        if !setup.harness_known {
            return false;
        }
        let plugin = resolve_plugin(setup.cli);
        let tmux = self.tmux.clone();
        let target_pane = vst_proc::tmux::exact_pane(&session.tmux_name);
        let pane = tokio::task::spawn_blocking(move || {
            let text = tmux.capture_screen(&target_pane).ok()?;
            let (cursor_x, cursor_y) = tmux.pane_cursor(&target_pane).unwrap_or((0, 0));
            Some(vst_types::PaneSnapshot {
                text,
                cursor_x,
                cursor_y,
            })
        })
        .await
        .ok()
        .flatten();
        let Some(pane) = pane else {
            return false;
        };
        plugin.terminal_readiness(&pane) == vst_types::TerminalReadiness::AwaitingApproval
    }

    /// The level the target is ACTUALLY running at, not the stored setting.
    /// A Terminal agent runs at the level it was launched with (a pending
    /// Ask/Auto flip applies only after a restart); a Rich Chat agent runs at
    /// the resolved level unless its harness cannot ask (inherited Ask then
    /// runs Auto). Anything unknown fails closed to Auto-approve.
    async fn target_running_level(
        &self,
        target_session_id: &str,
        target_worktree_id: Option<&str>,
    ) -> Result<vst_types::PermissionLevel, ChatRouteError> {
        use vst_types::PermissionLevel::AutoApprove;
        let Some(ctx) = find_session_context(&self.store, target_session_id).await else {
            return Ok(AutoApprove);
        };
        let (SessionContext::Worktree { session, .. }
        | SessionContext::Direct { session, .. }
        | SessionContext::Vibe { session, .. }) = &ctx
        else {
            return Ok(AutoApprove);
        };
        if session.r#type != SessionType::Agent {
            // A plain terminal is an arbitrary shell: pasted input runs with no
            // approval, so as a send target it is Auto-approve whatever is stored.
            return Ok(AutoApprove);
        }
        let resolved = vst_agents::permissions::resolve_for_session(
            &self.store,
            target_session_id,
            target_worktree_id,
        )
        .await
        .map_err(|e| ChatRouteError::Internal(e.to_string()))?;
        if session_channel(session.channel, Some(session.use_tmux)) != Channel::Json {
            return Ok(self
                .store
                .get_launched_permission_level(target_session_id)
                .await
                .ok()
                .flatten()
                .unwrap_or(AutoApprove));
        }
        Ok(self
            .current_ask_support(session)
            .and_then(|support| {
                vst_agents::permissions::decision_level(vst_agents::permissions::launch_decision(
                    resolved,
                    support,
                    vst_agents::permissions::LaunchKind::Relaunch,
                ))
            })
            .unwrap_or(AutoApprove))
    }

    async fn check_agent_send_permission(
        &self,
        caller_session_id: Option<&str>,
        target_session_id: &str,
        target_worktree_id: Option<&str>,
    ) -> Result<(), ChatRouteError> {
        if caller_session_id.is_none() {
            return Ok(());
        }
        let target_level = self
            .target_running_level(target_session_id, target_worktree_id)
            .await?;
        self.check_agent_caller_may_target(caller_session_id, target_level)
            .await
    }

    /// An agent on Ask may not send work to (or launch) anything running
    /// Auto-approve. No caller (a human) always passes.
    pub(crate) async fn check_agent_caller_may_target(
        &self,
        caller_session_id: Option<&str>,
        target_level: vst_types::PermissionLevel,
    ) -> Result<(), ChatRouteError> {
        let Some(caller_id) = caller_session_id else {
            return Ok(());
        };
        let caller_base_id = find_session_context(&self.store, caller_id)
            .await
            .as_ref()
            .and_then(crate::permission_routes::permission_base_id);
        let caller_eff = vst_agents::permissions::resolve_for_session(
            &self.store,
            caller_id,
            caller_base_id.as_deref(),
        )
        .await
        .map_err(|e| ChatRouteError::Internal(e.to_string()))?;
        if caller_eff.level == vst_types::PermissionLevel::Ask
            && target_level == vst_types::PermissionLevel::AutoApprove
        {
            return Err(ChatRouteError::PermissionAgentCaller(
                "An agent on Ask cannot send work to an agent on Auto-approve.".to_string(),
            ));
        }
        Ok(())
    }

    /// The send check for every route that delivers or rewrites input for the
    /// target session (chat, schedule, queue edits, reset). No caller header (a
    /// human) passes; a session acting on itself passes; an unknown target is
    /// left to the route's own 404.
    pub async fn guard_agent_caller(
        &self,
        caller_session_id: Option<&str>,
        target_session_id: &str,
    ) -> Result<(), ChatRouteError> {
        if caller_session_id.map_or(true, |c| c == target_session_id) {
            return Ok(());
        }
        let Some(ctx) = find_session_context(&self.store, target_session_id).await else {
            return Ok(());
        };
        let target_base_id = crate::permission_routes::permission_base_id(&ctx);
        self.check_agent_send_permission(
            caller_session_id,
            target_session_id,
            target_base_id.as_deref(),
        )
        .await
    }

    /// `POST /sessions/:id/send` — the one way to deliver a message to a
    /// session: raw bytes to a pane for tmux/pty, a chat turn for Rich Chat.
    pub async fn send_session(
        &self,
        id: &str,
        body: InputBody,
    ) -> Result<ChatActionResult, ChatRouteError> {
        self.send_session_with_caller(id, body, None).await
    }

    pub async fn send_session_with_caller(
        &self,
        id: &str,
        body: InputBody,
        caller_session_id: Option<&str>,
    ) -> Result<ChatActionResult, ChatRouteError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        let (session, target_base_id) = match &ctx {
            SessionContext::Worktree { session, .. }
            | SessionContext::Direct { session, .. }
            | SessionContext::Vibe { session, .. } => {
                (session, crate::permission_routes::permission_base_id(&ctx))
            }
            SessionContext::Global { .. } => {
                return Err(ChatRouteError::NotFound(format!(
                    "Session '{id}' not found"
                )));
            }
        };

        self.check_agent_send_permission(caller_session_id, id, target_base_id.as_deref())
            .await?;

        // Rich Chat (json) — "input" means a chat turn, not PTY bytes.
        if session_channel(session.channel, Some(session.use_tmux)) == Channel::Json {
            if session.archived_at.is_some() {
                return Err(ChatRouteError::Archived(
                    "Session is archived — start a new session instead".to_string(),
                ));
            }
            let attachments = self
                .resolve_attachments(id, body.attachment_ids.as_deref())
                .await?;
            if session.lifecycle.state == LifecycleState::Done {
                self.resume_session(id)
                    .await
                    .map_err(ChatRouteError::from_resume)?;
            }
            enqueue_chat_turn(
                EnqueueChatTurnOpts {
                    client_message_id: None,
                    silent: false,
                    session_id: id.to_string(),
                    message: body.data.clone(),
                    attachments,
                    mentions: vec![],
                    daemon_port: self.daemon_port,
                    // D8 — steer a running turn by default; `queue: true` opts out.
                    steer: Some(!body.queue.unwrap_or(false)),
                    send_now: false,
                    turn_id: None,
                    review: None,
                    store: self.store.clone(),
                    broadcaster: self.broadcaster.clone(),
                },
                &self.json_registry,
            )
            .await
            .map_err(ChatRouteError::from_enqueue)?;
            // Mark it working, exactly as POST /chat does — otherwise
            // `vst session send --wait` returns before the turn even starts.
            self.persist_working(id).await;
            self.live.subagent_notify.note_human_turn(id);
            return Ok(ChatActionResult { ok: true });
        }

        // Attachments only make sense on the json channel.
        if let Some(ids) = body.attachment_ids.as_deref() {
            if !ids.is_empty() {
                return Err(ChatRouteError::AttachmentsRequireJson(
                    "Attachments require a Rich Chat (json) session".to_string(),
                ));
            }
        }

        // `data` is wire-form (skill grammar) like every user message;
        // flatten (un-escape + tokens -> `/name args`) once here, the
        // terminal-channel delivery seam.
        let data = vst_agents::skill_resolution::flatten_skill_text(&body.data);
        let send_enter = body.send_enter.unwrap_or(false);
        if data.is_empty() && !send_enter {
            return Err(ChatRouteError::BadRequest(
                "data is empty: nothing to send".into(),
            ));
        }

        if session.lifecycle.state == LifecycleState::Done {
            self.resume_session(id)
                .await
                .map_err(ChatRouteError::from_resume)?;
        }

        if caller_session_id.is_some()
            && session.use_tmux
            && self
                .is_terminal_awaiting_approval(session, target_base_id.as_deref())
                .await
        {
            return Err(ChatRouteError::AwaitingApproval(
                "Waiting for approval in the terminal.".to_string(),
            ));
        }

        if !session.use_tmux {
            let stream = self.live.direct_ptys.read().unwrap().get(id).cloned();
            let Some(stream) = stream.filter(PtyHandle::is_running) else {
                return Err(ChatRouteError::NotRunning(
                    "Session not running".to_string(),
                ));
            };
            // `PtyHandle::write` is a fast in-memory writer lock — no
            // spawn_blocking needed (matches the direct-pty spawn path).
            stream.write(&data);
            if send_enter {
                stream.write("\r");
            }
            return Ok(ChatActionResult { ok: true });
        }

        let buffer_id = format!("_vst_send-{id}");
        let tmux_name = session.tmux_name.clone();
        // Paste-then-submit: pasteBuffer wraps in bracketed-paste markers, so a
        // trailing Enter is required as a separate send-keys (not a "\n" baked
        // into the data) — matches the spawn.ts convention.
        if !data.is_empty() {
            self.tmux
                .paste_buffer(&vst_proc::tmux::exact_pane(&tmux_name), &buffer_id, &data)
                .map_err(|e| ChatRouteError::Internal(format!("Failed to send input: {e}")))?;
        }
        if send_enter {
            self.tmux
                .send_keys(&vst_proc::tmux::exact_pane(&tmux_name), "", true)
                .map_err(|e| ChatRouteError::Internal(format!("Failed to send input: {e}")))?;
        }
        Ok(ChatActionResult { ok: true })
    }

    /// `POST /sessions/:id/chat` — enqueue a user turn. Always accepted (never
    /// 409): queued behind any running turn (FIFO). See
    /// [`chat_session_outcome`](Self::chat_session_outcome) for the HTTP status
    /// and `clientMessageId` handling; this wrapper drops the duplicate flag.
    pub async fn chat_session(
        &self,
        id: &str,
        body: ChatBody,
    ) -> Result<EnqueueChatResult, ChatRouteError> {
        self.chat_session_outcome(id, body).await.map(|o| o.result)
    }

    /// [`chat_session`](Self::chat_session) that also says whether the send was
    /// a duplicate of an already accepted `clientMessageId` (HTTP 200 instead of
    /// 202). A duplicate returns the original `turnId`/`delivery` with the
    /// turn's CURRENT `queuePosition` and enqueues nothing.
    pub async fn chat_session_outcome(
        &self,
        id: &str,
        body: ChatBody,
    ) -> Result<ChatOutcome, ChatRouteError> {
        self.chat_session_outcome_with_caller(id, body, None).await
    }

    pub async fn chat_session_outcome_with_caller(
        &self,
        id: &str,
        body: ChatBody,
        caller_session_id: Option<&str>,
    ) -> Result<ChatOutcome, ChatRouteError> {
        self.guard_agent_caller(caller_session_id, id).await?;
        if let Some(ref m) = body.mentions {
            vst_agents::mention_context::validate_mentions(m)
                .map_err(ChatRouteError::BadRequest)?;
        }
        if let Some(ref cmid) = body.client_message_id {
            let n = cmid.chars().count();
            if n == 0 || n > MAX_CLIENT_MESSAGE_ID_CHARS {
                return Err(ChatRouteError::BadRequest(format!(
                    "clientMessageId must be 1..={MAX_CLIENT_MESSAGE_ID_CHARS} characters"
                )));
            }
        }

        let pre_ctx = self.chat_context(id).await?;

        let Some(cmid) = body.client_message_id.clone() else {
            return self
                .chat_accept(id, body, pre_ctx)
                .await
                .map(|result| ChatOutcome {
                    result,
                    duplicate: false,
                });
        };

        // Idempotent send: the registry's slot store runs the accept at most once.
        drop(pre_ctx);
        let this = self.clone();
        let sid = id.to_string();
        let accepted = self
            .json_registry
            .chat_idempotency()
            .accept_once(id, &cmid, async move {
                // Re-check: this may be a waiter promoted to owner after a failed first
                // send, and the session can have changed while it waited.
                let ctx = this.chat_context(&sid).await?;
                let result = this.chat_accept(&sid, body, ctx).await?;
                Ok(AcceptedSend {
                    turn_id: result.turn_id,
                    queue_position: result.queue_position.max(0) as usize,
                    delivery: result.delivery,
                })
            })
            .await
            .map_err(|e| match e {
                AcceptError::Send(e) => e,
                AcceptError::Task(m) => {
                    ChatRouteError::Internal(format!("chat send task failed: {m}"))
                }
            })?;
        let (accepted, duplicate) = accepted;
        // A duplicate reports where the turn is NOW; no live agent ⇒ not queued.
        let queue_position = match (duplicate, self.json_registry.get(id)) {
            (true, Some(agent)) => agent.queue_position_of(&accepted.turn_id),
            (true, None) => 0,
            (false, _) => accepted.queue_position,
        };
        Ok(ChatOutcome {
            result: EnqueueChatResult {
                turn_id: accepted.turn_id,
                queue_position: queue_position as i64,
                delivery: accepted.delivery,
            },
            duplicate,
        })
    }

    /// The session a chat send targets: exists, not a global draft, not archived.
    async fn chat_context(&self, id: &str) -> Result<SessionContext, ChatRouteError> {
        // Bug 4 fix: an archived session is displayed read-only — never let a
        // chat turn spawn/run a live agent process against it.
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        match &ctx {
            SessionContext::Global { .. } => Err(ChatRouteError::NotFound(format!(
                "Session '{id}' not found"
            ))),
            SessionContext::Worktree { session, .. }
            | SessionContext::Direct { session, .. }
            | SessionContext::Vibe { session, .. }
                if session.archived_at.is_some() =>
            {
                Err(ChatRouteError::Archived(
                    "Session is archived — start a new session instead".to_string(),
                ))
            }
            _ => Ok(ctx),
        }
    }

    /// The accept half of `POST /sessions/:id/chat`: attachments, review hold,
    /// enqueue/steer, lifecycle. `pre_ctx` is the already-checked session.
    async fn chat_accept(
        &self,
        id: &str,
        body: ChatBody,
        pre_ctx: SessionContext,
    ) -> Result<EnqueueChatResult, ChatRouteError> {
        let Some(pre_session) = pre_ctx.session() else {
            return Err(ChatRouteError::NotFound(format!(
                "Session '{id}' not found"
            )));
        };
        let attachments = self
            .resolve_attachments(id, body.attachment_ids.as_deref())
            .await?;

        // Comments that can never be held refuse the send before it wakes a
        // done chat.
        let review_ids: Vec<String> = body.review_comment_ids.clone().unwrap_or_default();
        let review_scope = if review_ids.is_empty() {
            None
        } else {
            if pre_session.channel != Some(Channel::Json) {
                return Err(ChatRouteError::NotJson(format!(
                    "Session '{id}' is not a JSON session"
                )));
            }
            Some(match &pre_ctx {
                SessionContext::Worktree { worktree, .. } => {
                    vst_types::artifacts::ScopeKey::worktree(worktree.id.clone())
                }
                SessionContext::Direct { project, .. } => {
                    vst_types::artifacts::ScopeKey::project(project.id.clone())
                }
                SessionContext::Vibe { .. } => {
                    return Err(ChatRouteError::BadRequest(
                        "comments_unsupported_for_vibe".to_string(),
                    ));
                }
                SessionContext::Global { .. } => {
                    return Err(ChatRouteError::NotFound(format!(
                        "Session '{id}' not found"
                    )));
                }
            })
        };

        if pre_session.lifecycle.state == LifecycleState::Done {
            self.resume_session(id)
                .await
                .map_err(ChatRouteError::from_resume)?;
        }

        // Review comments are held LAST (after every check that can refuse the
        // send), so a refused send never moves a comment.
        let mut review: Option<vst_agents::json_agent_session::ReviewTurn> = None;
        let mut turn_id: Option<String> = None;
        let mut port: Option<Arc<dyn vst_types::review::ReviewPort>> = None;
        if let Some(scope) = review_scope {
            let p = self.json_registry.review_port().ok_or_else(|| {
                ChatRouteError::Internal("Review comments are unavailable".to_string())
            })?;
            let new_turn_id = vst_agents::util::new_uuid_v4();
            let hold = p
                .hold_for_turn(vst_types::review::HoldRequest {
                    hold_id: vst_agents::util::new_uuid_v4(),
                    scope,
                    session_id: id.to_string(),
                    turn_id: new_turn_id.clone(),
                    comment_ids: review_ids,
                    composer_key: Some(format!("session:{id}")),
                })
                .await
                .map_err(ChatRouteError::Review)?;
            review = Some(vst_agents::json_agent_session::ReviewTurn {
                hold_id: hold.hold_id,
                record: hold.record,
            });
            turn_id = Some(new_turn_id);
            port = Some(p);
        }
        let hold_id = review.as_ref().map(|r| r.hold_id.clone());
        let result = enqueue_chat_turn(
            EnqueueChatTurnOpts {
                silent: false,
                session_id: id.to_string(),
                message: body.message.clone(),
                attachments,
                mentions: body.mentions.clone().unwrap_or_default(),
                daemon_port: self.daemon_port,
                steer: Some(!body.queue.unwrap_or(false)),
                send_now: body.send_now.unwrap_or(false),
                turn_id,
                review,
                client_message_id: body.client_message_id.clone(),
                store: self.store.clone(),
                broadcaster: self.broadcaster.clone(),
            },
            &self.json_registry,
        )
        .await;
        let result = match result {
            Ok(r) => r,
            Err(e) => {
                // The comments already left the panel: put them back.
                if let (Some(p), Some(h)) = (&port, &hold_id) {
                    p.restore_hold(h, vst_types::review::RestoreReason::SendFailed)
                        .await;
                }
                return Err(ChatRouteError::from_enqueue(e));
            }
        };

        // Mark the session working while the turn runs (JSON lifecycle, D11).
        self.persist_working(id).await;
        // Someone is actively driving this session, so the unattended
        // subagent-notice budget starts over.
        self.live.subagent_notify.note_human_turn(id);

        Ok(EnqueueChatResult {
            turn_id: result.turn_id,
            queue_position: result.queue_position as i64,
            delivery: result.delivery.map(|d| match d {
                EnqueueDelivery::Queued => Delivery::Queued,
                EnqueueDelivery::Steered => Delivery::Steered,
            }),
        })
    }

    /// `POST /sessions/:id/chat/dismiss-notice` — dismiss the pending notice
    /// slot (subagent-ux-v2). Idempotent: 204 whether or not a slot exists.
    /// 404 if the session is not found or is not a JSON session.
    pub async fn dismiss_notice(&self, id: &str) -> Result<(), ChatRouteError> {
        let ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        // FIX-F: idempotent — no agent means no active slot; still 204.
        if let Some(agent) = self.json_registry.get(id) {
            agent.dismiss_notice_slot();
        }
        drop(ctx);
        Ok(())
    }

    /// `POST /sessions/:id/chat/promote-notice` — run pending notice slot
    /// immediately (subagent-ux-v2). Idempotent: 204 whether or not a slot
    /// exists. 404 if the session is not found or is not a JSON session.
    pub async fn promote_notice(&self, id: &str) -> Result<(), ChatRouteError> {
        let _ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        if let Some(agent) = self.json_registry.get(id) {
            agent.promote_notice_slot();
        }
        Ok(())
    }

    /// `POST /sessions/:id/chat/stop` or `POST /sessions/:id/chat/stop/:turnId` — abort
    /// the ACTIVE turn, keep queued turns (D8/13). No-op (200 with stopped:false)
    /// when only queued turns exist or when turn_id does not match the active turn;
    /// 409 when no JSON agent has ever run for this session.
    pub async fn stop_active_turn(
        &self,
        id: &str,
        turn_id: Option<&str>,
    ) -> Result<StopTurnResult, ChatRouteError> {
        let _ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        let Some(agent) = self.json_registry.get(id) else {
            return Err(ChatRouteError::NoActiveTurn("No active turn".to_string()));
        };
        let stopped = agent.stop_active_turn(turn_id);
        Ok(StopTurnResult { ok: true, stopped })
    }

    /// `DELETE /sessions/:id/chat/queue/:turnId` — cancel ONE queued
    /// (not-yet-started) turn.
    pub async fn cancel_queued_turn(
        &self,
        id: &str,
        turn_id: &str,
    ) -> Result<ChatActionResult, ChatRouteError> {
        let _ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        let removed = self
            .json_registry
            .get(id)
            .map(|a| a.cancel_queued_turn(turn_id))
            .unwrap_or(false);
        if !removed {
            return Err(ChatRouteError::TurnNotFound(format!(
                "Queued turn '{turn_id}' not found"
            )));
        }
        Ok(ChatActionResult { ok: true })
    }

    /// `POST …/chat/queue/:turnId/edit` — withdraw a queued turn into the
    /// editing hold (queue-controls). Returns its raw content + original queue
    /// index. Re-editing an already-held turn re-acquires it (recovery, A5).
    /// 404 when not queued/held.
    pub async fn edit_queued_turn(
        &self,
        id: &str,
        turn_id: &str,
    ) -> Result<EditQueuedResult, ChatRouteError> {
        let _ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        let Some(agent) = self.json_registry.get(id) else {
            return Err(ChatRouteError::TurnNotQueued("not_queued".to_string()));
        };
        let Some(edit) = agent.begin_edit_queued_turn(turn_id) else {
            return Err(ChatRouteError::TurnNotQueued("not_queued".to_string()));
        };
        Ok(EditQueuedResult {
            turn_id: turn_id.to_string(),
            message: edit.message,
            attachments: edit.attachments,
            queue_index: edit.queue_index as i64,
            mentions: if edit.mentions.is_empty() {
                None
            } else {
                Some(edit.mentions)
            },
            review: edit.review.map(|r| r.record.summary()),
        })
    }

    /// `POST …/chat/queue/:turnId/resubmit` — re-enqueue a held turn
    /// (queue-controls). `edited:true` overwrites text/attachments + emits a
    /// superseding user event; `edited:false` restores it unchanged. 404 when
    /// the turn isn't held.
    pub async fn resubmit_queued_turn(
        &self,
        id: &str,
        turn_id: &str,
        body: ResubmitBody,
    ) -> Result<TurnActionResult, ChatRouteError> {
        if let Some(ref m) = body.mentions {
            vst_agents::mention_context::validate_mentions(m)
                .map_err(ChatRouteError::BadRequest)?;
        }

        if find_json_session_context(&self.store, id).await.is_none() {
            return Err(ChatRouteError::NotFound(format!(
                "Session '{id}' not found"
            )));
        }
        let Some(agent) = self.json_registry.get(id) else {
            return Err(ChatRouteError::NotEditing("not_editing".to_string()));
        };

        // Resolve attachment ids only when editing (D5 / A11).
        let mut attachments = vec![];
        if body.edited {
            attachments = self
                .resolve_attachments(id, body.attachment_ids.as_deref())
                .await?;
        }

        let message = if body.edited {
            body.message.clone().unwrap_or_default()
        } else {
            String::new()
        };
        let mentions = body.mentions.unwrap_or_default();
        let ok = agent.resubmit_queued_turn_with(
            turn_id,
            message,
            attachments,
            mentions,
            body.edited,
            body.keep_review.unwrap_or(true),
        );
        if !ok {
            return Err(ChatRouteError::NotEditing("not_editing".to_string()));
        }

        // Drain may have persisted `idle` while the turn was held (R17) — the
        // re-enqueued turn will run, so re-flip the lifecycle to working (A4).
        self.persist_working(id).await;
        Ok(TurnActionResult {
            ok: true,
            turn_id: turn_id.to_string(),
        })
    }

    /// `POST …/chat/queue/:turnId/promote` — "Send now": preempt. Jumps the
    /// target to the front AND aborts the active turn so it runs next; the
    /// aborted turn is dropped (not re-queued).
    pub async fn promote_queued_turn(
        &self,
        id: &str,
        turn_id: &str,
    ) -> Result<TurnActionResult, ChatRouteError> {
        let _ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        let Some(agent) = self.json_registry.get(id) else {
            return Err(ChatRouteError::TurnNotQueued("not_queued".to_string()));
        };
        if !agent.promote_queued_turn(turn_id) {
            return Err(ChatRouteError::TurnNotQueued("not_queued".to_string()));
        }
        Ok(TurnActionResult {
            ok: true,
            turn_id: turn_id.to_string(),
        })
    }

    /// `PATCH …/chat/model` — live-switch the session's model (status-bar
    /// switcher). `model: null` clears the override back to the mode default.
    /// Applies to the NEXT spawned turn; never interrupts a running turn.
    pub async fn patch_chat_model(
        &self,
        id: &str,
        body: PatchModelBody,
    ) -> Result<PatchModelResult, ChatRouteError> {
        if self
            .json_registry
            .get(id)
            .is_some_and(|a| a.has_pending_permissions())
        {
            return Err(ChatRouteError::SessionBusy(
                "Answer or stop the approval first.".to_string(),
            ));
        }
        let model = body.model;
        // `resolve_json_agent` lazily re-creates a released JsonAgentSession.
        // For a session the user marked `done`, refuse instead — sending a
        // message is the deliberate way to bring a done session back.
        let model_ctx = find_session_context(&self.store, id).await;
        if let Some(model_ctx) = &model_ctx {
            if let Some(session) = model_ctx.session() {
                if session.lifecycle.state == LifecycleState::Done {
                    return Err(ChatRouteError::Done(
                        "Session is done — send a message to resume it before switching model."
                            .to_string(),
                    ));
                }
            }
        }

        let resolved = resolve_json_agent(
            id,
            self.daemon_port,
            &self.store,
            &self.json_registry,
            self.broadcaster.clone(),
        )
        .await
        .map_err(ChatRouteError::from_enqueue)?;

        // Validate against the CLI's model list. For a plugin whose list is
        // live and authoritative (claude) a failure to fetch it is an error;
        // for the rest the check stays soft (best-effort list, free text OK
        // when it's unavailable or empty).
        if let Some(m) = &model {
            let cli = provider_to_cli(resolved.mode.cli);
            let plugin = resolve_plugin(cli);
            let list = self.model_catalog.get(cli, plugin.as_ref()).await;
            if plugin.model_list_is_authoritative() {
                if let Some(err) = list.error {
                    return Err(ChatRouteError::ModelListUnavailable(format!(
                        "Can't verify model '{m}': {err}"
                    )));
                }
                if !list.models.contains(m) {
                    return Err(ChatRouteError::UnknownModel(format!(
                        "Unknown model '{m}' for {:?}",
                        resolved.mode.cli
                    )));
                }
            } else if list.error.is_none() && !list.models.is_empty() && !list.models.contains(m) {
                return Err(ChatRouteError::UnknownModel(format!(
                    "Unknown model '{m}' for {:?}",
                    resolved.mode.cli
                )));
            }
        }

        resolved
            .agent
            .set_model(model.clone(), resolved.mode.model.clone())
            .await;
        Ok(PatchModelResult {
            ok: true,
            model: model.or(resolved.mode.model),
        })
    }

    /// `PATCH /sessions/:id/mode` — pick, change, or clear a session's mode
    /// in place without respawning (FA §8).
    pub async fn patch_session_mode(
        &self,
        id: &str,
        body: PatchSessionModeBody,
    ) -> Result<PatchSessionModeResult, PatchSessionModeError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| PatchSessionModeError::NotFound(format!("Session '{id}' not found")))?;
        let (project, worktree, session) = match ctx {
            SessionContext::Worktree {
                project,
                worktree,
                session,
            } => (project, Some(worktree), session),
            SessionContext::Direct { project, session } => (project, None, session),
            SessionContext::Vibe { vibe, session } => {
                return self.patch_vibe_session_mode(&vibe, &session, body).await;
            }
            SessionContext::Global { .. } => {
                return Err(PatchSessionModeError::BadRequest(
                    "Draft sessions cannot change mode via this endpoint".to_string(),
                ));
            }
        };
        if session.r#type != SessionType::Agent {
            return Err(PatchSessionModeError::BadRequest(
                "Only agent sessions can have a mode".to_string(),
            ));
        }

        let modes = load_modes();
        let before_setup = self.resolve_session_setup(&session);
        let session_cli = session
            .cli
            .or_else(|| before_setup.harness_known.then_some(before_setup.cli));

        let (new_mode_id, new_mode_icon, new_mode_name) = match body
            .mode_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => {
                let setup =
                    resolve_create_setup(&modes, Some(raw), None, None).map_err(|e| match e {
                        CreateSetupError::ModeNotFound(m) => {
                            PatchSessionModeError::BadRequest(mode_not_found_message(&m))
                        }
                        CreateSetupError::CliMismatch { .. }
                        | CreateSetupError::MissingModeOrCli => {
                            PatchSessionModeError::BadRequest(mode_not_found_message(raw))
                        }
                    })?;
                if let Some(s_cli) = session_cli {
                    if setup.cli != s_cli {
                        return Err(PatchSessionModeError::BadRequest(
                            "mode_cli_mismatch".to_string(),
                        ));
                    }
                }
                let name = setup
                    .mode_id
                    .as_deref()
                    .and_then(|mid| modes.iter().find(|m| m.id == mid))
                    .map(|m| m.name.clone());
                (setup.mode_id, setup.mode_icon, name)
            }
            None => (None, None, None),
        };

        let mut updated_session = session.clone();
        updated_session.mode_id = new_mode_id.clone();
        updated_session.mode_icon = new_mode_icon.clone();
        let after_setup = resolve_agent_setup(&updated_session, &modes, None);
        let applies_on_next_spawn = before_setup.instructions != after_setup.instructions
            || before_setup.model != after_setup.model;

        let sid = id.to_string();
        let wt_id = worktree.as_ref().map(|w| w.id.clone());
        let upd_mode_id = new_mode_id.clone();
        let upd_mode_icon = new_mode_icon.clone();
        self.store
            .mutate_project(&project.id, move |p| {
                if let Some(ref wid) = wt_id {
                    for w in &mut p.worktrees {
                        if &w.id == wid {
                            for s in &mut w.sessions {
                                if s.id == sid {
                                    s.mode_id = upd_mode_id.clone();
                                    s.mode_icon = upd_mode_icon.clone();
                                    s.cli = s.cli.or(session_cli);
                                }
                            }
                        }
                    }
                } else {
                    for s in &mut p.direct_sessions {
                        if s.id == sid {
                            s.mode_id = upd_mode_id.clone();
                            s.mode_icon = upd_mode_icon.clone();
                            s.cli = s.cli.or(session_cli);
                        }
                    }
                }
                Ok(p.clone())
            })
            .await
            .map_err(|e| PatchSessionModeError::Internal(e.to_string()))?;

        if let Some(live) = self.json_registry.get(id) {
            live.set_mode(new_mode_id.clone(), new_mode_name);
        }

        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: id.to_string(),
            pinned_at: None,
            channel: None,
            name: None,
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: None,
            parent_session_id: None,
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
            mode_id: Some(new_mode_id.clone()),
            mode_icon: Some(new_mode_icon),
        });

        let serialized = serialize_session(
            worktree.as_ref().map(|w| w.id.as_str()),
            &project.id,
            &updated_session,
        );
        Ok(PatchSessionModeResult {
            ok: true,
            session: serialized,
            applies_on_next_spawn,
        })
    }

    /// `spawnTtyForAgent` helper (Group D, daemon/src/routes/sessions.ts lines 2617-2708).
    /// Spawns tmux/pty process for an EXISTING agent session (worktree OR direct),
    /// resuming its `agentChatId` when one exists (P3 json→tty, R1.2/R1.3).
    /// Reuses the same restore primitives as POST /resume — `get_restore_command` ->
    /// `spawn_session_from_argv` — with a fresh-launch fallback for an empty session.
    async fn spawn_tty_for_agent(
        &self,
        home: &SessionHome,
        worktree: Option<&WorktreeRecord>,
        session: &mut SessionRecord,
        plugin: &dyn AgentPlugin,
        model: Option<&str>,
        context: Option<&str>,
    ) -> Result<(), String> {
        // A deleted Vibe folder is recreated before the restore lookup, hooks
        // and spawn look at it (no-op for projects).
        ensure_home_folder(home)?;
        let ctx_resolved = resolved_context_of_home(home.clone(), worktree.cloned(), &session.dir);
        let scope_root = ctx_resolved.scope_root;
        let cwd = ctx_resolved.cwd;

        let channel = session_channel(session.channel, Some(session.use_tmux));
        let base_id = session
            .home
            .permission_base_id(worktree.map(|w| w.id.as_str()));
        let permission = vst_agents::permissions::resolve_launch_level(
            &self.store,
            &session.id,
            base_id.as_deref(),
            plugin.ask_support(channel),
            vst_agents::permissions::LaunchKind::Relaunch,
        )
        .await?;

        let mut launch_cfg = LaunchConfig {
            home: home.clone(),
            ctx: PluginContext {
                scope_root: PathBuf::from(&scope_root),
                cwd: PathBuf::from(&cwd),
                home: session.home.clone(),
                worktree: worktree.cloned(),
            },
            session: session.clone(),
            daemon_port: self.daemon_port,
            model: model.map(str::to_string),
            account_dir: None,
            permission,
        };
        // Account first (Decision 3/6): the restore command and the chat-id
        // capture both read the CLI's own store under the account folder.
        let (mut env, resolved) = account_sessions::account_launch_env(
            plugin,
            self.accounts_port(),
            plugin.name(),
            &launch_cfg,
        )
        .map_err(|e| {
            crate::account_sessions::stored_account_problem(e, session.account_id.as_deref())
                .message()
        })?;
        let account_dir = resolved.dir.clone();
        launch_cfg.account_dir = account_dir.clone();
        let restore_argv = plugin
            .get_restore_command(RestoreArgs {
                session,
                home,
                scope_root: &scope_root,
                cwd: &cwd,
                model,
                account_dir: account_dir.clone(),
                permission,
            })
            .await;

        if let Some(mut argv) = restore_argv {
            // Resume path — same as POST /resume: self-heal hooks, then spawn the argv.
            plugin.setup_workspace_hooks(&scope_root).await;
            ensure_binary_on_path(plugin, &env)?;
            // Unset first (inner wrapper), then the tmux key wrapper (outer).
            argv = account_sessions::account_unset_argv(plugin, &resolved, &mut env, argv);
            if session.use_tmux {
                argv = account_sessions::tmux_key_safe_launch(plugin, &resolved, &mut env, argv);
            }
            let ready = plugin.get_ready_signal();
            self.spawn_session_from_argv(
                session,
                &cwd,
                worktree.map(|w| w.id.as_str()),
                argv,
                env,
                &ready,
            )
            .await?;
            let _ = self
                .store
                .set_launched_permission_level(&session.id, permission)
                .await;

            // Self-heal only — never overwrite an already-known id.
            if session.agent_chat_id.is_none() {
                let captured_id = plugin
                    .capture_chat_id(CaptureArgs {
                        session,
                        home,
                        scope_root: &scope_root,
                        cwd: &cwd,
                        worktree,
                        account_dir: account_dir.clone(),
                    })
                    .await;
                if captured_id.is_some() {
                    session.agent_chat_id = captured_id;
                }
            }
        } else {
            // Fresh launch — an empty session with nothing to resume (J12).
            let built = launch_prompt(home, worktree, session, context.map(str::to_string), None);

            let captured_chat_id = spawn_session_for_home(
                home,
                worktree,
                session,
                plugin,
                self.daemon_port,
                built.system_prompt,
                built.task_prompt,
                model.map(str::to_string),
                &self.tmux,
                &self.live,
                self.accounts_port(),
                permission,
            )
            .await?;
            let _ = self
                .store
                .set_launched_permission_level(&session.id, permission)
                .await;
            if session.agent_chat_id.is_none() {
                session.agent_chat_id = captured_chat_id;
            }
        }

        Ok(())
    }

    /// `PATCH /sessions/:id/channel` — live JSON↔terminal toggle (P3, R1.1–R1.7).
    /// Idle-gated (409 when a turn is active/queued/held for edit). Supports BOTH
    /// worktree-backed and direct/project-scoped sessions (R1.5).
    ///
    /// Critical invariant: json→tty resets `lifecycle` to `working`, mirroring
    /// `/resume`. Without this, a record left at `exited` stays `exited` forever
    /// because the lifecycle poller explicitly refuses to touch non-working/idle sessions.
    pub async fn patch_session_channel(
        &self,
        id: &str,
        body: PatchChannelBody,
    ) -> Result<PatchChannelResult, ChannelError> {
        let (routes, id) = (self.clone(), id.to_string());
        detached(
            async move { routes.patch_session_channel_inner(&id, body).await },
            ChannelError::Internal,
        )
        .await
    }

    async fn patch_session_channel_inner(
        &self,
        id: &str,
        body: PatchChannelBody,
    ) -> Result<PatchChannelResult, ChannelError> {
        let target = body.channel;
        let not_found = || ChannelError::NotFound(format!("Session '{id}' not found"));
        let asked = find_session_context(&self.store, id)
            .await
            .ok_or_else(not_found)?;
        let _lock = self.live.lock_spawn(id).await;

        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(not_found)?;
        if retired_while_waiting(&asked, &ctx) {
            return Err(ChannelError::SessionBusy(
                "Session was retired while it was waiting to switch".to_string(),
            ));
        }
        let (home, worktree, mut session) = match ctx.clone() {
            SessionContext::Worktree {
                project,
                worktree,
                session,
            } => (SessionHome::Project(project), Some(worktree), session),
            SessionContext::Direct { project, session } => {
                (SessionHome::Project(project), None, session)
            }
            SessionContext::Vibe { vibe, session } => (SessionHome::Vibe(vibe), None, session),
            SessionContext::Global { .. } => {
                return Err(ChannelError::NotFound(format!("Session '{id}' not found")));
            }
        };
        let before = session.clone();
        let base_id = session
            .home
            .permission_base_id(worktree.as_ref().map(|w| w.id.as_str()));

        if session.r#type != SessionType::Agent {
            return Err(ChannelError::NotAgent(
                "Only agent sessions can switch channel".to_string(),
            ));
        }

        let current = session_channel(session.channel, Some(session.use_tmux));
        if current == target {
            return Ok(PatchChannelResult {
                ok: true,
                channel: current,
                history_imported: false,
            });
        }

        let from_json = current == Channel::Json;
        let to_json = target == Channel::Json;

        // A supplied `modeId` is only honoured on tty→json — the only
        // direction that needs a mode change. On json→tty it would silently
        // imply a mode change the caller isn't getting, so reject it rather
        // than drop the field (the plan left this "reject is simpler to reason
        // about"; nothing in the UI sends it, but an API caller must not get a
        // `200 ok` for a no-op).
        if from_json && body.mode_id.is_some() {
            return Err(ChannelError::BadRequest(
                "modeId is only accepted when switching to json".to_string(),
            ));
        }

        let modes = load_modes();
        let current_setup = self.resolve_session_setup(&session);
        let requested_setup = match (&body.mode_id, to_json) {
            (Some(req), true) => {
                let setup =
                    resolve_create_setup(&modes, Some(req), None, None).map_err(|e| match e {
                        CreateSetupError::ModeNotFound(id) => {
                            ChannelError::ModeNotFound(mode_not_found_message(&id))
                        }
                        CreateSetupError::CliMismatch { .. }
                        | CreateSetupError::MissingModeOrCli => {
                            ChannelError::ModeNotFound(mode_not_found_message(req))
                        }
                    })?;
                Some(setup)
            }
            _ => None,
        };

        let (
            target_cli,
            target_model,
            target_instructions,
            target_mode_id,
            target_mode_name,
            target_mode_icon,
        ) = if to_json {
            if let Some(ref s) = requested_setup {
                let mode_name = s
                    .mode_id
                    .as_deref()
                    .and_then(|id| modes.iter().find(|m| m.id == id))
                    .map(|m| m.name.clone());
                (
                    s.cli,
                    s.model.clone(),
                    s.instructions.clone(),
                    s.mode_id.clone(),
                    mode_name,
                    s.mode_icon.clone(),
                )
            } else {
                if !current_setup.harness_known {
                    if let Some(mid) = &session.mode_id {
                        return Err(ChannelError::ModeNotFound(mode_not_found_message(mid)));
                    }
                    return Err(ChannelError::NoMode(
                        "Session has no mode or cli; JSON chat requires an agent setup".to_string(),
                    ));
                }
                (
                    current_setup.cli,
                    current_setup.model.clone(),
                    current_setup.instructions.clone(),
                    current_setup.mode.as_ref().map(|m| m.id.clone()),
                    current_setup.mode.as_ref().map(|m| m.name.clone()),
                    current_setup.mode.as_ref().and_then(|m| m.icon.clone()),
                )
            }
        } else {
            (
                current_setup.cli,
                current_setup
                    .harness_known
                    .then_some(current_setup.model.clone())
                    .flatten(),
                current_setup.instructions.clone(),
                current_setup.mode.as_ref().map(|m| m.id.clone()),
                current_setup.mode.as_ref().map(|m| m.name.clone()),
                current_setup.mode.as_ref().and_then(|m| m.icon.clone()),
            )
        };

        let plugin = resolve_plugin(target_cli);

        // A signed-out / pending account must block the tty spawn with its
        // typed 409, not a generic spawn failure (R7, Decision 12).
        if from_json {
            self.check_session_account(target_cli.as_str(), session.account_id.as_deref())
                .map_err(ChannelError::Account)?;
        }

        // A replacement `modeId` for a session whose own mode never resolved
        // (or resolves to a different CLI) means the old CLI is unknown — its
        // `agent_chat_id` / `acp_session_id` are unusable for the new CLI. The
        // first Rich Chat turn would otherwise try to resume a foreign id and
        // fail right after this rescue flow. Clear them and skip the toggle-time
        // refresh/capture so the new CLI mints its own id.
        let replacing_unresolved_mode = body.mode_id.is_some()
            && (!current_setup.harness_known || current_setup.cli != target_cli);

        // Generic capability gate: a CLI whose plugin doesn't `supports_json()`
        // cannot be toggled to Rich Chat (e.g. pi). The check is generic —
        // never branch on the CLI name here.
        if to_json && !plugin.supports_json() {
            return Err(ChannelError::JsonUnsupported(format!(
                "Rich Chat (json) is not supported for CLI '{}'",
                cli_name(target_cli)
            )));
        }

        if self
            .json_registry
            .get(id)
            .is_some_and(|a| a.has_pending_permissions())
        {
            return Err(ChannelError::SessionBusy(
                "Answer or stop the approval first.".to_string(),
            ));
        }

        if !from_json
            && to_json
            && self
                .is_terminal_awaiting_approval(&session, base_id.as_deref())
                .await
        {
            return Err(ChannelError::AwaitingApproval(
                "Waiting for approval in the terminal.".to_string(),
            ));
        }

        crate::permission_routes::validate_relaunch_permissions(
            &self.store,
            id,
            base_id.as_deref(),
            plugin.as_ref(),
            target,
            self.current_ask_support(&session),
        )
        .await
        .map_err(|e| match e {
            crate::permission_routes::PermissionRouteError::AskUnsupported(m) => {
                ChannelError::AskUnsupported(m)
            }
            other => ChannelError::Internal(format!("{other:?}")),
        })?;

        // R1.1 idle gate — only a live JSON session has a turn queue/holds to protect.
        if from_json {
            if let Some(agent) = self.json_registry.get(id) {
                if !agent.is_idle_for_toggle() {
                    return Err(ChannelError::NotIdle);
                }
            }
        }

        let (new_channel, new_use_tmux) = channel_transition(target);
        let json_tmux_name = format!("__direct__-{}", session.id);
        let tty_tmux_name = if new_use_tmux {
            tmux_name_for_session(&session.id)
        } else {
            json_tmux_name.clone()
        };

        let switch_result: Result<(), String> = async {
            if from_json {
                // json → tty: detach the in-memory JSON session, then spawn TTY resuming agentChatId.
                let mut json_agent_to_close = self.json_registry.get(id);
                if json_agent_to_close.is_none() {
                    // The registry is lazy: after a daemon restart nothing is live
                    // until the chat is opened. Materialise the agent (spawns
                    // nothing) so the watermark can still be sealed below.
                    if let Ok(resolved) = resolve_json_agent(
                        id,
                        self.daemon_port,
                        &self.store,
                        &self.json_registry,
                        self.broadcaster.clone(),
                    )
                    .await
                    {
                        json_agent_to_close = Some(std::sync::Arc::new(resolved.agent));
                    }
                }
                self.json_registry.remove(id);
                if let Some(agent) = json_agent_to_close {
                    // Seal BEFORE release() — release() latches the store, so any
                    // persist after it is a no-op. No-op for plugins without a
                    // `current_cursor()` (Decision 9).
                    agent.seal_native_watermark().await;
                    // Queued review turns put their comments back (`channel_changed`).
                    agent
                        .release_with(vst_types::review::RestoreReason::ChannelChanged)
                        .await;
                }
                session.tmux_name = tty_tmux_name.clone();
                session.channel = Some(new_channel);
                session.use_tmux = new_use_tmux;
                // The Rich Chat model switch carries over to the terminal.
                let tty_model = target_model.clone();
                let spawned = self
                    .spawn_tty_for_agent(
                        &home,
                        worktree.as_ref(),
                        &mut session,
                        &*plugin,
                        tty_model.as_deref(),
                        target_instructions.as_deref(),
                    )
                    .await;
                // A delete or Done that raced the spawn wins; the row write
                // below then reports a deleted session.
                self.reap_if_retired(&session).await;
                spawned?;
            } else {
                // tty → json: tear the TTY down.
                if session.use_tmux {
                    if self.tmux.has_session(&session.tmux_name) {
                        self.tmux.kill_session(&session.tmux_name);
                    }
                } else if let Some(handle) = self.live.remove_direct_pty(id) {
                    handle.kill();
                }
                let _ = self.store.clear_launched_permission_level(id).await;

                // Self-heal agentChatId against CLI's own live state. Overwrites even an already-set id.
                // Skipped when a replacement `modeId` made the old CLI unknown —
                // the refresh/capture would run the NEW plugin against a TTY that
                // ran the OLD CLI, minting a bogus id (review #2).
                if !replacing_unresolved_mode {
                    let ctx_resolved =
                        resolved_context_of_home(home.clone(), worktree.clone(), &session.dir);
                    let scope_root = ctx_resolved.scope_root;
                    let cwd = ctx_resolved.cwd;
                    // The session's own account store, not the daemon-env one.
                    let account_dir = self
                        .accounts
                        .as_ref()
                        .and_then(|a| a.locate(target_cli.as_str(), session.account_id.as_deref()))
                        .and_then(|r| r.dir);
                    if let Some(refreshed_id) = plugin
                        .refresh_chat_id_on_toggle(CaptureArgs {
                            session: &session,
                            home: &home,
                            scope_root: &scope_root,
                            cwd: &cwd,
                            worktree: worktree.as_ref(),
                            account_dir: account_dir.clone(),
                        })
                        .await
                    {
                        session.agent_chat_id = Some(refreshed_id);
                    }

                    // `refresh_chat_id_on_toggle` is `agy`'s mechanism (tails a
                    // per-session log file); plugins that don't implement it
                    // (default `None`) still need a chance to self-heal a
                    // never-captured id here — e.g. opencode, whose chat id is
                    // normally captured post-spawn/post-toggle via a workspace
                    // hook writing a token file (`capture_chat_id`). Without
                    // this, a session that never had `agent_chat_id` set during
                    // its whole tty phase stays `None` right up to the
                    // `import_native_history` call below, which then silently
                    // no-ops and the subsequent Rich Chat turn mints a brand-new
                    // native session instead of continuing this one. Self-heal
                    // only — never overwrite an already-known id.
                    // See .vibekit/reports/2026-09-22-opencode-toggle-empty-then-syncs.md (B7).
                    if session.agent_chat_id.is_none() {
                        if let Some(captured_id) = plugin
                            .capture_chat_id(CaptureArgs {
                                session: &session,
                                home: &home,
                                scope_root: &scope_root,
                                cwd: &cwd,
                                worktree: worktree.as_ref(),
                                account_dir: account_dir.clone(),
                            })
                            .await
                        {
                            session.agent_chat_id = Some(captured_id);
                        }
                    }
                }

                // Decision 5: for an `identical`-strategy plugin (omp) the
                // refreshed `agent_chat_id` IS its ACP id, so a stale
                // `acp_session_id` (from before the terminal moved to a new id)
                // must not win on reconnect — reconnect prefers `acp_session_id`
                // (json_agent_session/connection.rs). Drop it so the settled id
                // is authoritative.
                if reset_stale_acp_session_id(plugin.acp_session_id_is_native(), &session) {
                    session.acp_session_id = None;
                }

                session.tmux_name = json_tmux_name.clone();
                session.channel = Some(new_channel);
                session.use_tmux = new_use_tmux;
            }
            Ok(())
        }
        .await;

        if let Err(err) = switch_result {
            return Err(ChannelError::Internal(format!(
                "Failed to switch channel: {err}"
            )));
        }

        // Persist the flipped channel + useTmux + tmuxName, and reset lifecycle to Working if from_json.
        let mut patched_session = session.clone();
        patched_session.channel = Some(new_channel);
        patched_session.use_tmux = new_use_tmux;
        patched_session.tmux_name = session.tmux_name.clone();
        if from_json {
            patched_session.lifecycle = SessionLifecycle {
                state: LifecycleState::Working,
                reason: None,
                last_transition_at: now_iso(),
            };
        }

        // A replacement `modeId` for a session whose old mode never resolved (or
        // was a different CLI) makes the persisted chat id a foreign one — the new
        // CLI cannot resume it. Drop both ids so the first Rich Chat turn mints a
        // fresh native id (and model) instead of failing (review #2).
        if replacing_unresolved_mode {
            patched_session.agent_chat_id = None;
            patched_session.acp_session_id = None;
            // A per-session model override belongs to the old CLI too.
            patched_session.model_override = None;
        }

        let (broadcast_mode_id, broadcast_mode_icon) = if let Some(s) = &requested_setup {
            patched_session.mode_id = s.mode_id.clone();
            patched_session.mode_icon.clone_from(&target_mode_icon);
            patched_session.cli = Some(s.cli);
            (Some(s.mode_id.clone()), Some(target_mode_icon))
        } else {
            (None, None)
        };

        // Vibe chats record where their Rich Chat transcript lives.
        if let (SessionHome::Vibe(vibe), true) = (&home, to_json) {
            patched_session.transcript_ref = transcript_ref_for_vibe(&vibe.id, id, true);
        }
        // Only the fields the switch owns: it awaits a teardown or a spawn, and
        // the row may have changed under our snapshot.
        let patched = patched_session.clone();
        let new_mode = requested_setup.is_some();
        let new_transcript = matches!(home, SessionHome::Vibe(_)) && to_json;
        // The poller sees the tmux session we killed while the row still says
        // tmux, and writes `Exited` for it: undo that, and only that.
        let was = before.lifecycle.clone();
        let undo_exit = !from_json && was.state != LifecycleState::Exited;
        // Whether this switch wrote the lifecycle, so only then is it announced.
        let wrote = Arc::new(AtomicBool::new(false));
        let wrote_in = wrote.clone();
        let switched_at = now_iso();
        let from = was.clone();
        let restore = SessionLifecycle {
            last_transition_at: switched_at.clone(),
            ..was.clone()
        };
        self.apply_session_mutation(
            &ctx,
            id,
            Arc::new(move |s| {
                s.channel = patched.channel;
                s.use_tmux = patched.use_tmux;
                s.tmux_name.clone_from(&patched.tmux_name);
                if from_json {
                    // A Done that landed during the spawn stays Done.
                    if !retired_by_row(s, &from) {
                        s.lifecycle = patched.lifecycle.clone();
                        wrote_in.store(true, AtomicOrdering::SeqCst);
                    }
                } else if undo_exit && s.lifecycle.state == LifecycleState::Exited {
                    s.lifecycle = restore.clone();
                    wrote_in.store(true, AtomicOrdering::SeqCst);
                } else if s.lifecycle.state != LifecycleState::Done {
                    // Refreshed so a poller tick that still holds the Terminal
                    // row loses its conditional write. A Done row keeps its
                    // time: a newer one means "retired" to a waiting resume.
                    s.lifecycle.last_transition_at.clone_from(&switched_at);
                }
                if replacing_unresolved_mode || patched.agent_chat_id != before.agent_chat_id {
                    s.agent_chat_id.clone_from(&patched.agent_chat_id);
                }
                if replacing_unresolved_mode || patched.acp_session_id != before.acp_session_id {
                    s.acp_session_id.clone_from(&patched.acp_session_id);
                }
                if replacing_unresolved_mode {
                    s.model_override = None;
                }
                if new_mode {
                    s.mode_id.clone_from(&patched.mode_id);
                    s.mode_icon.clone_from(&patched.mode_icon);
                    s.cli = patched.cli;
                }
                if new_transcript {
                    s.transcript_ref.clone_from(&patched.transcript_ref);
                }
            }),
        )
        .await
        .map_err(|e| match e {
            MutateError::NotFound(m) => {
                // Deleted since the spawn: the delete saw the old channel.
                self.live.stop_processes(&session, &self.tmux);
                ChannelError::NotFound(m)
            }
            other => ChannelError::Internal(mutate_err_str(other)),
        })?;
        let wrote = wrote.load(AtomicOrdering::SeqCst);
        if from_json && !wrote {
            // Done landed after the spawn was checked.
            self.live.stop_processes(&session, &self.tmux);
        }
        if !from_json && wrote {
            self.broadcaster.send(ServerEvent::SessionState {
                session_id: id.to_string(),
                state: was.state,
                reason: was.reason,
            });
        }

        // Compute fresh meta and handle history backfill.
        let mut history_imported = false;
        let _meta: vst_types::SessionMeta = if to_json {
            let resolved = resolve_json_agent(
                id,
                self.daemon_port,
                &self.store,
                &self.json_registry,
                self.broadcaster.clone(),
            )
            .await;
            match resolved {
                Ok(res) => {
                    // Reflect the actual outcome, not just "this CLI has an
                    // importer" — `import_native_history()` itself returns
                    // `None` (no import even attempted, e.g. no `agent_chat_id`
                    // yet, or no `native_history_importer()`) whenever the
                    // importer never runs, which previously still reported
                    // `history_imported: true` to the caller even though zero
                    // events were imported. See
                    // .vibekit/reports/2026-09-22-opencode-toggle-empty-then-syncs.md (B2/A4).
                    res.agent.settle_stale_working().await;
                    res.agent.clear_plan();
                    history_imported = res.agent.import_native_history().await.is_some();
                    res.agent.get_meta()
                }
                Err(_) => {
                    let cli_str = cli_name(target_cli);
                    vst_types::SessionMeta {
                        plan: None,
                        session_id: id.to_string(),
                        channel: new_channel,
                        cli: cli_str.to_string(),
                        mode_id: target_mode_id.clone(),
                        mode_name: target_mode_name.clone(),
                        model: target_model.clone(),
                        turn_state: vst_types::TurnState::Idle,
                        queue_depth: 0,
                        queued_turn_ids: vec![],
                        editing_turn_ids: vec![],
                        queued_turns: vec![],
                        usage: None,
                        cwd: None,
                        can_steer: None,
                        commands: None,
                        notice_slot: None,
                        active_turn_id: None,
                        model_overridden: if session.model_override.is_some() {
                            Some(true)
                        } else {
                            None
                        },
                        scheduled_sends: None,
                        scheduled_turn_ids: None,
                        scheduled_failed: None,
                    }
                }
            }
        } else {
            let cli_str = cli_name(target_cli);
            vst_types::SessionMeta {
                plan: None,
                session_id: id.to_string(),
                channel: new_channel,
                cli: cli_str.to_string(),
                mode_id: target_mode_id,
                mode_name: target_mode_name,
                model: target_model,
                turn_state: vst_types::TurnState::Idle,
                queue_depth: 0,
                queued_turn_ids: vec![],
                editing_turn_ids: vec![],
                queued_turns: vec![],
                usage: None,
                cwd: None,
                can_steer: None,
                commands: None,
                notice_slot: None,
                active_turn_id: None,
                model_overridden: if session.model_override.is_some() {
                    Some(true)
                } else {
                    None
                },
                scheduled_sends: None,
                scheduled_turn_ids: None,
                scheduled_failed: None,
            }
        };

        // Mirror switch to other tabs (R1.7).
        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: id.to_string(),
            pinned_at: None,
            channel: Some(new_channel),
            name: None,
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: None,
            parent_session_id: None,
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
            mode_id: broadcast_mode_id,
            mode_icon: broadcast_mode_icon,
        });
        // Note: ServerEvent does not have a SessionMeta variant in vst-types::events (cross-part gap).
        if from_json && wrote {
            self.broadcaster.send(ServerEvent::SessionState {
                session_id: id.to_string(),
                state: LifecycleState::Working,
                reason: None,
            });
        }

        Ok(PatchChannelResult {
            ok: true,
            channel: new_channel,
            history_imported,
        })
    }

    /// `GET /sessions/:id/transcript` — bounded normalized history (R2.1–R2.3).
    ///   ?beforeSeq=<n>&limit=<n> → keyset "load earlier" page { events, oldestSeq, hasMore }
    ///   ?since=<logSeq>          → reconnect delta { events, nextSeq, hasMore }
    ///   ?all=1                   → whole transcript { events }
    ///   (no query / limit only)  → tail-N turns within the byte budget { events, oldestSeq, hasMore }
    pub async fn get_session_transcript(
        &self,
        id: &str,
        query: TranscriptQuery,
    ) -> Result<TranscriptResponse, TranscriptError> {
        let ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| TranscriptError::NotFound(format!("Session '{id}' not found")))?;

        if session_channel(ctx.session.channel, Some(ctx.session.use_tmux)) != Channel::Json {
            return Err(TranscriptError::NotJson(format!(
                "Session '{id}' has no event log (not a Rich Chat session)"
            )));
        }

        if query.all.as_deref() == Some("1") || query.all.as_deref() == Some("true") {
            let events = read_session_transcript(&ctx, &self.json_registry);
            return Ok(TranscriptResponse::All(AllEvents { events }));
        }

        if let Some(since_str) = &query.since {
            let since_seq = since_str
                .parse::<i64>()
                .map_err(|_| TranscriptError::InvalidQuery("invalid since".to_string()))?;
            let page = read_session_since(&ctx, &self.json_registry, since_seq);
            return Ok(TranscriptResponse::Since(SincePage {
                events: page.events,
                next_seq: page.next_seq,
                has_more: page.has_more,
            }));
        }

        if let Some(before_str) = &query.before_seq {
            let before_seq = before_str.parse::<i64>().map_err(|_| {
                TranscriptError::InvalidQuery("invalid beforeSeq/limit".to_string())
            })?;
            let limit = match &query.limit {
                Some(l) => l.parse::<i64>().map_err(|_| {
                    TranscriptError::InvalidQuery("invalid beforeSeq/limit".to_string())
                })?,
                None => 20,
            };
            if limit <= 0 {
                return Err(TranscriptError::InvalidQuery(
                    "invalid beforeSeq/limit".to_string(),
                ));
            }
            let page = read_session_page_before(&ctx, &self.json_registry, before_seq, limit);
            return Ok(TranscriptResponse::Page(TranscriptPage {
                events: page.events,
                oldest_seq: page.oldest_seq,
                has_more: page.has_more,
                turns_before: Some(page.turns_before),
            }));
        }

        let limit = match &query.limit {
            Some(l) => l
                .parse::<i64>()
                .map_err(|_| TranscriptError::InvalidQuery("invalid limit".to_string()))?,
            None => 20,
        };
        if limit <= 0 {
            return Err(TranscriptError::InvalidQuery("invalid limit".to_string()));
        }
        let page = read_session_tail(
            &ctx,
            &self.json_registry,
            limit,
            vst_store::transcript::WINDOW_BYTE_BUDGET,
        );
        Ok(TranscriptResponse::Page(TranscriptPage {
            events: page.events,
            oldest_seq: page.oldest_seq,
            has_more: page.has_more,
            turns_before: Some(page.turns_before),
        }))
    }

    /// Helper for reading transcript tail directly.
    pub async fn get_session_transcript_tail(
        &self,
        id: &str,
        limit: i64,
    ) -> Result<TranscriptPage, TranscriptError> {
        let resp = self
            .get_session_transcript(
                id,
                TranscriptQuery {
                    limit: Some(limit.to_string()),
                    ..Default::default()
                },
            )
            .await?;
        match resp {
            TranscriptResponse::Page(p) => Ok(p),
            _ => unreachable!(),
        }
    }

    /// Helper for reading full transcript directly.
    pub async fn get_session_transcript_all(&self, id: &str) -> Result<AllEvents, TranscriptError> {
        let resp = self
            .get_session_transcript(
                id,
                TranscriptQuery {
                    all: Some("1".to_string()),
                    ..Default::default()
                },
            )
            .await?;
        match resp {
            TranscriptResponse::All(a) => Ok(a),
            _ => unreachable!(),
        }
    }

    /// `GET /sessions/:id/meta` — latest cross-harness meta (rebuilt from
    /// transcript tail when no live session is registered, Decision 8).
    pub async fn get_session_meta(
        &self,
        id: &str,
    ) -> Result<vst_types::SessionMeta, TranscriptError> {
        let ctx = find_json_session_context(&self.store, id)
            .await
            .ok_or_else(|| TranscriptError::NotFound(format!("Session '{id}' not found")))?;
        let meta = vst_agents::json_agent_chat::read_session_meta_with_schedule(
            &self.store,
            &ctx,
            &self.json_registry,
        )
        .await;
        Ok(meta)
    }

    // ── Scheduled messages ────────────────────────────────────────────────────

    /// Broadcast the session's meta (with fresh scheduled-send state) to all clients.
    async fn broadcast_scheduled_meta(&self, session_id: &str) {
        vst_agents::json_agent_chat::broadcast_scheduled_meta(
            &self.store,
            &self.broadcaster,
            session_id,
        )
        .await;
    }

    /// `POST /sessions/:id/schedule` — create a wall-clock deferred message.
    /// Returns `202 { id, fireAt }`.
    pub async fn schedule_create(
        &self,
        id: &str,
        body: CreateScheduledMessageBody,
    ) -> Result<CreateScheduledMessageResponse, ChatRouteError> {
        let pre_ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| ChatRouteError::NotFound(format!("Session '{id}' not found")))?;
        let pre_session = match &pre_ctx {
            SessionContext::Worktree { session, .. }
            | SessionContext::Direct { session, .. }
            | SessionContext::Vibe { session, .. } => session,
            SessionContext::Global { .. } => {
                return Err(ChatRouteError::NotFound(format!(
                    "Session '{id}' not found"
                )));
            }
        };
        if pre_session.archived_at.is_some() {
            return Err(ChatRouteError::Archived(
                "Session is archived — cannot schedule a message".to_string(),
            ));
        }

        // What kind of target is this? Rich Chat (json) and Terminal (tmux agent)
        // sessions can be scheduled; plain shells and pty sessions cannot.
        if pre_session.r#type != SessionType::Agent {
            return Err(ChatRouteError::NotSchedulable(
                "Scheduling isn't available for plain terminal sessions".to_string(),
            ));
        }
        let with_review = !body.review_comment_ids.is_empty();
        let (channel_col, message) =
            match session_channel(pre_session.channel, Some(pre_session.use_tmux)) {
                Channel::Json => {
                    if body.message.len() > MAX_SCHEDULED_MESSAGE_BYTES {
                        return Err(ChatRouteError::BadRequest(format!(
                            "A scheduled message can be at most {} KB",
                            MAX_SCHEDULED_MESSAGE_BYTES / 1024
                        )));
                    }
                    if body.message.trim().is_empty()
                        && body.attachment_ids.is_empty()
                        && !with_review
                    {
                        return Err(ChatRouteError::BadRequest(
                            "A scheduled message needs text or an attachment".to_string(),
                        ));
                    }
                    ("json", body.message.clone())
                }
                Channel::Tmux => (
                    "tmux",
                    terminal_schedule_message(
                        pre_session,
                        &body.message,
                        !body.attachment_ids.is_empty(),
                        with_review,
                    )?,
                ),
                Channel::Pty => {
                    return Err(ChatRouteError::NotSchedulable(
                        "Scheduling isn't available for this session's channel".to_string(),
                    ));
                }
            };
        let now_str = vst_lifecycle::util::now_iso();
        let fire_at = normalize_future_fire_at(&body.fire_at, &now_str)?;
        let pending = self
            .store
            .count_pending_schedule_rows(id)
            .await
            .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?;
        if pending >= vst_store::MAX_PENDING_SCHEDULED {
            return Err(ChatRouteError::BadRequest(format!(
                "Too many scheduled messages for this session (max {})",
                vst_store::MAX_PENDING_SCHEDULED
            )));
        }

        // Resolve attachments (stored as JSON blob).
        let attachments_vec = self
            .resolve_attachments(
                id,
                if body.attachment_ids.is_empty() {
                    None
                } else {
                    Some(&body.attachment_ids)
                },
            )
            .await?;
        let attachments_json: Option<String> = if attachments_vec.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&attachments_vec)
                    .map_err(|e| ChatRouteError::Internal(format!("serialize attachments: {e}")))?,
            )
        };

        let msg_id = uuid::Uuid::new_v4().to_string();
        if with_review {
            // The comments leave the panel in the same transaction that inserts
            // the row (nothing moves when the limit refuses).
            let scope = match &pre_ctx {
                SessionContext::Worktree { worktree, .. } => {
                    vst_types::artifacts::ScopeKey::worktree(worktree.id.clone())
                }
                SessionContext::Direct { project, .. } => {
                    vst_types::artifacts::ScopeKey::project(project.id.clone())
                }
                SessionContext::Vibe { .. } => {
                    return Err(ChatRouteError::BadRequest(
                        "comments_unsupported_for_vibe".to_string(),
                    ));
                }
                SessionContext::Global { .. } => {
                    return Err(ChatRouteError::NotFound(format!(
                        "Session '{id}' not found"
                    )));
                }
            };
            let port = self.json_registry.review_port().ok_or_else(|| {
                ChatRouteError::Internal("Review comments are unavailable".to_string())
            })?;
            port.take_for_schedule(vst_types::review::ScheduleTake {
                scope,
                comment_ids: body.review_comment_ids.clone(),
                composer_key: Some(format!("session:{id}")),
                row_id: msg_id.clone(),
                session_id: id.to_string(),
                message: message.clone(),
                fire_at: fire_at.clone(),
                now: now_str.clone(),
                channel: channel_col.to_string(),
                attachments: attachments_json.clone(),
            })
            .await
            .map_err(ChatRouteError::Review)?;
        } else {
            self.store
                .insert_scheduled_message(
                    &msg_id,
                    id,
                    &message,
                    attachments_json.as_deref(),
                    &fire_at,
                    &now_str,
                    Some(channel_col),
                    None,
                    Some("schedule"),
                )
                .await
                .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?;
        }

        self.broadcast_scheduled_meta(id).await;

        Ok(CreateScheduledMessageResponse {
            id: msg_id,
            fire_at,
        })
    }

    /// `DELETE /sessions/:id/schedule/:msgId` — cancel a pending scheduled
    /// message. Returns `200 { ok: true }` or `404`.
    pub async fn schedule_cancel(
        &self,
        session_id: &str,
        msg_id: &str,
    ) -> Result<(), ChatRouteError> {
        let internal = |e: StoreError| ChatRouteError::Internal(format!("store error: {e}"));
        // A tmux row's cancel goes through the delivery owner: it also stops the
        // job and tells the outcome observer. Everything else is a store delete.
        let row = self
            .store
            .get_scheduled_message(msg_id)
            .await
            .map_err(internal)?
            .filter(|r| r.session_id == session_id);
        // The delivery owner's own definition (channel OR delivery phase): a row
        // made under Rich Chat can be waiting under a Terminal job.
        let is_tmux_row = row.as_ref().is_some_and(vst_review::is_delivery_row);
        // A Rich Chat row's comment snapshot goes back to the panel once the
        // cancel actually deleted it (tmux rows: the delivery observer restores).
        let held = row
            .as_ref()
            .filter(|_| !is_tmux_row)
            .and_then(vst_review::held_snapshot);
        let outcome = if is_tmux_row {
            self.terminal_delivery
                .cancel_row(session_id, msg_id)
                .await
                .map_err(internal)?
        } else {
            self.store
                .cancel_scheduled_message(msg_id, session_id)
                .await
                .map_err(internal)?
        };
        match outcome {
            vst_store::CancelOutcome::Deleted => {}
            vst_store::CancelOutcome::InFlight => {
                return Err(ChatRouteError::AlreadyDelivering(format!(
                    "Scheduled message '{msg_id}' is already being delivered"
                )));
            }
            vst_store::CancelOutcome::NotFound => {
                return Err(ChatRouteError::TurnNotFound(format!(
                    "Scheduled message '{msg_id}' not found or not pending"
                )));
            }
        }
        if let Some((record, scope)) = held {
            self.restore_schedule_snapshot(
                record,
                scope,
                vst_types::review::RestoreReason::ScheduleCancelled,
            )
            .await;
        }
        // The delivery owner already announced a tmux row's removal.
        if !is_tmux_row {
            self.broadcast_scheduled_meta(session_id).await;
        }
        Ok(())
    }

    /// Before a session's scheduled rows are purged: the Rich Chat rows that still
    /// hold comments put them back (`session_removed`). Terminal rows are restored
    /// by the delivery observer (`Gone`).
    ///
    /// `false` when a snapshot could not be restored: the caller keeps the rows
    /// (the boot sweep restores them once the store answers again).
    async fn restore_review_snapshots(&self, session_id: &str) -> bool {
        match self.json_registry.review_port() {
            Some(port) => port.restore_for_session(session_id).await,
            None => true,
        }
    }

    /// Put a scheduled row's snapshot back in the panel (the row is already gone).
    async fn restore_schedule_snapshot(
        &self,
        record: vst_types::review::ReviewRecord,
        scope: vst_types::artifacts::ScopeKey,
        reason: vst_types::review::RestoreReason,
    ) {
        if let Some(port) = self.json_registry.review_port() {
            port.restore_snapshot(None, record, scope, reason).await;
        }
    }

    /// `GET /sessions/:id/schedule` — the session's whole scheduled-send state
    /// (the same lists `session:scheduled` carries), for a client that has no
    /// chat subscription (a Terminal pane) or just (re)connected.
    pub async fn schedule_list(
        &self,
        id: &str,
    ) -> Result<vst_types::rest::sessions::ScheduleSnapshotDto, ChatRouteError> {
        match find_session_context(&self.store, id).await {
            Some(SessionContext::Worktree { .. }) | Some(SessionContext::Direct { .. }) => {}
            _ => {
                return Err(ChatRouteError::NotFound(format!(
                    "Session '{id}' not found"
                )))
            }
        }
        let st = vst_agents::json_agent_chat::read_schedule_state(&self.store, id).await;
        Ok(vst_types::rest::sessions::ScheduleSnapshotDto {
            scheduled_sends: st.sends,
            scheduled_failed: st.failed,
            scheduled_sent: st.sent,
        })
    }

    /// `POST /sessions/:id/schedule/:msgId/edit` — reschedule a pending
    /// scheduled message (only the fire time is editable). Returns
    /// `200 { ok: true }` or `404`.
    pub async fn schedule_edit(
        &self,
        session_id: &str,
        msg_id: &str,
        body: EditScheduledMessageBody,
    ) -> Result<(), ChatRouteError> {
        let now_str = vst_lifecycle::util::now_iso();
        let fire_at = normalize_future_fire_at(&body.fire_at, &now_str)?;
        let updated = self
            .store
            .reschedule_scheduled_message(msg_id, session_id, &fire_at, &now_str)
            .await
            .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?;
        if !updated {
            return Err(ChatRouteError::TurnNotFound(format!(
                "Scheduled message '{msg_id}' not found or not pending"
            )));
        }
        self.broadcast_scheduled_meta(session_id).await;
        Ok(())
    }

    /// `POST /sessions/:id/schedule/:msgId/send-now` — deliver a pending
    /// scheduled message immediately, bypassing the wall-clock delay. The claim
    /// also sets the row's `fireAt` to now ("due now"; a restart re-arm then
    /// fires it immediately). Behaves
    /// exactly like the user pressing Send on freshly typed text (steer a
    /// running turn when possible, otherwise queue).
    pub async fn schedule_send_now(
        &self,
        session_id: &str,
        msg_id: &str,
    ) -> Result<(), ChatRouteError> {
        // Atomic claim: the poller can't deliver the same row concurrently.
        let row = self
            .store
            .claim_scheduled_message(msg_id, session_id, &vst_lifecycle::util::now_iso())
            .await
            .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?
            .ok_or_else(|| {
                ChatRouteError::TurnNotFound(format!(
                    "Scheduled message '{msg_id}' not found or not pending"
                ))
            })?;

        // A Terminal session: the delivery owner takes over (it still waits for
        // the agent to be ready; "now" never interrupts a busy agent). It writes
        // and announces every outcome itself.
        if vst_lifecycle::schedule_poller::is_terminal_session(&self.store, session_id).await {
            self.terminal_delivery.fire(row).await;
            return Ok(());
        }

        // Same bound as the poller: a stuck agent must not hold the claim forever
        // (the row would then be neither pending nor failed until the next boot).
        let outcome = match tokio::time::timeout(
            std::time::Duration::from_secs(vst_lifecycle::schedule_poller::DELIVERY_TIMEOUT_SECS),
            vst_agents::json_agent_chat::deliver_scheduled_message(
                &row,
                self.daemon_port,
                &self.store,
                &self.broadcaster,
                &self.json_registry,
            ),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => Err(vst_lifecycle::schedule_poller::delivery_timeout_reason()),
        };
        let now_str = vst_lifecycle::util::now_iso();
        let result = match outcome {
            Ok(r) => {
                let _ = self
                    .store
                    .mark_scheduled_message_sent(msg_id, &r.turn_id, &now_str)
                    .await;
                Ok(())
            }
            Err(reason) => {
                // Keep the message (as failed → Retry / Dismiss) rather than losing it.
                let _ = self
                    .store
                    .mark_scheduled_message_failed(msg_id, &reason, None, &now_str)
                    .await;
                Err(ChatRouteError::BadRequest(reason))
            }
        };
        self.broadcast_scheduled_meta(session_id).await;
        result
    }

    /// `POST /sessions/:id/schedule/:msgId/retry` — re-queue a failed
    /// scheduled message to fire immediately (the poller picks it up next tick).
    pub async fn schedule_retry(
        &self,
        session_id: &str,
        msg_id: &str,
    ) -> Result<(), ChatRouteError> {
        // A failed row whose comments went back to the panel re-holds the ones
        // still there (Retry never sends comments the user has since changed).
        let row = self
            .store
            .get_scheduled_message(msg_id)
            .await
            .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?
            .filter(|r| r.session_id == session_id && r.status == "failed");
        let restored_payload = row
            .as_ref()
            .and_then(|r| {
                vst_types::review::ScheduledReviewPayload::parse(r.comments_snapshot.as_deref()?)
            })
            .filter(|p| p.state == vst_types::review::PayloadState::Restored);
        let mut reheld = 0;
        if restored_payload.is_some() {
            if let Some(port) = self.json_registry.review_port() {
                reheld = port
                    .rehold_schedule(msg_id)
                    .await
                    .map_err(ChatRouteError::Review)?;
            }
        }
        let retried = self
            .store
            .retry_failed_scheduled_message(msg_id, session_id, &vst_lifecycle::util::now_iso())
            .await
            .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?;
        if !retried {
            if let (true, Some(p)) = (reheld > 0, restored_payload) {
                // Lost a race with a dismissal: the comments go back to the panel.
                self.restore_schedule_snapshot(
                    vst_types::review::ReviewRecord {
                        name: p.name.clone(),
                        comments: p.comments.clone(),
                    },
                    vst_types::artifacts::ScopeKey {
                        scope_kind: p.scope_kind,
                        scope_id: p.scope_id.clone(),
                    },
                    vst_types::review::RestoreReason::ScheduleCancelled,
                )
                .await;
            }
            return Err(ChatRouteError::TurnNotFound(format!(
                "Scheduled message '{msg_id}' not found or not failed"
            )));
        }
        self.broadcast_scheduled_meta(session_id).await;
        Ok(())
    }

    /// `POST /sessions/:id/schedule/:msgId/dismiss` — delete a failed
    /// scheduled message.
    pub async fn schedule_dismiss(
        &self,
        session_id: &str,
        msg_id: &str,
    ) -> Result<(), ChatRouteError> {
        let held = self
            .store
            .get_scheduled_message(msg_id)
            .await
            .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?
            .filter(|r| r.session_id == session_id && !vst_review::is_delivery_row(r))
            .as_ref()
            .and_then(vst_review::held_snapshot);
        let dismissed = self
            .store
            .dismiss_failed_scheduled_message(msg_id, session_id)
            .await
            .map_err(|e| ChatRouteError::Internal(format!("store error: {e}")))?;
        if !dismissed {
            return Err(ChatRouteError::TurnNotFound(format!(
                "Scheduled message '{msg_id}' not found or not failed"
            )));
        }
        if let Some((record, scope)) = held {
            self.restore_schedule_snapshot(
                record,
                scope,
                vst_types::review::RestoreReason::ScheduleCancelled,
            )
            .await;
        }
        self.broadcast_scheduled_meta(session_id).await;
        Ok(())
    }

    /// Resolve `attachmentIds` → `Attachment` records. Shared by `/send`,
    /// `/chat`, and `/resubmit` (edited). Returns 400 on any missing id.
    async fn resolve_attachments(
        &self,
        session_id: &str,
        attachment_ids: Option<&[String]>,
    ) -> Result<Vec<vst_types::domain::Attachment>, ChatRouteError> {
        let mut attachments = vec![];
        for upload_id in attachment_ids.unwrap_or_default() {
            let Some(value) = self
                .attachment_registry
                .get_attachment(session_id, upload_id)
            else {
                return Err(ChatRouteError::AttachmentNotFound(format!(
                    "Attachment '{upload_id}' not found"
                )));
            };
            let att =
                serde_json::from_value::<vst_types::domain::Attachment>(value).map_err(|e| {
                    ChatRouteError::Internal(format!("Invalid attachment '{upload_id}': {e}"))
                })?;
            attachments.push(att);
        }
        Ok(attachments)
    }

    /// Mark a JSON session `working` for a human-originated turn, through the
    /// session's single lifecycle writer (skipped if the turn already ended).
    async fn persist_working(&self, session_id: &str) {
        if let Some(agent) = self.json_registry.get(session_id) {
            agent.write_working_for_human_turn().await;
        }
    }

    /// Apply `f` to a session's live row, inside the store's locked mutation.
    /// `NotFound` when the row is gone.
    pub(crate) async fn apply_session_mutation(
        &self,
        ctx: &SessionContext,
        id: &str,
        f: Arc<dyn Fn(&mut SessionRecord) + Send + Sync>,
    ) -> Result<(), MutateError> {
        fn apply<'a>(
            rows: impl Iterator<Item = &'a mut SessionRecord>,
            sid: &str,
            f: &dyn Fn(&mut SessionRecord),
        ) -> Result<(), StoreError> {
            let mut found = false;
            for s in rows.filter(|s| s.id == sid) {
                f(s);
                found = true;
            }
            found
                .then_some(())
                .ok_or_else(|| StoreError::NotFound(sid.to_string()))
        }
        let sid = id.to_string();
        let result = match ctx {
            SessionContext::Worktree {
                project, worktree, ..
            } => {
                let wt_id = worktree.id.clone();
                self.store
                    .mutate_project(&project.id, move |p| {
                        let rows = p
                            .worktrees
                            .iter_mut()
                            .filter(|w| w.id == wt_id)
                            .flat_map(|w| w.sessions.iter_mut());
                        apply(rows, &sid, &*f)?;
                        Ok(p.clone())
                    })
                    .await
                    .map(|_| ())
            }
            SessionContext::Direct { project, .. } => self
                .store
                .mutate_project(&project.id, move |p| {
                    apply(p.direct_sessions.iter_mut(), &sid, &*f)?;
                    Ok(p.clone())
                })
                .await
                .map(|_| ()),
            SessionContext::Vibe { vibe, .. } => self
                .store
                .mutate_vibe(&vibe.id, move |v| {
                    apply(v.chats.iter_mut(), &sid, &*f)?;
                    Ok(v.clone())
                })
                .await
                .map(|_| ()),
            SessionContext::Global { .. } => Ok(()),
        };
        result.map_err(|e| match e {
            StoreError::NotFound(_) => MutateError::NotFound(format!("Session '{id}' not found")),
            other => MutateError::Internal(other.to_string()),
        })
    }

    /// Release a session's live runtime resources (JSON agent, tmux/direct
    /// pty, idle-hash entry).
    ///
    /// `pub(crate)` because `account_sessions::halt_sessions_for_account` (a
    /// sibling module) is the sign-out path's only effect.
    pub(crate) async fn release_session_runtime(
        &self,
        session: &SessionRecord,
        clear_attachments: bool,
    ) {
        release_runtime(
            session,
            clear_attachments,
            &self.json_registry,
            &self.live.direct_ptys,
            &self.tmux,
        )
        .await;
    }

    async fn teardown_deleted_session(&self, session: &SessionRecord) {
        teardown_session(
            session,
            &self.json_registry,
            &self.live,
            &self.tmux,
            Some(&self.terminal_delivery),
        )
        .await;
    }

    pub(crate) fn prune_notice_and_forget(&self, id: &str, parent_session_id: Option<&str>) {
        self.live
            .prune_notice_and_forget(&self.json_registry, id, parent_session_id);
    }
}

/// Options for the channel-aware spawn entry point.
#[derive(Clone)]
pub struct SpawnChannelOpts {
    pub project: ProjectRecord,
    pub worktree: Option<WorktreeRecord>,
    pub session: SessionRecord,
    pub prompt: Option<String>,
    pub daemon_port: u16,
    pub skip_auto_turn: bool,
    pub launch_kind: vst_agents::permissions::LaunchKind,
}

/// Options for the low-level `spawn_session` orchestration.
pub struct SpawnSessionOpts<'a> {
    pub project: &'a ProjectRecord,
    pub worktree: Option<&'a WorktreeRecord>,
    pub session: &'a SessionRecord,
    pub plugin: &'a dyn AgentPlugin,
    pub daemon_port: u16,
    pub system_prompt: String,
    pub task_prompt: Option<String>,
    pub model: Option<String>,
    pub tmux: &'a Tmux,
    pub live: &'a LiveSessions,
    /// The accounts registry (`None` = the System login, e.g. in tests). The
    /// only place a fresh spawn applies the session's account (Decision 3).
    pub accounts: Option<&'a dyn vst_types::AccountPort>,
    /// Resolved permission level for this spawn (Ask vs AutoApprove).
    pub permission: vst_types::PermissionLevel,
}

/// The terminal launch prompt for a session, per home kind.
fn launch_prompt(
    home: &SessionHome,
    worktree: Option<&WorktreeRecord>,
    session: &SessionRecord,
    mode_context: Option<String>,
    user_prompt: Option<String>,
) -> BuiltPrompt {
    match (home, worktree) {
        (SessionHome::Project(project), Some(w)) => build_prompt(&BuildPromptInput {
            project: project.clone(),
            worktree: w.clone(),
            dir: session.dir.clone(),
            mode_context,
            user_prompt,
            rich_chat: false,
            self_name: resolve_self_name(session, Some(w)),
            project_icon: wants_project_icon(session, project),
        }),
        (SessionHome::Project(project), None) => build_direct_prompt(&BuildDirectPromptInput {
            project: project.clone(),
            dir: session.dir.clone(),
            mode_context,
            user_prompt,
            rich_chat: false,
            self_name: resolve_self_name(session, None),
            project_icon: wants_project_icon(session, project),
        }),
        (SessionHome::Vibe(vibe), _) => build_vibe_prompt(&BuildVibePromptInput {
            vibe: vibe.clone(),
            data_vibes_root: data_vibes_root(),
            mode_context,
            user_prompt,
            rich_chat: false,
        }),
    }
}

/// Build the argv for shell-launched plugins: `sh -c "exec <line>"`.
///
/// `-c`, not `-lc`: a login shell re-runs `/etc/profile` and overwrites the
/// PATH the daemon built (see cli-launch-hardening Decision 1). `exec` makes
/// the pane process the agent itself (clean exit status, no lingering wrapper
/// sh). Every plugin's `shell_line` starts with the binary name, so `exec` is
/// safe (plan Research).
fn shell_command_parts(line: &str) -> Vec<String> {
    vec!["sh".into(), "-c".into(), format!("exec {line}")]
}

/// `spawnSession` / `spawnDirectSession` orchestration from `services/spawn.ts`.
/// Branches on `session.use_tmux`. Shared by worktree and direct sessions.
///
/// Returns the chat id captured during this spawn, if any (from
/// `provide_chat_id` pre-spawn or `capture_chat_id` post-ready) — the
/// session record is immutable here, so `spawn_session` cannot self-persist
/// it; callers that have a mutable/persistable session must do so (see
/// `RoutesInner::persist_agent_chat_id`, and the `session: &mut SessionRecord`
/// resume/toggle paths that already had this ability). Previously this value
/// was silently discarded for the fresh-create path — see
/// .vibekit/reports/2026-09-22-opencode-toggle-empty-then-syncs.md (B6/A2).
pub async fn spawn_session(opts: &SpawnSessionOpts<'_>) -> Result<Option<String>, String> {
    let home = vst_types::SessionHome::Project(opts.project.clone());
    spawn_session_for_home(
        &home,
        opts.worktree,
        opts.session,
        opts.plugin,
        opts.daemon_port,
        opts.system_prompt.clone(),
        opts.task_prompt.clone(),
        opts.model.clone(),
        opts.tmux,
        opts.live,
        opts.accounts,
        opts.permission,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn spawn_session_for_home(
    home: &vst_types::SessionHome,
    worktree: Option<&WorktreeRecord>,
    session: &SessionRecord,
    plugin: &dyn AgentPlugin,
    daemon_port: u16,
    system_prompt: String,
    task_prompt: Option<String>,
    model: Option<String>,
    tmux: &Tmux,
    live: &LiveSessions,
    accounts: Option<&dyn vst_types::AccountPort>,
    permission: vst_types::PermissionLevel,
) -> Result<Option<String>, String> {
    let (scope_root, cwd) = match home {
        vst_types::SessionHome::Project(p) => {
            let ctx = resolved_context_of(p.clone(), worktree.cloned(), &session.dir);
            (ctx.scope_root, ctx.cwd)
        }
        vst_types::SessionHome::Vibe(v) => (v.folder.clone(), v.folder.clone()),
    };

    // Pre-spawn: give the plugin a chance to write workspace hooks (e.g.
    // opencode's vst-recorder.ts plugin file + slash command) BEFORE the
    // process launches, mirroring the resume/toggle paths — without this,
    // a freshly-created opencode session never gets the hook installed at
    // all, so its chat id can never be captured for the rest of its life.
    vst_agents::context::ensure_home_folder(home)?;
    plugin.setup_workspace_hooks(&scope_root).await;

    let mut launch_cfg = LaunchConfig {
        home: home.clone(),
        ctx: PluginContext {
            scope_root: PathBuf::from(&scope_root),
            cwd: PathBuf::from(&cwd),
            home: session.home.clone(),
            worktree: worktree.cloned(),
        },
        session: session.clone(),
        daemon_port,
        model: model.clone(),
        account_dir: None,
        permission,
    };

    // Apply the session's account BEFORE anything the CLI's own store readers
    // touch (Decision 3/6): a broken account refuses the spawn, and the chat-id
    // / prompt-file helpers below get the account folder.
    let (mut base_env, resolved) =
        account_sessions::account_launch_env(plugin, accounts, plugin.name(), &launch_cfg)
            .map_err(|e| e.to_string())?;
    let account_dir = resolved.dir.clone();
    launch_cfg.account_dir = account_dir.clone();

    let mut captured_chat_id = plugin
        .provide_chat_id(CaptureArgs {
            session,
            home,
            scope_root: &scope_root,
            cwd: &cwd,
            worktree: None,
            account_dir: account_dir.clone(),
        })
        .await;

    let (data_dir, prompt_file) = match home {
        vst_types::SessionHome::Project(p) => {
            let ctx = resolved_context_of(p.clone(), worktree.cloned(), &session.dir);
            (
                session_data_dir_for(&ctx, &session.id),
                system_prompt_path_for(&ctx, &session.id),
            )
        }
        vst_types::SessionHome::Vibe(v) => {
            let paths = vst_agents::paths::Paths::default();
            let dir = paths.vibe_session_data_dir(&v.id, &session.id);
            let prompt = dir.join("system-prompt.md");
            (dir.display().to_string(), prompt.display().to_string())
        }
    };
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    std::fs::write(&prompt_file, &system_prompt).map_err(|e| e.to_string())?;

    // `task_prompt` is the user's create/replay prompt in skill-grammar wire
    // form; terminal launches bypass the Rich Chat drain, so this is the one
    // place it becomes plain text for the CLI.
    let composed = plugin.compose_launch_prompt(vst_agents::plugin::ComposePromptInput {
        system_prompt: system_prompt.clone(),
        task_prompt: task_prompt
            .as_deref()
            .map(vst_agents::skill_resolution::flatten_skill_text),
        session_id: session.id.clone(),
        system_prompt_file: prompt_file,
        launch_cfg: launch_cfg.clone(),
    });

    ensure_binary_on_path(plugin, &base_env)?;

    let command_parts: Vec<String> = if composed.use_shell && composed.shell_line.is_some() {
        shell_command_parts(&composed.shell_line.clone().unwrap())
    } else {
        let mut parts = plugin.get_launch_command(&launch_cfg);
        if let Some(args) = &composed.launch_args {
            parts.extend(args.iter().cloned());
        }
        parts
    };

    // Every terminal path (direct PTY and tmux) runs its argv through the unset
    // wrapper, before the tmux key wrapper below.
    let command_parts =
        account_sessions::account_unset_argv(plugin, &resolved, &mut base_env, command_parts);
    let ready = plugin.get_ready_signal();

    if !session.use_tmux {
        let command = command_parts.first().cloned().unwrap_or_default();
        let args = if command_parts.len() > 1 {
            command_parts[1..].to_vec()
        } else {
            vec![]
        };
        let stream = spawn_child(SpawnChildOptions {
            command,
            args,
            cwd: PathBuf::from(&cwd),
            env: base_env,
            cols: 80,
            rows: 24,
            session_id: session.id.clone(),
            home: session.home.clone(),
            worktree_id: worktree.map(|w| w.id.clone()),
        })
        .map_err(|e| e.to_string())?;
        live.register_direct_pty(&session.id, stream.clone());
        if let Some(sentinel) = ready.sentinel {
            let ok = stream
                .wait_for_output(sentinel, Duration::from_millis(ready.fallback_ms))
                .await;
            if !ok {
                eprintln!(
                    "[spawn] Ready sentinel not found for {} ({}); proceeding anyway",
                    session.id,
                    plugin.name()
                );
            }
        } else {
            tokio::time::sleep(Duration::from_millis(ready.fallback_ms)).await;
        }
        if let Some(d) = plugin.post_sentinel_delay_ms() {
            tokio::time::sleep(Duration::from_millis(d)).await;
        }
        if let Some(input) = &composed.post_launch_input {
            let submit = composed.post_launch_submit;
            if let Some(probe) = plugin.terminal_launch_readiness() {
                let input = input.clone();
                let stream = stream.clone();
                let session_id = session.id.clone();
                tokio::spawn(async move {
                    let screen = || {
                        if stream.is_exited() {
                            return None;
                        }
                        Some(latest_screen_text(
                            &stream.get_recent_output(LAUNCH_SCREEN_BYTES),
                        ))
                    };
                    if wait_for_launch_prompt(probe, screen).await {
                        stream.write(&input);
                        if submit {
                            stream.write("\r");
                        }
                    } else {
                        tracing::warn!(%session_id, "initial task not delivered: agent not ready");
                    }
                });
            } else {
                stream.write(input);
                if submit {
                    stream.write("\r");
                }
            }
        }
        // MUST come after post_launch_input is written, not before: opencode (and
        // similarly-shaped CLIs) only creates a native session in response
        // to seeing an actual message — capturing before the initial prompt
        // is delivered means there is nothing to capture yet, and the poll
        // just times out. Verified live: capturing before delivery left
        // agent_chat_id permanently None even after the CLI genuinely
        // replied. See
        // .vibekit/reports/2026-09-22-opencode-toggle-empty-then-syncs.md (B6/A2).
        //
        // Only attempt it when a message was actually delivered — a fresh
        // session with no initial prompt never creates a native session at
        // all, so `capture_chat_id`'s poll (a blocking 30s wait for most
        // plugins) would always run to full timeout for nothing. This path
        // is awaited inline by callers (e.g. `POST /sessions/:id/resume`),
        // so an unconditional attempt here would add up to 30s of latency
        // to every no-prompt spawn/resume.
        //
        // Exception: with `terminal_launch_readiness` (grok) the input is
        // written later by the task spawned above, so this runs before
        // delivery. Such a plugin must not need a capture after delivery:
        // grok pre-assigns its id with `--session-id` and its restore checks
        // grok's own store for it.
        if captured_chat_id.is_none() && composed.post_launch_input.is_some() {
            captured_chat_id = plugin
                .capture_chat_id(CaptureArgs {
                    session,
                    home,
                    scope_root: &scope_root,
                    cwd: &cwd,
                    worktree,
                    account_dir: account_dir.clone(),
                })
                .await;
        }
        return Ok(captured_chat_id);
    }

    // Tmux path.
    if tmux.has_session(&session.tmux_name) && pane_is_dead(tmux, &session.tmux_name) {
        tmux.kill_session(&session.tmux_name);
    }
    let command_parts =
        account_sessions::tmux_key_safe_launch(plugin, &resolved, &mut base_env, command_parts);
    tmux.new_session(&NewSessionOptions {
        name: session.tmux_name.clone(),
        cwd: Some(PathBuf::from(&cwd)),
        env: base_env,
        command: Some(command_parts),
        remain_on_exit: true,
    })
    .map_err(|e| e.to_string())?;

    if let Some(sentinel) = ready.sentinel {
        wait_for_sentinel(tmux, &session.tmux_name, sentinel, ready.fallback_ms).await;
    } else {
        tokio::time::sleep(Duration::from_millis(ready.fallback_ms)).await;
    }
    if let Some(d) = plugin.post_sentinel_delay_ms() {
        tokio::time::sleep(Duration::from_millis(d)).await;
    }
    if let Some(input) = &composed.post_launch_input {
        let target = vst_proc::tmux::exact_pane(&session.tmux_name);
        let buffer = format!("vst-prompt-{}", session.id);
        let submit = composed.post_launch_submit;
        if let Some(probe) = plugin.terminal_launch_readiness() {
            if let Some(pane) = tmux.pane_id(&target) {
                let input = input.clone();
                let tmux = tmux.clone();
                let session_id = session.id.clone();
                tokio::spawn(async move {
                    let screen = || {
                        if tmux.pane_flags(&pane)?.dead {
                            return None;
                        }
                        tmux.capture_screen(&pane).ok()
                    };
                    if wait_for_launch_prompt(probe, screen).await {
                        paste_launch_prompt(&tmux, &pane, &buffer, &input, submit);
                    } else {
                        tracing::warn!(%session_id, "initial task not delivered: agent not ready");
                        tmux.display_message(&pane, UNDELIVERED_PROMPT_NOTICE);
                    }
                });
            }
        } else {
            if !tmux.has_session(&session.tmux_name) || pane_is_dead(tmux, &session.tmux_name) {
                eprintln!(
                    "[spawn] Skipping post-launch prompt for {}: pane {} is gone",
                    session.id, session.tmux_name
                );
                return Ok(captured_chat_id);
            }
            paste_launch_prompt(tmux, &target, &buffer, input, submit);
        }
    }
    if captured_chat_id.is_none() && composed.post_launch_input.is_some() {
        captured_chat_id = plugin
            .capture_chat_id(CaptureArgs {
                session,
                home,
                scope_root: &scope_root,
                cwd: &cwd,
                worktree,
                account_dir: account_dir.clone(),
            })
            .await;
    }
    Ok(captured_chat_id)
}

/// Error text for a launch whose process/pane died before it ever became ready.
///
/// Deliberately names the argv: the overwhelmingly common cause is a flag the
/// installed CLI version does not accept (opencode v2 dropped top-level `-m`,
/// which made the CLI print help and exit 1), and the argv is the only piece of
/// evidence the user can act on.
fn immediate_exit_error(argv: &[String]) -> String {
    let binary = argv.first().map(String::as_str).unwrap_or("the CLI");
    format!(
        "agent process exited immediately after launch (argv: {argv:?}) — \
         check that `{binary} --help` accepts these flags"
    )
}

/// How long to keep watching a session after its ready sentinel showed up,
/// before calling the launch a success.
///
/// A sentinel hit is not proof of life: opencode's help text — exactly what an
/// argv the installed version rejects produces — contains text that can match,
/// and a process can print its banner (or the help) and still exit a moment
/// later. The grace window is what turns "printed something promising" into
/// "still running".
const READY_GRACE: Duration = Duration::from_millis(300);

/// Wait for a tmux-launched agent to become ready, then confirm the pane is
/// still alive. `Ok(())` means the pane exists and survived [`READY_GRACE`]
/// after it last painted the sentinel.
///
/// Bounded by `ready.fallback_ms`; a sentinel miss is *not* an error on its
/// own (the CLI may paint something we don't recognise and still work), only a
/// pane that is gone is.
async fn await_ready_tmux(
    tmux: &Tmux,
    tmux_name: &str,
    ready: &ReadySignal,
    argv: &[String],
) -> Result<(), String> {
    let saw_sentinel = match ready.sentinel {
        Some(sentinel) => wait_for_sentinel(tmux, tmux_name, sentinel, ready.fallback_ms).await,
        None => {
            tokio::time::sleep(Duration::from_millis(ready.fallback_ms)).await;
            false
        }
    };
    if saw_sentinel {
        tokio::time::sleep(READY_GRACE).await;
    }
    // `pane_is_alive`, not `has_session`: with `remain-on-exit on` in the
    // user's tmux config the session outlives its pane, so `has-session` would
    // report a crashed CLI as a successful launch.
    if !tmux.pane_is_alive(tmux_name) {
        // Read the exit status BEFORE cleaning up: the launch-failure reason
        // ("exited with status 1") would be lost with the session. The session
        // is then killed so a `remain-on-exit` dead pane never leaks.
        // Only a positively-dead pane is killed: an unknown probe must not
        // take down a live, just-launched agent.
        let exit = tmux.pane_exit_info(tmux_name).filter(|i| i.dead);
        if exit.is_some() {
            tmux.kill_session_if_dead(tmux_name);
        }
        let base = immediate_exit_error(argv);
        return Err(match exit {
            Some(info) => format!("{base} ({})", vst_proc::tmux::describe_exit(&info)),
            None => base,
        });
    }
    Ok(())
}

/// True only when tmux positively reports `name`'s pane as dead. A missing
/// session or an unreadable probe is `false` — unknown must never be treated
/// as dead where the answer gates a kill.
pub(crate) fn pane_is_dead(tmux: &Tmux, name: &str) -> bool {
    tmux.pane_exit_info(name).is_some_and(|i| i.dead)
}

fn paste_launch_prompt(tmux: &Tmux, target: &str, buffer: &str, input: &str, submit: bool) {
    // The tmux error names the arguments only; the body went in on stdin.
    if let Err(error) = tmux.paste_buffer(target, buffer, input) {
        tracing::warn!(buffer, %error, "initial task not delivered: paste failed");
    } else if submit {
        let _ = tmux.send_keys(target, "", true);
    }
}

/// How long the initial task waits for the agent's input box. Generous for a
/// slow first start (update check, sign-in refresh, a large repo), but bounded
/// so a launch that never shows its prompt does not hold the task forever. The
/// wait starts over for as long as an approval dialog is on screen, because
/// only the user can answer it.
const LAUNCH_PROMPT_WAIT: Duration = Duration::from_secs(120);

/// Pause between two readiness checks of the launching agent's screen: about
/// three a second, so the task follows the input box closely, while each check
/// (a tmux capture) stays cheap.
const LAUNCH_PROMPT_POLL: Duration = Duration::from_millis(350);

/// Pause between checks while an approval dialog is up. The wait has no end
/// then, and each check spawns tmux, so a dialog nobody answers is polled
/// slowly; an answer is still picked up within this long.
const LAUNCH_PROMPT_APPROVAL_POLL: Duration = Duration::from_secs(2);

/// Tail of a direct-PTY agent's output searched for its readiness markers:
/// several screens' worth, so the latest full redraw (after the last clear) is
/// in it.
const LAUNCH_SCREEN_BYTES: usize = 8192;

/// Text of the latest redraw in a direct-PTY agent's raw output: what follows
/// the last full clear, with terminal escape codes removed. A readiness probe
/// reads plain screen text (tmux gives it that), but raw PTY output styles
/// words with escape codes, so a sentinel like `Shift+Tab:mode` drawn with a
/// dimmed `:` would otherwise never match.
fn latest_screen_text(output: &str) -> String {
    strip_terminal_escapes(output.rsplit("\x1b[2J").next().unwrap_or(output))
}

/// Remove terminal escape sequences: CSI (`ESC [ … final`), OSC (`ESC ] …`
/// ended by BEL or `ESC \`), DCS/SOS/PM/APC strings (ended by `ESC \`), and
/// other two-byte `ESC x` codes. A sequence cut off at the end is dropped.
fn strip_terminal_escapes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
            continue;
        }
        match chars.next() {
            // CSI: parameter and intermediate bytes, then one final byte.
            Some('[') => {
                for c in chars.by_ref() {
                    if ('\x40'..='\x7e').contains(&c) {
                        break;
                    }
                }
            }
            // String sequences, ended by ST (`ESC \`); OSC may also end in BEL.
            Some(kind @ (']' | 'P' | 'X' | '^' | '_')) => {
                while let Some(c) = chars.next() {
                    if kind == ']' && c == '\x07' {
                        break;
                    }
                    if c == '\x1b' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            // Charset selection and the like carry one more byte.
            Some('(' | ')' | '*' | '+' | '#' | '%') => {
                chars.next();
            }
            _ => {}
        }
    }
    out
}

/// Status-line notice for a tmux session whose initial task was given up on.
const UNDELIVERED_PROMPT_NOTICE: &str =
    "vibe-station: the initial task was not delivered; paste it manually";

/// Keep the pane available so the user can answer its trust dialog. Only
/// deliver the initial task when the original pane explicitly becomes ready.
/// `screen` returns `None` once the pane is gone, which ends the wait. The
/// dialog is never answered here.
async fn wait_for_launch_prompt(
    probe: fn(&vst_types::PaneSnapshot) -> vst_types::TerminalReadiness,
    mut screen: impl FnMut() -> Option<String>,
) -> bool {
    let mut deadline = tokio::time::Instant::now() + LAUNCH_PROMPT_WAIT;
    while tokio::time::Instant::now() < deadline {
        let Some(text) = screen() else { return false };
        let pause = match probe(&vst_types::PaneSnapshot {
            text,
            ..Default::default()
        }) {
            vst_types::TerminalReadiness::Ready => return true,
            vst_types::TerminalReadiness::AwaitingApproval => {
                deadline = tokio::time::Instant::now() + LAUNCH_PROMPT_WAIT;
                LAUNCH_PROMPT_APPROVAL_POLL
            }
            _ => LAUNCH_PROMPT_POLL,
        };
        tokio::time::sleep(pause).await;
    }
    false
}

/// Direct-PTY twin of [`await_ready_tmux`]: same wait, same grace, same
/// requirement that the child is still alive at the end.
async fn await_ready_pty(
    handle: &PtyHandle,
    ready: &ReadySignal,
    argv: &[String],
) -> Result<(), String> {
    let saw_sentinel = match ready.sentinel {
        Some(sentinel) => {
            handle
                .wait_for_output(sentinel, Duration::from_millis(ready.fallback_ms))
                .await
        }
        None => {
            tokio::time::sleep(Duration::from_millis(ready.fallback_ms)).await;
            false
        }
    };
    if saw_sentinel {
        tokio::time::sleep(READY_GRACE).await;
    }
    if handle.is_exited() {
        return Err(immediate_exit_error(argv));
    }
    Ok(())
}

/// Poll a tmux pane for a ready sentinel (bounded; timeout is the caller's
/// fallback). Mirrors `waitForSentinel`. Returns `true` when the sentinel was
/// seen, `false` on timeout or as soon as the pane is gone.
async fn wait_for_sentinel(tmux: &Tmux, tmux_name: &str, sentinel: &str, timeout_ms: u64) -> bool {
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
    let poll = Duration::from_millis(200);
    while std::time::Instant::now() < deadline {
        // Also stops early on a dead-but-present pane (`remain-on-exit`).
        if !tmux.pane_is_alive(tmux_name) {
            return false;
        }
        if let Ok(output) = tmux.capture_pane(
            &vst_proc::tmux::exact_pane(tmux_name),
            &CapturePaneOptions {
                escape: false,
                lines: Some(50),
            },
        ) {
            if output.contains(sentinel) {
                return true;
            }
        }
        tokio::time::sleep(poll).await;
    }
    false
}

pub(crate) enum NameFallback {
    Direct(i64),
    VibeChat(i64),
}

/// A session record by id (worktree or direct), or `None`.
async fn session_record_by_id(store: &StoreHandle, id: &str) -> Option<SessionRecord> {
    find_session_context(store, id)
        .await
        .and_then(|ctx| ctx.session().cloned())
}

/// Derive a session's display name + source, mirroring the create handlers.
pub(crate) fn derive_name(
    provided: &Option<String>,
    r#type: SessionType,
    prompt: &Option<String>,
    fallback: NameFallback,
) -> (String, Option<SessionNameSource>) {
    if let Some(n) = provided.as_ref().filter(|n| !n.is_empty()) {
        return (n.clone(), Some(SessionNameSource::User));
    }
    if r#type == SessionType::Agent {
        if let Some(p) = prompt.as_deref().filter(|p| !p.is_empty()) {
            let slug = slugify_prompt(p);
            if !slug.is_empty() {
                return (slug, Some(SessionNameSource::Auto));
            }
        }
    }
    match fallback {
        NameFallback::Direct(seq) => {
            if r#type == SessionType::Terminal {
                (format!("Terminal {seq}"), None)
            } else {
                (format!("Direct {seq}"), None)
            }
        }
        NameFallback::VibeChat(seq) => {
            if r#type == SessionType::Terminal {
                (format!("Terminal {seq}"), None)
            } else {
                (format!("Chat {seq}"), None)
            }
        }
    }
}

fn draft_session_record(
    session_id: &str,
    project_id: &str,
    worktree_id: &Option<String>,
    r#type: SessionType,
    draft: &CreateDraftSessionBody,
) -> SessionRecord {
    let draft_config = draft
        .draft_config
        .as_ref()
        .and_then(|v| serde_json::from_value::<DraftConfig>(v.clone()).ok());
    SessionRecord {
        id: session_id.to_string(),
        worktree_id: worktree_id.clone(),
        home: vst_types::HomeId::Project(project_id.to_string()),
        is_main: false,
        sort_order: ms_now() as f64,
        r#type,
        mode_id: None,
        mode_icon: None,
        // account is chosen at promotion (build_promoted_session)
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("__draft__-{session_id}"),
        use_tmux: false,
        // Placeholder for a drafting-state record — NOT a resolved default;
        // the real channel is resolved at draft-start time. Leave as-is.
        channel: Some(Channel::Json),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Drafting,
            reason: None,
            last_transition_at: now_iso(),
        },
        transcript_ref: None,
        draft_prompt: draft.draft_prompt.clone(),
        draft_config,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        parent_session_id: None,
        superseded_by: None,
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

fn transcript_ref_for_direct(
    project_id: String,
    session_id: &str,
    is_json: bool,
) -> Option<TranscriptRef> {
    if !is_json {
        return None;
    }
    let dir = Paths::default().direct_session_data_dir(&project_id, session_id);
    Some(TranscriptRef {
        kind: TranscriptKind::VstJson,
        path: Some(format!("{}/messages.jsonl", dir.display())),
    })
}

fn transcript_ref_for_worktree(
    project_id: String,
    worktree_id: &str,
    session_id: &str,
    is_json: bool,
) -> Option<TranscriptRef> {
    if !is_json {
        return None;
    }
    let dir = Paths::default().session_data_dir(&project_id, worktree_id, session_id);
    Some(TranscriptRef {
        kind: TranscriptKind::VstJson,
        path: Some(format!("{}/messages.jsonl", dir.display())),
    })
}

pub(crate) fn session_type_str(t: SessionType) -> &'static str {
    match t {
        SessionType::Agent => "agent",
        SessionType::Terminal => "terminal",
    }
}

pub(crate) fn cli_name(cli: vst_types::CliId) -> &'static str {
    cli.as_str()
}

/// Map a live JSON agent's `NormalizedEventProvider` back to a `CliId` for the
/// resume mode-fallback (the two enums share the same six variants).
fn provider_to_cli(p: NormalizedEventProvider) -> CliId {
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

/// Grace before an idle queue is read as "the turn ended without writing the
/// file" — covers the window between enqueue and the drain actually starting.
const HANDOFF_IDLE_GRACE: Duration = Duration::from_secs(3);

/// Upper bound on how long a handoff turn may wait in the queue behind a busy
/// running turn before `run_json_handoff_turn` gives up (the handoff budget,
/// `handoff_timeout`, only starts once the turn leaves the queue and runs).
pub const HANDOFF_QUEUE_WAIT: Duration = Duration::from_secs(600);

/// Phase of a handoff turn relative to the agent's queue, as seen via
/// `JsonAgentSession::get_meta()`. `Gone` means the turn is neither queued nor
/// active — it finished (between polls) or was dropped, and the file check next
/// resolves whether a summary landed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffTurnPhase {
    Queued,
    Running,
    Gone,
}

/// Wait for a json handoff turn to leave the queue and start running (or vanish).
///
/// Returns `true` as soon as `phase()` is no longer `Queued` (i.e. `Running` or
/// `Gone`); returns `false` if the turn stays `Queued` past `timeout`.
///
/// `phase` is an injected closure so this is unit-testable without a live agent
/// (mirrors `wait_for_handoff_file`'s injected `is_settled`/`wait_settled`).
pub async fn wait_for_turn_start<P>(
    phase: P,
    timeout: Duration,
    poll: Duration,
    cancelled: &AtomicBool,
) -> bool
where
    P: Fn() -> HandoffTurnPhase,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if cancelled.load(AtomicOrdering::SeqCst) {
            return false;
        }
        if phase() != HandoffTurnPhase::Queued {
            return true;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        tokio::time::sleep(poll.min(deadline - now)).await;
    }
}

/// Clean up a handoff turn that did not produce a summary so it does not linger
/// on a session that stays live (Decision 3).
async fn cleanup_failed_handoff(agent: &JsonAgentSession, turn_id: &str, path: &Path) {
    if !agent.cancel_queued_turn(turn_id) && !agent.stop_active_turn(Some(turn_id)) {
        // Drain-loop gap: turn was dequeued but active_turn not yet set.
        tokio::time::sleep(Duration::from_millis(250)).await;
        let meta = agent.get_meta();
        if meta.active_turn_id.as_deref() == Some(turn_id) {
            agent.stop_active_turn(Some(turn_id));
        }
    }
    if path.exists() {
        let _ = tokio::fs::remove_file(path).await;
    }
}

/// Wait for a json-channel handoff turn to produce `path`.
///
/// - File appears → wait (bounded) for the turn to finish so a multi-step write
///   is complete, then return its (non-empty) content.
/// - Queue goes idle first (agent refused/errored/never started) → return `None`
///   right away instead of burning the whole timeout.
/// - Deadline → `None`.
///
/// `is_settled`/`wait_settled` are injected so this is testable without an agent.
pub async fn wait_for_handoff_file<S, W, Fut>(
    path: &Path,
    timeout: Duration,
    idle_grace: Duration,
    is_settled: S,
    wait_settled: W,
    cancelled: &AtomicBool,
) -> Option<String>
where
    S: Fn() -> bool,
    W: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    async fn read_non_empty(path: &Path) -> Option<String> {
        read_handoff_file_or_null(path)
            .await
            .ok()
            .flatten()
            .filter(|t| !t.trim().is_empty())
    }
    let start = tokio::time::Instant::now();
    let deadline = start + timeout;
    let mut seen_busy = false;
    loop {
        if cancelled.load(AtomicOrdering::SeqCst) {
            return None;
        }
        if path.exists() {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let _ = tokio::time::timeout(remaining, wait_settled()).await;
            return read_non_empty(path).await;
        }
        if !is_settled() {
            seen_busy = true;
        } else if seen_busy || start.elapsed() >= idle_grace {
            // Re-check: the file may have landed between the check above and idle.
            return if path.exists() {
                read_non_empty(path).await
            } else {
                None
            };
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(250).min(deadline - now)).await;
    }
}

/// A fresh one-off handoff path for a call (Decision 3) — the pasted
/// instruction and the poll loop must name the same path.
fn handoff_path_for(session_id: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("vst-handoff-{session_id}-{nanos}.md"))
}

/// The instruction pasted to the agent, naming the path it must write the
/// summary to (mirrors `handoffInstruction` in services/handoff.ts).
///
/// When stop-first interrupted a running turn, one extra sentence asks the old
/// agent to say what it was doing (plan Decision 3).
fn handoff_instruction(path: &std::path::Path, interrupted: bool) -> String {
    let base = format!(
        "Before this session ends, write a concise handoff summary for the next session to `{}`. \
         Include what the user asked for and any facts, names, values or decisions they shared \
         in this conversation (quote exact values verbatim), the current state of the work, \
         the remaining work, and anything else the next session should know. Then reply once done.",
        path.display()
    );
    if interrupted {
        format!(
            "{base} Your previous turn was interrupted so the user could restart you; say what you were doing."
        )
    } else {
        base
    }
}

pub(crate) fn now_iso() -> String {
    vst_agents::util::now_iso_8601()
}

/// A stored timestamp as it goes on the wire. Records written by older builds
/// hold epoch milliseconds as digits; those are converted to ISO8601.
fn wire_time(s: &str) -> String {
    match s.parse::<i64>() {
        Ok(ms) if s.bytes().all(|b| b.is_ascii_digit()) => vst_agents::util::ms_to_iso_8601(ms),
        _ => s.to_string(),
    }
}

pub(crate) fn ms_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Error for create-session handlers, mapping to HTTP status at the wiring layer.
#[derive(Debug)]
pub enum CreateError {
    Validation(String),
    NotFound(String),
    Internal(String),
    /// A typed account refusal (404 `account_not_found` / 409
    /// `account_signed_out` / `account_pending` / `account_removed` / 400
    /// `account_cli_mismatch`) — never a silent fallback to another account.
    Account(crate::account_sessions::AccountProblem),
    /// 409 `PERMISSION_ASK_UNSUPPORTED` — target harness/channel cannot ask.
    AskUnsupported(String),
}

fn create_err(e: vst_store::StoreError) -> CreateError {
    CreateError::Internal(e.to_string())
}

/// Outcome of a `DELETE /sessions/:id`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteResult {
    /// Set when the delete promoted a sibling session to main.
    pub promoted_session_id: Option<String>,
}

/// Error for `DELETE /sessions/:id`, mapping to HTTP status at the wiring layer.
#[derive(Debug)]
pub enum DeleteError {
    NotFound(String),
    NoEligibleSibling(String),
    Internal(String),
}

fn delete_err(e: vst_store::StoreError) -> DeleteError {
    DeleteError::Internal(e.to_string())
}

/// Outcome of a `PATCH /sessions/:id/draft`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftPatchResult {
    pub ok: bool,
    pub name: Option<String>,
}

/// Error for `PATCH /sessions/:id/draft`.
#[derive(Debug)]
pub enum DraftError {
    NotFound(String),
    NotDrafting(String),
    Internal(String),
}

/// Error for `POST /sessions/:id/start`.
#[derive(Debug)]
pub enum StartError {
    NotFound(String),
    NotDrafting(String),
    Validation(String),
    NotGit,
    /// Starting with review comments would leave the comments' scope (409
    /// `scope_changed`).
    ScopeChanged(String),
    /// A review refusal (409 `comments_changed`, 413 `review_too_large`, 403
    /// `not_attached`, ...).
    Review(vst_types::review::ReviewError),
    /// A typed account refusal (see `AccountProblem`).
    Account(crate::account_sessions::AccountProblem),
    /// 409 `PERMISSION_ASK_UNSUPPORTED`.
    AskUnsupported(String),
    Internal(String),
}

/// Review comments held for a started draft's first turn.
pub(crate) struct StartReview {
    pub(crate) turn_id: String,
    pub(crate) hold: vst_agents::json_agent_session::ReviewTurn,
    pub(crate) json: bool,
}

/// Error for the pin/rename/reorder/delink handlers.
#[derive(Debug)]
pub enum MutateError {
    NotFound(String),
    Archived(String),
    Internal(String),
}

fn resume_mutate_err(e: MutateError) -> ResumeError {
    match e {
        MutateError::NotFound(m) => ResumeError::NotFound(m),
        other => ResumeError::Internal(mutate_err_str(other)),
    }
}

/// Flatten a `MutateError` into a generic internal error string.
fn mutate_err_str(e: MutateError) -> String {
    match e {
        MutateError::NotFound(m) => m,
        MutateError::Archived(m) => m,
        MutateError::Internal(m) => m,
    }
}

/// `POST /sessions/:id/done` success — `{ ok: true }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoneResult {
    pub ok: bool,
}

/// Error for `POST /sessions/:id/done`.
#[derive(Debug)]
pub enum DoneError {
    NotFound(String),
    NotAgent(String),
    Internal(String),
}

/// Error for `POST /sessions/:id/resume`.
#[derive(Debug)]
pub enum ResumeError {
    NotFound(String),
    NotRunning(String),
    Archived(String),
    BadRequest(String),
    Internal(String),
    /// 409 `PERMISSION_ASK_UNSUPPORTED` — the stored level is Ask and this
    /// harness cannot ask (or its version check is still running).
    AskUnsupported(String),
    /// The session's STORED account no longer exists / is signed out / pending
    /// (409 `account_removed` / `account_signed_out` / `account_pending`).
    Account(crate::account_sessions::AccountProblem),
}

/// Why a handoff turn did not produce a summary. Channel-neutral: messages
/// must NOT quote a timeout in seconds; both channels share the 120 s budget
/// (`vst_lifecycle::handoff::HANDOFF_TIMEOUT`).
#[derive(Debug)]
pub enum HandoffFailure {
    /// The handoff instruction could not be queued on the agent.
    EnqueueFailed,
    /// The handoff turn waited behind a busy running turn past the queue cap.
    QueueTimeout,
    /// The handoff turn ran but no summary file was written in time.
    NoSummary,
    /// The user cancelled the in-progress reset before it committed.
    Cancelled,
}

impl HandoffFailure {
    pub fn message(&self) -> String {
        match self {
            HandoffFailure::EnqueueFailed => {
                "The summary request could not be sent to the agent, so nothing changed."
                    .to_string()
            }
            HandoffFailure::QueueTimeout => {
                "The agent is still busy with its current turn, so nothing changed. Stop the running turn or wait for it to finish, then try again."
                    .to_string()
            }
            HandoffFailure::NoSummary => {
                "The agent did not write a summary in time, so nothing changed. Try again, or start fresh with Transcript or Nothing."
                    .to_string()
            }
            HandoffFailure::Cancelled => {
                "The summary was cancelled, so nothing changed. The old agent is still live."
                    .to_string()
            }
        }
    }
}

/// Error for `POST /sessions/:id/reset`.
#[derive(Debug)]
pub enum PatchSessionModeError {
    NotFound(String),
    BadRequest(String),
    Internal(String),
}

#[derive(Debug)]
pub enum ResetError {
    /// 403 — an Ask agent tried to relaunch a target into Auto-approve.
    PermissionAgentCaller(String),
    NotFound(String),
    NotAgent(String),
    Archived(String),
    NoMode(String),
    ModeNotFound(String),
    HandoffFailed(String),
    /// 409 — the in-progress reset was cancelled before its point of no return.
    Cancelled(String),
    /// 409 — the agent did not stop within the bounded stop-first wait.
    BusyTimeout(String),
    /// 409 — another reset is already in flight for this session.
    InProgress(String),
    /// 400 — malformed/invalid request input (e.g. `channel: "pty"`).
    BadRequest(String),
    /// 400 — the requested `channel: "json"` needs a CLI that can't run Rich Chat.
    JsonUnsupported(String),
    /// 413 — the carried review comments do not fit a Terminal agent's launch
    /// prompt; nothing changed.
    Review(vst_types::review::ReviewError),
    /// A typed account refusal (404/409/400, see `AccountProblem`).
    Account(crate::account_sessions::AccountProblem),
    /// 400 — an explicit switch to the account the session already runs under.
    AlreadyOnAccount(String),
    /// 409 — a Terminal switch while the agent is writing its session file.
    AgentBusy(String),
    /// 409 — the native hand-over failed; the old session is intact.
    HandoverFailed(String),
    /// 409 `PERMISSION_ASK_UNSUPPORTED`.
    AskUnsupported(String),
    /// 409 `SESSION_BUSY` — pending approval request.
    SessionBusy(String),
    /// 409 `AWAITING_APPROVAL` — Terminal Ask agent showing an approval prompt.
    AwaitingApproval(String),
    Internal(String),
}

/// Error for `POST /sessions/:id/handoff`.
#[derive(Debug)]
pub enum HandoffRouteError {
    NotFound(String),
    NotAgent(String),
    Internal(String),
}

/// `{ ok: true }` — success body shared by `/send`, `/stop`, and
/// `DELETE .../queue/:turnId`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatActionResult {
    pub ok: bool,
}

/// Largest scheduled message accepted. Every schedule change re-sends the
/// session's whole scheduled state to its subscribers, so bodies are bounded.
const MAX_SCHEDULED_MESSAGE_BYTES: usize = 64 * 1024;

/// The Terminal-specific create rules, in order: not done, not exited, a mode
/// whose plugin has proven Terminal delivery, no attachments, then the text
/// itself (stripped, non-empty, ≤ 32 KB, single-line unless the CLI takes
/// multi-line pastes). Returns the stripped text to store: it is exactly what
/// will be pasted and shown.
fn terminal_schedule_message(
    session: &SessionRecord,
    raw: &str,
    has_attachments: bool,
    with_review: bool,
) -> Result<String, ChatRouteError> {
    match session.lifecycle.state {
        LifecycleState::Done => {
            return Err(ChatRouteError::Done("Agent is marked done".to_string()))
        }
        LifecycleState::Exited => {
            return Err(ChatRouteError::AgentExited(
                "Agent isn't running, so a message can't be scheduled".to_string(),
            ))
        }
        _ => {}
    }
    let modes = crate::modes::load_modes();
    let setup = vst_agents::agent_setup::resolve_agent_setup(session, &modes, None);
    if !setup.harness_known {
        return Err(ChatRouteError::TerminalDeliveryUnsupported(
            "This agent's mode no longer exists".to_string(),
        ));
    }
    let caps = resolve_plugin(setup.cli)
        .terminal_delivery()
        .ok_or_else(|| {
            ChatRouteError::TerminalDeliveryUnsupported(
                "Scheduling isn't supported for this agent yet".to_string(),
            )
        })?;
    vst_review::validate_terminal_schedule(caps, raw, has_attachments, with_review).map_err(|e| {
        match e {
            vst_review::TerminalTextError::Unsupported(m) => {
                ChatRouteError::TerminalDeliveryUnsupported(m)
            }
            vst_review::TerminalTextError::BadRequest(m) => ChatRouteError::BadRequest(m),
        }
    })
}

/// Parse an RFC 3339 timestamp (any UTC offset), normalise it to the
/// `YYYY-MM-DDTHH:MM:SSZ` form the store compares as text against
/// `now_iso()`, and require that it lies in the future.
fn normalize_future_fire_at(raw: &str, now_str: &str) -> Result<String, ChatRouteError> {
    let parsed = chrono::DateTime::parse_from_rfc3339(raw.trim()).map_err(|_| {
        ChatRouteError::BadRequest(format!(
            "fire_at must be an RFC 3339 timestamp (e.g. 2026-10-07T18:30:00Z), got: {raw}"
        ))
    })?;
    let fire_at = parsed
        .with_timezone(&chrono::Utc)
        .format("%Y-%m-%dT%H:%M:%SZ")
        .to_string();
    if fire_at.as_str() <= now_str {
        return Err(ChatRouteError::BadRequest(format!(
            "fire_at must be in the future (got: {fire_at}, now: {now_str})"
        )));
    }
    Ok(fire_at)
}

/// Error for the Group C chat/send/queue handlers, mapping to HTTP status at
/// the wiring layer.
#[derive(Debug)]
pub enum ChatRouteError {
    /// 404 — session not found / not a JSON session.
    NotFound(String),
    /// 400 — malformed or invalid request input.
    BadRequest(String),
    /// 400 — session is archived (read-only).
    Archived(String),
    /// 400 — an attachment id didn't resolve.
    AttachmentNotFound(String),
    /// 400 — attachments given to a non-json session.
    AttachmentsRequireJson(String),
    /// 409 — tmux/pty target with no live stream.
    NotRunning(String),
    /// 409 — `stop` with no JSON agent ever run.
    NoActiveTurn(String),
    /// 400 — `resolve_json_agent` found the session but it isn't json-channel.
    NotJson(String),
    /// 404 — `DELETE .../queue/:turnId` target not queued.
    TurnNotFound(String),
    /// 404 — resubmit target isn't held.
    NotEditing(String),
    /// 404 — edit/promote target not queued.
    TurnNotQueued(String),
    /// 400 — model not in the CLI's available list.
    UnknownModel(String),
    /// 502 — the CLI's live model list couldn't be fetched to validate against.
    ModelListUnavailable(String),
    /// 409 — model switch on a `done` session, or scheduling onto one.
    Done(String),
    /// 400 — the Terminal agent has exited; nothing to schedule onto.
    AgentExited(String),
    /// 400 — this session kind can't be scheduled (plain shell, pty).
    NotSchedulable(String),
    /// 400 — the agent's CLI has no proven Terminal delivery (or its mode is gone).
    TerminalDeliveryUnsupported(String),
    /// 409 — cancel of a scheduled message whose paste is already in flight.
    AlreadyDelivering(String),
    /// Review-comments refusal: 409 `comments_changed {remaining}`, 413
    /// `review_too_large {limit, unit}`, 403 `not_attached`, 404 `not_found`.
    Review(vst_types::review::ReviewError),
    /// 409 `SESSION_BUSY` — pending approval request.
    SessionBusy(String),
    /// 409 `AWAITING_APPROVAL` — Terminal Ask agent showing an approval prompt.
    AwaitingApproval(String),
    /// 403 `PERMISSION_AGENT_CALLER` — an Ask agent sending to an Auto-approve agent.
    PermissionAgentCaller(String),
    /// 500 — internal failure.
    Internal(String),
}

/// Error for `PATCH /sessions/:id/channel`.
#[derive(Debug)]
pub enum ChannelError {
    /// 404 — session not found.
    NotFound(String),
    /// 400 — non-agent session.
    NotAgent(String),
    /// 400 — tty→json for a session with no mode and no `modeId` supplied.
    NoMode(String),
    /// 400 — specified `modeId` does not exist, or a tty→json session's mode was deleted and none provided.
    ModeNotFound(String),
    /// 400 — a supplied `modeId` on a direction that doesn't accept one (json→tty).
    BadRequest(String),
    /// 400 — this CLI's plugin does not support the JSON (Rich Chat) channel.
    JsonUnsupported(String),
    /// 409 — JSON session has an active turn or queued turns.
    NotIdle,
    /// 409/404/400 — a typed account refusal on the tty spawn (see
    /// `AccountProblem`).
    Account(crate::account_sessions::AccountProblem),
    /// 409 `PERMISSION_ASK_UNSUPPORTED`.
    AskUnsupported(String),
    /// 409 `SESSION_BUSY` — pending approval request.
    SessionBusy(String),
    /// 409 `AWAITING_APPROVAL` — Terminal Ask agent showing an approval prompt.
    AwaitingApproval(String),
    /// 500 — internal failure.
    Internal(String),
}

/// Query parameters for `GET /sessions/:id/transcript`.
#[derive(Debug, Clone, Default)]
pub struct TranscriptQuery {
    pub before_seq: Option<String>,
    pub limit: Option<String>,
    pub since: Option<String>,
    pub all: Option<String>,
}

/// Result envelope for `GET /sessions/:id/transcript`.
#[derive(Debug, Clone, PartialEq)]
pub enum TranscriptResponse {
    All(AllEvents),
    Since(SincePage),
    Page(TranscriptPage),
}

/// Error for `GET /sessions/:id/transcript` and `GET /sessions/:id/meta`.
#[derive(Debug)]
pub enum TranscriptError {
    /// 404 — session not found.
    NotFound(String),
    /// 404 — session exists but is not a Rich Chat (json) session.
    NotJson(String),
    /// 400 — query validation failed (e.g. invalid sequence number or limit).
    InvalidQuery(String),
    /// 500 — internal failure.
    Internal(String),
}

impl ChatRouteError {
    /// Stable machine-readable code (SCREAMING_SNAKE variant name) shipped as
    /// `{ error, code }` so the UI never string-matches the message.
    pub fn code(&self) -> &'static str {
        match self {
            ChatRouteError::NotFound(_) => "NOT_FOUND",
            ChatRouteError::BadRequest(_) => "BAD_REQUEST",
            ChatRouteError::Archived(_) => "ARCHIVED",
            ChatRouteError::AttachmentNotFound(_) => "ATTACHMENT_NOT_FOUND",
            ChatRouteError::AttachmentsRequireJson(_) => "ATTACHMENTS_REQUIRE_JSON",
            ChatRouteError::NotRunning(_) => "NOT_RUNNING",
            ChatRouteError::NoActiveTurn(_) => "NO_ACTIVE_TURN",
            ChatRouteError::NotJson(_) => "NOT_JSON",
            ChatRouteError::TurnNotFound(_) => "TURN_NOT_FOUND",
            ChatRouteError::NotEditing(_) => "NOT_EDITING",
            ChatRouteError::TurnNotQueued(_) => "TURN_NOT_QUEUED",
            ChatRouteError::UnknownModel(_) => "UNKNOWN_MODEL",
            ChatRouteError::ModelListUnavailable(_) => "MODEL_LIST_UNAVAILABLE",
            ChatRouteError::Done(_) => "DONE",
            ChatRouteError::AgentExited(_) => "AGENT_EXITED",
            ChatRouteError::NotSchedulable(_) => "NOT_SCHEDULABLE",
            ChatRouteError::TerminalDeliveryUnsupported(_) => "TERMINAL_DELIVERY_UNSUPPORTED",
            ChatRouteError::AlreadyDelivering(_) => "ALREADY_DELIVERING",
            ChatRouteError::Review(e) => crate::review_http::review_error_parts(e).code,
            ChatRouteError::SessionBusy(_) => "SESSION_BUSY",
            ChatRouteError::AwaitingApproval(_) => "AWAITING_APPROVAL",
            ChatRouteError::PermissionAgentCaller(_) => "PERMISSION_AGENT_CALLER",
            ChatRouteError::Internal(_) => "INTERNAL",
        }
    }

    /// Map a `resolve_json_agent` error to the route's status. Mirrors the TS
    /// `reason === "not_found" ? 404 : 400` mapping (mode-resolution failures
    /// are thrown in TS and surface as 500 via the try/catch).
    fn from_enqueue(e: ResolveJsonAgentError) -> ChatRouteError {
        match e {
            ResolveJsonAgentError::NotFound { session_id } => {
                ChatRouteError::NotFound(format!("Session '{session_id}' not found"))
            }
            ResolveJsonAgentError::NotJson { session_id } => {
                ChatRouteError::NotJson(format!("Session '{session_id}' is not a JSON session"))
            }
            ResolveJsonAgentError::ModeError(m) => ChatRouteError::Internal(m),
            ResolveJsonAgentError::StoreOpen(m) => {
                ChatRouteError::Internal(format!("Couldn't open the chat history: {m}"))
            }
        }
    }

    fn from_resume(e: ResumeError) -> ChatRouteError {
        match e {
            ResumeError::NotFound(m) => ChatRouteError::NotFound(m),
            ResumeError::NotRunning(m) | ResumeError::AskUnsupported(m) => {
                ChatRouteError::NotRunning(m)
            }
            ResumeError::Archived(m) => ChatRouteError::Archived(m),
            ResumeError::BadRequest(m) => ChatRouteError::BadRequest(m),
            ResumeError::Account(p) => ChatRouteError::NotRunning(p.message()),
            ResumeError::Internal(m) => ChatRouteError::Internal(m),
        }
    }
}

/// The in-lock delete decision communicated out of the `mutate_project`
/// callback. `GenuineError` is the default and maps to 500.
enum DeleteDecision {
    GenuineError,
    Promoted {
        promoted_id: String,
        promoted_pr: Option<PrStatus>,
    },
    SessionGone,
    NoSibling,
}

/// Best-effort `rm -rf` of a worktree session's data dir (mirrors
/// `cleanupSessionDataDir`).
fn cleanup_session_data_dir(project_id: &str, worktree_id: &str, session_id: &str) {
    let dir = Paths::default().session_data_dir(project_id, worktree_id, session_id);
    let _ = std::fs::remove_dir_all(dir);
}

/// Best-effort `rm -rf` of a direct session's data dir (mirrors
/// `cleanupDirectSessionDataDir`).
fn cleanup_direct_session_data_dir(project_id: &str, session_id: &str) {
    let dir = Paths::default().direct_session_data_dir(project_id, session_id);
    let _ = std::fs::remove_dir_all(dir);
}

/// String form of a `DraftEntryPoint` for error messages.
fn entry_point_str(e: DraftEntryPoint) -> &'static str {
    match e {
        DraftEntryPoint::Worktree => "worktree",
        DraftEntryPoint::Direct => "direct",
        DraftEntryPoint::Tab => "tab",
        DraftEntryPoint::Global => "global",
        DraftEntryPoint::Vibe => "vibe",
    }
}

/// Group a JSON transcript's text events by turn, joining consecutive turns
/// with a blank line. Mirrors the `GET /sessions/:id/output` json branch.
/// Drop every event at or before the last `session_break` marker, so `vst agent
/// output` of a carried (reset/switch) session shows only the conversation after
/// its join point. No break → the full list is returned unchanged.
fn drop_through_last_break(
    events: Vec<vst_types::NormalizedEvent>,
) -> Vec<vst_types::NormalizedEvent> {
    let last_break_seq = events
        .iter()
        .filter(|e| e.kind == NormalizedEventKind::SessionBreak)
        .filter_map(|e| e.log_seq)
        .max();
    match last_break_seq {
        Some(seq) => events
            .into_iter()
            .filter(|e| e.log_seq.map_or(true, |l| l > seq))
            .collect(),
        None => events,
    }
}

pub fn group_json_output(events: &[vst_types::NormalizedEvent]) -> String {
    let mut turns: Vec<String> = Vec::new();
    let mut current_turn: Option<String> = None;
    let mut buf = String::new();
    for e in events {
        let text = e.text.as_deref().unwrap_or("");
        if e.kind != NormalizedEventKind::Text || text.is_empty() {
            continue;
        }
        if e.turn_id != current_turn {
            if !buf.is_empty() {
                turns.push(std::mem::take(&mut buf));
            }
            current_turn = e.turn_id.clone();
        }
        buf.push_str(text);
    }
    if !buf.is_empty() {
        turns.push(buf);
    }
    turns.join("\n\n")
}

/// Decision 5: whether a session's stale `acp_session_id` must be dropped on a
/// tty→json toggle. Only when the plugin's ACP id IS its native id
/// (`acp_session_id_is_native`), and the refreshed `agent_chat_id` differs from
/// the stored ACP id — i.e. the terminal moved to a new id, so keeping the old
/// `acp_session_id` would let reconnect (which prefers it) resurrect the stale
/// conversation instead of the settled one.
fn reset_stale_acp_session_id(
    acp_session_id_is_native: bool,
    session: &vst_types::SessionRecord,
) -> bool {
    // Only with a settled id to replace it: with `agent_chat_id` unset the stale
    // ACP id is the only handle left to the conversation.
    acp_session_id_is_native
        && session.agent_chat_id.is_some()
        && session.acp_session_id != session.agent_chat_id
}

#[cfg(test)]
mod tests {
    use super::{clamp_output_tail, reset_stale_acp_session_id, shell_command_parts, ReadySignal};
    use vst_proc::tmux::NewSessionOptions;

    #[test]
    fn clamp_output_tail_keeps_only_the_last_50_lines() {
        let input = (0..120)
            .map(|i| format!("line-{i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let clamped = clamp_output_tail(&input);
        let lines: Vec<&str> = clamped.lines().collect();
        assert_eq!(lines.len(), 50);
        assert_eq!(lines.first().copied(), Some("line-70"));
        assert_eq!(lines.last().copied(), Some("line-119"));

        let short = "one\ntwo";
        assert_eq!(clamp_output_tail(short), short);
    }

    #[test]
    fn shell_command_parts_uses_c_not_lc_and_execs() {
        let parts = shell_command_parts("pi --x");
        assert_eq!(
            parts,
            vec![
                "sh".to_string(),
                "-c".to_string(),
                "exec pi --x".to_string()
            ]
        );
        assert!(parts.iter().all(|p| p != "-lc"));
    }

    // --- ready wait + liveness (the json→tty dead-pane class) --------------
    //
    // These need a real `tmux`, so they are ignored by default (same convention
    // as vst-ws/tests/tmux_output.rs) and use their own socket, never a live
    // user session. Run with: cargo test -p vst-routes -- --ignored

    // One socket per test: they run in parallel and each calls `kill_server()`,
    // so a shared socket would have one test tearing down the other's pane.
    const READY_DEAD_SOCK: &str = "vst-routes-ready-dead-sock";
    const READY_ALIVE_SOCK: &str = "vst-routes-ready-alive-sock";
    const READY_LINGER_SOCK: &str = "vst-routes-ready-linger-sock";

    fn tmux_available() -> bool {
        std::process::Command::new("tmux")
            .arg("-V")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// A pane that paints the sentinel and *then* exits (exactly what an argv
    /// the installed CLI rejects does — opencode v2 prints its help, which
    /// contains the old `opencode` sentinel, then exits 1) must be reported as
    /// a launch failure, not as success. Without the post-sentinel grace window
    /// this is the race the report describes.
    #[tokio::test]
    #[ignore = "requires a real tmux binary; run with --ignored"]
    async fn ready_wait_reports_failure_when_the_pane_dies_after_painting() {
        if !tmux_available() {
            eprintln!("tmux not available; skipping");
            return;
        }
        let tmux = vst_proc::tmux::Tmux::with_socket(READY_DEAD_SOCK);
        tmux.kill_server();
        let name = "vst-ready-dies";
        tmux.new_session(&NewSessionOptions {
            name: name.to_string(),
            cwd: None,
            env: Default::default(),
            command: Some(vec![
                "sh".to_string(),
                "-c".to_string(),
                "printf 'ctrl+p commands'; exit 1".to_string(),
            ]),
            ..Default::default()
        })
        .expect("new-session");

        let ready = ReadySignal {
            sentinel: Some("ctrl+p"),
            fallback_ms: 5_000,
        };
        let err = super::await_ready_tmux(&tmux, name, &ready, &["opencode".to_string()])
            .await
            .expect_err("a pane that painted and died is not a successful launch");
        assert!(err.contains("exited immediately"), "{err}");
        assert!(
            err.contains("--help"),
            "error should point at the argv: {err}"
        );

        tmux.kill_server();
    }

    /// `remain-on-exit on` keeps the *session* alive after its command exits,
    /// leaving a dead pane. A liveness check that only asked `has-session`
    /// would call that a successful launch — the same silent-dead-pane class
    /// this change exists to remove. The failure also carries the exit status
    /// and kills the lingering session.
    #[tokio::test]
    #[ignore = "requires a real tmux binary; run with --ignored"]
    async fn ready_wait_reports_failure_when_the_pane_is_dead_but_the_session_lingers() {
        if !tmux_available() {
            eprintln!("tmux not available; skipping");
            return;
        }
        let tmux = vst_proc::tmux::Tmux::with_socket(READY_LINGER_SOCK);
        tmux.kill_server();
        // A user's `~/.tmux.conf` can set this globally; the daemon runs bare
        // `tmux`, so it inherits it. Set it explicitly here (on the isolated
        // socket) to be independent of this machine's config. `set-option`
        // needs a running server, so boot one with a throwaway session first.
        let tmux_cmd = |args: &[&str]| {
            let out = std::process::Command::new("tmux")
                .args(args)
                .output()
                .expect("tmux");
            assert!(
                out.status.success(),
                "tmux {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        tmux_cmd(&[
            "-L",
            READY_LINGER_SOCK,
            "new-session",
            "-d",
            "-s",
            "boot",
            "sleep 5",
        ]);
        tmux_cmd(&[
            "-L",
            READY_LINGER_SOCK,
            "set-option",
            "-g",
            "remain-on-exit",
            "on",
        ]);
        // Keep `boot` alive: killing the server's last session shuts the
        // server down, losing the global option we just set.
        let name = "vst-ready-dead-pane";
        tmux.new_session(&NewSessionOptions {
            name: name.to_string(),
            cwd: None,
            env: Default::default(),
            command: Some(vec![
                "sh".to_string(),
                "-c".to_string(),
                "printf 'ctrl+p commands'; exit 1".to_string(),
            ]),
            ..Default::default()
        })
        .expect("new-session");

        let ready = ReadySignal {
            sentinel: Some("ctrl+p"),
            fallback_ms: 5_000,
        };
        let err = super::await_ready_tmux(&tmux, name, &ready, &["opencode".to_string()])
            .await
            .expect_err("a dead pane must not be reported as a successful launch");
        assert!(err.contains("exited immediately"), "{err}");
        assert!(
            err.contains("status 1"),
            "the exit status must survive the cleanup: {err}"
        );
        assert!(
            !tmux.has_session(name),
            "the dead session must be killed so it does not leak"
        );

        tmux.kill_server();
    }

    /// The happy path still returns as soon as the sentinel paints (well before
    /// the fallback), and leaves the pane running.
    #[tokio::test]
    #[ignore = "requires a real tmux binary; run with --ignored"]
    async fn ready_wait_returns_early_and_keeps_a_live_pane() {
        if !tmux_available() {
            eprintln!("tmux not available; skipping");
            return;
        }
        let tmux = vst_proc::tmux::Tmux::with_socket(READY_ALIVE_SOCK);
        tmux.kill_server();
        let name = "vst-ready-alive";
        tmux.new_session(&NewSessionOptions {
            name: name.to_string(),
            cwd: None,
            env: Default::default(),
            command: Some(vec![
                "sh".to_string(),
                "-c".to_string(),
                "printf 'ctrl+p commands'; sleep 30".to_string(),
            ]),
            ..Default::default()
        })
        .expect("new-session");

        let ready = ReadySignal {
            sentinel: Some("ctrl+p"),
            fallback_ms: 10_000,
        };
        let started = std::time::Instant::now();
        super::await_ready_tmux(&tmux, name, &ready, &["opencode".to_string()])
            .await
            .expect("a live pane is a successful launch");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "must return on the sentinel, not the fallback: {:?}",
            started.elapsed()
        );
        assert!(tmux.has_session(name));

        tmux.kill_session(name);
        tmux.kill_server();
    }

    /// Decision 5 — the tty→json stale-ACP-id reset only fires for an
    /// `identical`-strategy plugin AND when the settled `agent_chat_id` differs
    /// from the stale `acp_session_id`.
    #[test]
    fn stale_acp_id_reset_only_for_native_id_plugins_when_ids_diverge() {
        let mk = |acp: Option<&str>, chat: Option<&str>| vst_types::SessionRecord {
            id: "s1".into(),
            acp_session_id: acp.map(Into::into),
            agent_chat_id: chat.map(Into::into),
            ..empty_session()
        };
        // Native-id plugin (omp) with a stale ACP id != refreshed chat id → reset.
        assert!(reset_stale_acp_session_id(
            true,
            &mk(Some("old"), Some("new"))
        ));
        // In sync → keep.
        assert!(!reset_stale_acp_session_id(
            true,
            &mk(Some("new"), Some("new"))
        ));
        // Nothing settled (no chat id): the stale ACP id is the only handle → keep.
        assert!(!reset_stale_acp_session_id(true, &mk(Some("old"), None)));
        // No ACP id to drop (already None): the predicate fires, the reset is a no-op.
        assert!(reset_stale_acp_session_id(true, &mk(None, Some("new"))));
        // Any other plugin: ACP id is never treated as the native id → never reset.
        assert!(!reset_stale_acp_session_id(
            false,
            &mk(Some("old"), Some("new"))
        ));
    }

    fn empty_session() -> vst_types::SessionRecord {
        vst_types::SessionRecord {
            id: String::new(),
            worktree_id: None,
            home: vst_types::HomeId::Project(String::new()),
            is_main: false,
            sort_order: 0.0,
            r#type: vst_types::SessionType::Agent,
            mode_id: None,
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: String::new(),
            use_tmux: true,
            channel: None,
            lifecycle: vst_types::SessionLifecycle {
                state: vst_types::LifecycleState::Working,
                reason: None,
                last_transition_at: String::new(),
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
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }
}

#[cfg(test)]
mod schedule_fire_at_tests {
    use super::normalize_future_fire_at;

    const NOW: &str = "2026-10-07T01:55:29Z";

    #[test]
    fn normalises_offsets_and_fractions_to_utc_seconds() {
        // +05:30 → UTC, fractional seconds dropped.
        assert_eq!(
            normalize_future_fire_at("2026-10-07T08:00:00.750+05:30", NOW).unwrap(),
            "2026-10-07T02:30:00Z"
        );
        assert_eq!(
            normalize_future_fire_at(" 2026-10-07T03:00:00.000Z ", NOW).unwrap(),
            "2026-10-07T03:00:00Z"
        );
    }

    #[test]
    fn rejects_past_equal_and_malformed_times() {
        for bad in [
            "2026-10-07T01:55:00.000Z",
            "2026-10-07T01:55:29Z",
            "tomorrow",
            "2026-10-07",
            "",
        ] {
            assert!(
                normalize_future_fire_at(bad, NOW).is_err(),
                "{bad:?} should be rejected"
            );
        }
    }

    #[test]
    fn an_offset_that_is_earlier_in_utc_is_not_mistaken_for_the_future() {
        // Textually "…T09:00:00+05:30" > NOW, but it is 03:30Z — in the past relative to 05:00Z.
        assert!(
            normalize_future_fire_at("2026-10-07T09:00:00+05:30", "2026-10-07T05:00:00Z").is_err()
        );
    }
}

#[cfg(test)]
mod launch_prompt_wait_tests {
    use super::{wait_for_launch_prompt, Duration};
    use vst_types::{PaneSnapshot, TerminalReadiness};

    fn probe(pane: &PaneSnapshot) -> TerminalReadiness {
        match pane.text.as_str() {
            "trust" => TerminalReadiness::AwaitingApproval,
            "ready" => TerminalReadiness::Ready,
            _ => TerminalReadiness::Unknown,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_approval_dialog_holds_the_task_past_the_deadline() {
        let start = tokio::time::Instant::now();
        let screen = || {
            let answered = start.elapsed() >= Duration::from_secs(300);
            Some(if answered { "ready" } else { "trust" }.to_string())
        };
        assert!(wait_for_launch_prompt(probe, screen).await);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unrecognised_screen_is_given_up_on() {
        let start = tokio::time::Instant::now();
        assert!(!wait_for_launch_prompt(probe, || Some("loading".to_string())).await);
        assert!(start.elapsed() >= Duration::from_secs(120));
    }

    #[tokio::test(start_paused = true)]
    async fn a_dead_pane_ends_the_wait_at_once() {
        let start = tokio::time::Instant::now();
        assert!(!wait_for_launch_prompt(probe, || None).await);
        assert_eq!(start.elapsed(), Duration::ZERO);
    }
}

#[cfg(test)]
mod latest_screen_text_tests {
    use super::latest_screen_text;
    use vst_types::{PaneSnapshot, TerminalReadiness};

    fn pane(text: String) -> PaneSnapshot {
        PaneSnapshot {
            text,
            cursor_x: 0,
            cursor_y: 0,
        }
    }

    #[test]
    fn styled_output_reads_as_plain_text_after_the_last_clear() {
        let raw = "old \x1b[1mscreen\x1b[0m\x1b[2J\x1b[H\x1b]0;grok\x07\x1b(B\
                   \x1b[38;2;120;120;120mShift+Tab\x1b[2m:\x1b[0mmode \x1bPq#0\x1b\\ok\x1b[";
        assert_eq!(latest_screen_text(raw), "Shift+Tab:mode ok");
    }

    #[test]
    fn grok_reads_ready_only_once_escapes_are_removed() {
        let probe = vst_agents::registry::resolve_plugin(vst_types::CliId::Grok)
            .terminal_launch_readiness()
            .expect("grok has a readiness probe");
        let raw = "\x1b[2J\x1b[H> \x1b[7m \x1b[0m\r\n\x1b[2mShift+Tab\x1b[22m:\x1b[2mmode\x1b[0m";
        assert_eq!(probe(&pane(raw.to_owned())), TerminalReadiness::Unknown);
        assert_eq!(
            probe(&pane(latest_screen_text(raw))),
            TerminalReadiness::Ready
        );
    }
}

#[cfg(test)]
mod wire_time_tests {
    use super::wire_time;

    #[test]
    fn converts_stored_epoch_millis_and_keeps_iso() {
        assert_eq!(wire_time("1792985702742"), "2026-10-26T03:35:02.742Z");
        assert_eq!(
            wire_time("2026-01-01T00:00:00.000Z"),
            "2026-01-01T00:00:00.000Z"
        );
    }
}
