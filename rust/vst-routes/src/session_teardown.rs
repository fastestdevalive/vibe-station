//! The one teardown every delete path (session, worktree, project, Vibe) goes
//! through, so none of them can leak a process or skip a per-session step.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use tokio::sync::OwnedMutexGuard;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_agents::session_runtime::{release_session_runtime, ReleaseOpts};
use vst_artifacts::ArtifactsHandle;
use vst_checkpoints::CheckpointService;
use vst_git::direct_pty::PtyKill;
use vst_git::DirectPtyRegistry;
use vst_lifecycle::subagent_notify::SubagentNotifyHandle;
use vst_proc::pty::PtyHandle;
use vst_proc::tmux::Tmux;
use vst_review::TerminalDeliveryHandle;
use vst_store::{StoreHandle, StoreResult};
use vst_types::artifacts::ScopeKey;
use vst_types::domain::SessionRecord;
use vst_types::domain::{LifecycleState, SessionLifecycle};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_ws::connection::SessionStream;
use vst_ws::handlers::session_open::DirectStreamRegistry;
use vst_ws::streams::pty_stream::PtySessionStream;

use crate::sessions::{find_session_context, now_iso, pane_is_dead, SessionContext};

/// Direct-pty (`use_tmux: false`) child handles by session id. Dropping the
/// last handle kills the child, so this map must be one shared instance.
pub type DirectPtys = Arc<RwLock<HashMap<String, PtyHandle>>>;

/// One async mutex per session with a spawn in progress or waiting.
type SpawnLocks = Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>;

/// Holds a session's spawn lock; the last one out removes the map entry.
pub(crate) struct SpawnLock {
    locks: SpawnLocks,
    id: String,
    guard: Option<OwnedMutexGuard<()>>,
}

impl Drop for SpawnLock {
    fn drop(&mut self) {
        self.guard = None;
        let mut locks = self.locks.lock().unwrap();
        // Holders and waiters each own a clone; ours is gone by now.
        if locks
            .get(&self.id)
            .is_some_and(|l| Arc::strong_count(l) == 1)
        {
            locks.remove(&self.id);
        }
    }
}

/// The daemon's live per-session state. `SessionRoutes` owns it; every other
/// route that deletes sessions holds a clone of the same instances.
#[derive(Clone)]
pub struct LiveSessions {
    pub direct_ptys: DirectPtys,
    pub direct_streams: DirectStreamRegistry,
    pub subagent_notify: SubagentNotifyHandle,
    spawn_locks: SpawnLocks,
    /// Set at boot by `settle_reverts`; a user send retries an unfinished
    /// revert with it.
    pub(crate) checkpoints: Arc<OnceLock<CheckpointService>>,
}

impl Default for LiveSessions {
    fn default() -> Self {
        Self {
            direct_ptys: DirectPtys::default(),
            direct_streams: DirectStreamRegistry::default(),
            subagent_notify: SubagentNotifyHandle::new(),
            spawn_locks: SpawnLocks::default(),
            checkpoints: Arc::default(),
        }
    }
}

impl LiveSessions {
    /// Around the registries the WS layer and the subagent notifier also hold.
    pub fn new(
        direct_streams: DirectStreamRegistry,
        subagent_notify: SubagentNotifyHandle,
    ) -> Self {
        Self {
            direct_streams,
            subagent_notify,
            ..Self::default()
        }
    }

    /// Serialize everything that starts a session's process: hold this from
    /// before the spawn until its outcome is on the row. Done and delete never
    /// take it, so they still interrupt a spawn at once.
    pub(crate) async fn lock_spawn(&self, id: &str) -> SpawnLock {
        // Built before the wait, so a cancelled waiter still cleans up.
        let mut lock = SpawnLock {
            locks: self.spawn_locks.clone(),
            id: id.to_string(),
            guard: None,
        };
        let mutex = self
            .spawn_locks
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_default()
            .clone();
        lock.guard = Some(mutex.lock_owned().await);
        lock
    }

    /// Whether a spawn, resume or channel switch holds or awaits the session's
    /// spawn lock.
    pub(crate) fn is_spawning(&self, id: &str) -> bool {
        self.spawn_lock_users(id) > 0
    }

    /// How many hold or wait for a session's spawn lock.
    #[doc(hidden)]
    pub fn spawn_lock_users(&self, id: &str) -> usize {
        let locks = self.spawn_locks.lock().unwrap();
        locks.get(id).map_or(0, |l| Arc::strong_count(l) - 1)
    }

    /// Whether the session's terminal process is up.
    pub(crate) fn is_running(&self, session: &SessionRecord, tmux: &Tmux) -> bool {
        if session.use_tmux {
            // A dead pane kept by `remain-on-exit` is NOT running (an unknown
            // probe result counts as running, so a live agent is never torn down).
            tmux.has_session(&session.tmux_name) && !pane_is_dead(tmux, &session.tmux_name)
        } else {
            // A released PTY stays in the map (its output is still readable)
            // and may still be dying; it does not count.
            self.direct_ptys
                .read()
                .unwrap()
                .get(&session.id)
                .is_some_and(PtyHandle::is_running)
        }
    }

    /// Track a spawned direct-pty child: its handle, and the stream
    /// `session:open` attaches to.
    pub(crate) fn register_direct_pty(&self, id: &str, handle: PtyHandle) {
        self.direct_ptys
            .write()
            .unwrap()
            .insert(id.to_string(), handle.clone());
        self.direct_streams.lock().unwrap().insert(
            id.to_string(),
            Arc::new(PtySessionStream::new(handle)) as Arc<dyn SessionStream>,
        );
    }

    /// Forget a session's direct-pty child. The caller kills it.
    pub(crate) fn remove_direct_pty(&self, id: &str) -> Option<PtyHandle> {
        self.direct_streams.lock().unwrap().remove(id);
        self.direct_ptys.write().unwrap().remove(id)
    }

    /// [`remove_direct_pty`](Self::remove_direct_pty), unless a newer spawn
    /// already replaced `handle`.
    pub(crate) fn remove_direct_pty_if(&self, id: &str, handle: &PtyHandle) {
        let mut ptys = self.direct_ptys.write().unwrap();
        if ptys.get(id).is_some_and(|h| h.same_child(handle)) {
            ptys.remove(id);
            self.direct_streams.lock().unwrap().remove(id);
        }
    }

    /// Kill the terminal process behind a session, tmux or direct-pty.
    pub(crate) fn stop_processes(&self, session: &SessionRecord, tmux: &Tmux) {
        if let Some(handle) = self.remove_direct_pty(&session.id) {
            handle.kill();
        }
        if session.use_tmux {
            tmux.kill_session(&session.tmux_name);
        }
    }

    /// Drop a removed session from its parent's live notice slot and from the
    /// subagent-notify state.
    pub(crate) fn prune_notice_and_forget(
        &self,
        json_registry: &JsonAgentRegistry<JsonAgentSession>,
        id: &str,
        parent_session_id: Option<&str>,
    ) {
        if let Some(parent) = parent_session_id.and_then(|pid| json_registry.get(pid)) {
            parent.prune_notice_slot_child(id);
        }
        self.subagent_notify.forget_subagent_notify(id);
    }
}

struct PtyHandleKill(PtyHandle);
impl PtyKill for PtyHandleKill {
    fn kill(&self) {
        self.0.kill();
    }
}

pub(crate) fn direct_pty_registry(direct_ptys: &DirectPtys) -> DirectPtyRegistry {
    let reg = DirectPtyRegistry::new();
    for (sid, handle) in direct_ptys.read().unwrap().iter() {
        reg.insert(sid.clone(), Arc::new(PtyHandleKill(handle.clone())));
    }
    reg
}

/// Free a session's running processes. Nothing persisted is touched.
pub(crate) async fn release_runtime(
    session: &SessionRecord,
    clear_attachments: bool,
    json_registry: &JsonAgentRegistry<JsonAgentSession>,
    direct_ptys: &DirectPtys,
    tmux: &Tmux,
) {
    release_session_runtime(
        session,
        ReleaseOpts { clear_attachments },
        json_registry,
        &direct_pty_registry(direct_ptys),
        tmux,
        Arc::new(|_| {}),
        Arc::new(|_| {}),
    )
    .await;
}

/// Retire an agent's runtime and row: release, write `done`, then release
/// again for a spawn that started and landed before the write. The second
/// release also runs when the write failed. The caller announces the state.
pub(crate) async fn release_and_mark_done(
    session: &SessionRecord,
    forget_activity: bool,
    store: &StoreHandle,
    json_registry: &JsonAgentRegistry<JsonAgentSession>,
    live: &LiveSessions,
    tmux: &Tmux,
) -> StoreResult<()> {
    let release = || async {
        if let Some(sink) = json_registry.activity_sink().filter(|_| forget_activity) {
            sink.forget(&session.id);
        }
        release_runtime(session, false, json_registry, &live.direct_ptys, tmux).await;
    };
    release().await;
    let lifecycle = SessionLifecycle {
        state: LifecycleState::Done,
        reason: None,
        last_transition_at: now_iso(),
    };
    let written = store
        .update_session_lifecycle(&session.home, &session.id, lifecycle)
        .await;
    release().await;
    written.map(|_| ())
}

/// Everything a deleted session leaves behind in memory and in its processes.
pub(crate) async fn teardown_session(
    session: &SessionRecord,
    json_registry: &JsonAgentRegistry<JsonAgentSession>,
    live: &LiveSessions,
    tmux: &Tmux,
    terminal_delivery: Option<&TerminalDeliveryHandle>,
) {
    let id = session.id.as_str();
    // First, so scheduled jobs stop (and report `Gone`) before the pane dies
    // and before the caller purges their rows.
    if let Some(td) = terminal_delivery {
        td.on_session_removed(id).await;
    }
    release_runtime(session, true, json_registry, &live.direct_ptys, tmux).await;
    // Cancel the sends this session would have received; detach its drafts.
    if let Some(comments) = json_registry.comment_sends() {
        comments.session_gone(id).await;
    }
    live.remove_direct_pty(id);
    if let Some(checkpoints) = json_registry.turn_checkpoints() {
        checkpoints.release(id.to_string()).await;
    }
    if let Some(sink) = json_registry.activity_sink() {
        sink.forget(id);
    }
    json_registry.chat_idempotency().forget(id);
    live.prune_notice_and_forget(json_registry, id, session.parent_session_id.as_deref());
}

/// Row cleanup after a container (worktree, project, Vibe) and its sessions
/// were removed from the store. These tables have no FK to cascade.
pub(crate) async fn purge_removed_rows(
    store: &StoreHandle,
    json_registry: &JsonAgentRegistry<JsonAgentSession>,
    artifacts: Option<&ArtifactsHandle>,
    scopes: &[ScopeKey],
) {
    // Their sends were cancelled when the sessions were torn down.
    let _ = store.purge_scheduled_messages_for_missing_sessions().await;
    let comments = json_registry.comment_sends();
    for scope in scopes {
        if let Some(comments) = &comments {
            comments.scope_gone(scope.clone()).await;
        }
    }
    if let Some(checkpoints) = json_registry.turn_checkpoints() {
        for scope in scopes {
            checkpoints.release_scope(scope.clone()).await;
        }
    }
    // `hide` never purges artifact rows; deleting their scope does.
    for scope in scopes {
        match artifacts {
            Some(a) => {
                let _ = a.purge_scope(scope).await;
            }
            None => {
                let _ = store.purge_scope(scope).await;
            }
        }
    }
}

/// Run `work` to completion even if the caller is dropped: a client that
/// disconnects must not leave a delete, resume or switch half done.
pub(crate) async fn detached<T: Send + 'static, E: Send + 'static>(
    work: impl Future<Output = Result<T, E>> + Send + 'static,
    internal: fn(String) -> E,
) -> Result<T, E> {
    tokio::spawn(work)
        .await
        .map_err(|e| internal(format!("background task failed: {e}")))?
}

/// Whether the row was retired since a spawn started from the lifecycle
/// `spawned`. The timestamp tells a new Done apart from the one a resume
/// started from.
pub(crate) fn retired_by_row(row: &SessionRecord, spawned: &SessionLifecycle) -> bool {
    row.archived_at.is_some()
        || (row.lifecycle.state == LifecycleState::Done
            && (spawned.state != LifecycleState::Done
                || row.lifecycle.last_transition_at != spawned.last_transition_at))
}

/// Whether the session was retired between a request and the moment it got the
/// spawn lock. One already retired when asked is the request's own business
/// (resuming a Done agent).
pub(crate) fn retired_while_waiting(asked: &SessionContext, now: &SessionContext) -> bool {
    let (Some(asked), Some(now)) = (asked.session(), now.session()) else {
        return false;
    };
    asked.archived_at.is_none() && retired_by_row(now, &asked.lifecycle)
}

/// Why a spawn that just landed is no longer wanted.
pub(crate) enum Retired {
    Deleted,
    Done,
}

/// Run after every spawn: a delete or Done that happened while it awaited could
/// not see the new process, so kill it here.
pub(crate) async fn reap_if_retired(
    store: &StoreHandle,
    live: &LiveSessions,
    tmux: &Tmux,
    spawned: &SessionRecord,
) -> Option<Retired> {
    let ctx = find_session_context(store, &spawned.id).await;
    let retired = match ctx.as_ref().and_then(SessionContext::session) {
        None => Retired::Deleted,
        Some(row) if retired_by_row(row, &spawned.lifecycle) => Retired::Done,
        Some(_) => return None,
    };
    live.stop_processes(spawned, tmux);
    Some(retired)
}

/// Take the spawn lock for a background spawn job. `None` when the job has
/// nothing left to do: the session was deleted or retired while it waited, or
/// something else already started it.
pub(crate) async fn begin_spawn(
    store: &StoreHandle,
    live: &LiveSessions,
    tmux: &Tmux,
    session: &SessionRecord,
) -> Option<SpawnLock> {
    let lock = live.lock_spawn(&session.id).await;
    let ctx = find_session_context(store, &session.id).await?;
    let row = ctx.session()?;
    let wanted = !retired_by_row(row, &session.lifecycle) && !live.is_running(row, tmux);
    wanted.then_some(lock)
}

/// Record how a spawn job ended, writing only the fields it owns. A session
/// retired or deleted meanwhile has the new process stopped instead, and
/// `false` is returned.
pub(crate) async fn finish_spawn(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    live: &LiveSessions,
    tmux: &Tmux,
    spawned: &SessionRecord,
    result: Result<Option<String>, String>,
) -> bool {
    let (chat_id, state, reason) = match result {
        Ok(chat_id) => (chat_id, LifecycleState::Working, None),
        Err(e) => (None, LifecycleState::Exited, Some(e)),
    };
    let lifecycle = SessionLifecycle {
        state,
        reason: reason.clone(),
        last_transition_at: now_iso(),
    };
    let id = spawned.id.clone();
    let spawned_from = spawned.lifecycle.clone();
    let wrote = Arc::new(AtomicBool::new(false));
    let wrote_in = wrote.clone();
    // Checked inside the mutation: Done may land at any time.
    let apply = move |rows: &mut dyn Iterator<Item = &mut SessionRecord>| {
        for s in rows.filter(|s| s.id == id) {
            if retired_by_row(s, &spawned_from) {
                continue;
            }
            s.lifecycle = lifecycle.clone();
            if s.agent_chat_id.is_none() {
                s.agent_chat_id.clone_from(&chat_id);
            }
            wrote_in.store(true, Ordering::SeqCst);
        }
    };
    let _ = match &spawned.home {
        vst_types::HomeId::Project(project_id) => store
            .mutate_project(project_id, move |p| {
                let worktree_rows = p.worktrees.iter_mut().flat_map(|w| w.sessions.iter_mut());
                apply(&mut p.direct_sessions.iter_mut().chain(worktree_rows));
                Ok(p.clone())
            })
            .await
            .map(|_| ()),
        vst_types::HomeId::Vibe(vibe_id) => store
            .mutate_vibe(vibe_id, move |v| {
                apply(&mut v.chats.iter_mut());
                Ok(v.clone())
            })
            .await
            .map(|_| ()),
    };
    if !wrote.load(Ordering::SeqCst) {
        live.stop_processes(spawned, tmux);
        return false;
    }
    broadcaster.send(ServerEvent::SessionState {
        session_id: spawned.id.clone(),
        state,
        reason,
    });
    true
}
