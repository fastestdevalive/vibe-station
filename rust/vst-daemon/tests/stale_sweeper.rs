//! `StaleSweeperHandle` tests (plan `stale-needs-you-idle` 1.T4-5, 4.T2).
//!
//! Real `StoreHandle` in a tempdir; fake demoters record calls and CAS-write
//! `idle/stale` themselves, so no daemon binary, no tmux server and no native
//! daemon test gate is needed.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::plugin::{
    AgentPlugin, ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult,
    PromptDelivery, ReadySignal,
};
use vst_daemon::stale::wiring::DaemonStaleDemoter;
use vst_daemon::stale::{
    logged_ids, BoxFuture, StaleDemoter, StaleSweeperHandle, LOGGED_ID_CAP, SWEEP_INTERVAL,
};
use vst_lifecycle::lifecycle::LifecyclePollerHandle;
use vst_store::StoreHandle;
use vst_types::domain::{
    Channel, LifecycleState, SessionLifecycle, SessionRecord, SessionType, WorktreeRecord,
};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::{NormalizedEventProvider, ProjectRecord};

const STALE_TS: &str = "2026-01-01T00:00:00.000Z";

/// The minimal `AgentPlugin` a `JsonAgentSession` needs; no turn ever runs.
struct NoopPlugin;

impl AgentPlugin for NoopPlugin {
    fn name(&self) -> &'static str {
        "noop"
    }
    fn default_model(&self) -> &'static str {
        "m"
    }
    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "m"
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
    fn default_channel(&self) -> Channel {
        Channel::Json
    }
    fn list_models(&self) -> vst_agents::plugin::AsyncResult<ListModelsResult> {
        Box::pin(async { ListModelsResult::default() })
    }
}

// ---- fixtures -------------------------------------------------------------

fn session(
    id: &str,
    worktree_id: Option<&str>,
    session_type: SessionType,
    state: LifecycleState,
    ts: &str,
) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: worktree_id.map(Into::into),
        home: vst_types::HomeId::Project("p1".into()),
        is_main: true,
        sort_order: 0.0,
        r#type: session_type,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("vst-{id}"),
        use_tmux: true,
        channel: None,
        lifecycle: SessionLifecycle {
            state,
            reason: None,
            last_transition_at: ts.into(),
        },
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        draft_prompt: None,
        draft_config: None,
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

fn project(id: &str, worktrees: Vec<(&str, Vec<SessionRecord>)>) -> ProjectRecord {
    let wts = worktrees
        .into_iter()
        .map(|(branch, sessions)| WorktreeRecord {
            name_source: None,
            id: format!("{id}-wt-{branch}"),
            name: None,
            branch: branch.to_string(),
            branch_is_placeholder: None,
            base_branch: "main".into(),
            base_sha: "a".repeat(40),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            pinned_at: None,
            hidden_at: None,
            sort_order: 0.0,
            terminal_seq: Some(0),
            agent_seq: Some(1),
            lsp_enabled: None,
            sessions,
            open_files: vec![],
        })
        .collect();
    ProjectRecord {
        id: id.into(),
        absolute_path: format!("/tmp/{id}"),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(1),
        worktrees: wts,
        next_worktree_num: Some(2),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    }
}

async fn store_with(projects: Vec<ProjectRecord>) -> (tempfile::TempDir, StoreHandle) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = StoreHandle::open(dir.path().join("test.db")).expect("store");
    for project in projects {
        store.add_project(project).await.expect("add project");
    }
    (dir, store)
}

async fn stored(store: &StoreHandle, id: &str) -> (LifecycleState, Option<String>, String) {
    let (_, s) = store.find_session(id).await.expect("session");
    (
        s.lifecycle.state,
        s.lifecycle.reason.clone(),
        s.lifecycle.last_transition_at.clone(),
    )
}

fn stale_lifecycle() -> SessionLifecycle {
    SessionLifecycle {
        state: LifecycleState::Idle,
        reason: Some("stale".into()),
        last_transition_at: "2026-01-08T00:00:00.000Z".into(),
    }
}

/// A demoter that records ids and CAS-writes `idle/stale` (mirrors the tmux /
/// unloaded Rich Chat owners).
struct CasDemoter {
    store: StoreHandle,
    broadcaster: Broadcaster,
    calls: Mutex<Vec<String>>,
}

impl StaleDemoter for CasDemoter {
    fn demote<'a>(
        &'a self,
        _project_id: &'a str,
        session: &'a SessionRecord,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(session.id.clone());
            let applied = self
                .store
                .update_session_lifecycle_if(
                    &session.home,
                    &session.id,
                    LifecycleState::WaitingForHuman,
                    &session.lifecycle.last_transition_at,
                    stale_lifecycle(),
                )
                .await
                .unwrap_or(false);
            if applied {
                self.broadcaster.send(ServerEvent::SessionState {
                    session_id: session.id.clone(),
                    state: LifecycleState::Idle,
                    reason: Some("stale".into()),
                });
            }
            applied
        })
    }
}

// ---- 1.T4 -----------------------------------------------------------------

#[tokio::test]
async fn only_the_stale_agent_is_demoted_and_a_second_run_is_a_no_op() {
    let fresh_ts = chrono::Utc::now().to_rfc3339();
    let (_dir, store) = store_with(vec![project(
        "p1",
        vec![(
            "feat",
            vec![
                session(
                    "stale-agent",
                    Some("p1-wt-feat"),
                    SessionType::Agent,
                    LifecycleState::WaitingForHuman,
                    STALE_TS,
                ),
                session(
                    "fresh-agent",
                    Some("p1-wt-feat"),
                    SessionType::Agent,
                    LifecycleState::WaitingForHuman,
                    &fresh_ts,
                ),
                session(
                    "stale-terminal",
                    Some("p1-wt-feat"),
                    SessionType::Terminal,
                    LifecycleState::WaitingForHuman,
                    STALE_TS,
                ),
                session(
                    "stale-working",
                    Some("p1-wt-feat"),
                    SessionType::Agent,
                    LifecycleState::Working,
                    STALE_TS,
                ),
            ],
        )],
    )])
    .await;
    let broadcaster = Broadcaster::new(64);
    let demoter = Arc::new(CasDemoter {
        store: store.clone(),
        broadcaster,
        calls: Mutex::new(Vec::new()),
    });
    let sweeper = StaleSweeperHandle::new(store.clone(), demoter.clone());

    assert_eq!(sweeper.run_once().await, 1);
    assert_eq!(
        *demoter.calls.lock().unwrap(),
        vec!["stale-agent".to_string()]
    );
    assert_eq!(stored(&store, "stale-agent").await.0, LifecycleState::Idle);
    assert_eq!(
        stored(&store, "stale-agent").await.1.as_deref(),
        Some("stale")
    );
    assert_eq!(
        stored(&store, "fresh-agent").await.0,
        LifecycleState::WaitingForHuman
    );
    assert_eq!(
        stored(&store, "stale-terminal").await.0,
        LifecycleState::WaitingForHuman
    );
    assert_eq!(
        stored(&store, "stale-working").await.0,
        LifecycleState::Working
    );

    assert_eq!(sweeper.run_once().await, 0);
    assert_eq!(demoter.calls.lock().unwrap().len(), 1);
}

// ---- 1.T5 -----------------------------------------------------------------

/// A demoter that parks until released, signalling entry through `entered`.
struct BlockingDemoter {
    entered: Arc<Notify>,
    release: Arc<Notify>,
    calls: AtomicUsize,
}

impl StaleDemoter for BlockingDemoter {
    fn demote<'a>(
        &'a self,
        _project_id: &'a str,
        _session: &'a SessionRecord,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.entered.notify_one();
            self.release.notified().await;
            true
        })
    }
}

#[tokio::test]
async fn in_flight_run_makes_a_second_run_a_no_op() {
    let (_dir, store) = store_with(vec![project(
        "p1",
        vec![(
            "feat",
            vec![session(
                "stale-agent",
                Some("p1-wt-feat"),
                SessionType::Agent,
                LifecycleState::WaitingForHuman,
                STALE_TS,
            )],
        )],
    )])
    .await;
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let demoter = Arc::new(BlockingDemoter {
        entered: entered.clone(),
        release: release.clone(),
        calls: AtomicUsize::new(0),
    });
    let sweeper = Arc::new(StaleSweeperHandle::new(store, demoter.clone()));

    let first = {
        let sweeper = sweeper.clone();
        tokio::spawn(async move { sweeper.run_once().await })
    };
    // Wait until the first run is inside the demoter, then race a second run.
    entered.notified().await;
    assert_eq!(sweeper.run_once().await, 0);
    assert_eq!(demoter.calls.load(Ordering::SeqCst), 1);

    release.notify_one();
    assert_eq!(first.await.unwrap(), 1);
}

// ---- 4.T2 -----------------------------------------------------------------

#[tokio::test]
async fn daemon_demoter_routes_each_channel_and_skips_direct_pty() {
    let (_dir, store) = store_with(vec![project(
        "p1",
        vec![(
            "feat",
            vec![
                {
                    let mut s = session(
                        "stale-json",
                        Some("p1-wt-feat"),
                        SessionType::Agent,
                        LifecycleState::WaitingForHuman,
                        STALE_TS,
                    );
                    s.channel = Some(Channel::Json);
                    s.use_tmux = false;
                    s
                },
                session(
                    "stale-tmux",
                    Some("p1-wt-feat"),
                    SessionType::Agent,
                    LifecycleState::WaitingForHuman,
                    STALE_TS,
                ),
                {
                    let mut s = session(
                        "stale-pty",
                        Some("p1-wt-feat"),
                        SessionType::Agent,
                        LifecycleState::WaitingForHuman,
                        STALE_TS,
                    );
                    s.use_tmux = false;
                    s
                },
            ],
        )],
    )])
    .await;
    let broadcaster = Broadcaster::new(64);
    let mut rx = broadcaster.subscribe();
    // Empty registry: the Rich Chat row is not loaded, so it takes the
    // stored-row path. The poller is never started (no tmux server).
    let registry = Arc::new(vst_agents::json_agent_registry::JsonAgentRegistry::<
        vst_agents::json_agent_session::JsonAgentSession,
    >::new());
    let lifecycle = Arc::new(LifecyclePollerHandle::new(
        store.clone(),
        broadcaster.clone(),
    ));
    let demoter = Arc::new(DaemonStaleDemoter::new(
        store.clone(),
        broadcaster,
        registry,
        lifecycle,
    ));
    let sweeper = StaleSweeperHandle::new(store.clone(), demoter);

    assert_eq!(sweeper.run_once().await, 2);

    for id in ["stale-json", "stale-tmux"] {
        let (state, reason, _) = stored(&store, id).await;
        assert_eq!(state, LifecycleState::Idle, "{id}");
        assert_eq!(reason.as_deref(), Some("stale"), "{id}");
    }
    let (state, _, _) = stored(&store, "stale-pty").await;
    assert_eq!(
        state,
        LifecycleState::WaitingForHuman,
        "stale-pty untouched"
    );

    let mut broadcast = Vec::new();
    while let Ok(ServerEvent::SessionState {
        session_id, state, ..
    }) = rx.try_recv()
    {
        broadcast.push((session_id, state));
    }
    broadcast.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        broadcast,
        vec![
            ("stale-json".to_string(), LifecycleState::Idle),
            ("stale-tmux".to_string(), LifecycleState::Idle),
        ]
    );

    assert_eq!(sweeper.run_once().await, 0);
}

// ---- 4.T2 (live Rich Chat) ------------------------------------------------

/// A registered live Rich Chat session takes the live path
/// (`JsonAgentSession::demote_stale`), not the unloaded store-row one.
#[tokio::test]
async fn daemon_demoter_demotes_a_live_rich_chat_session() {
    let dir = tempfile::tempdir().expect("tempdir");
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store = StoreHandle::open(dir.path().join("test.db")).expect("store");
    let session_rec = {
        let mut s = session(
            "live-json",
            None,
            SessionType::Agent,
            LifecycleState::WaitingForHuman,
            STALE_TS,
        );
        s.channel = Some(Channel::Json);
        s.use_tmux = false;
        // A direct session is never the worktree main (DB CHECK).
        s.is_main = false;
        s
    };
    let mut project = project("p1", vec![]);
    project.direct_sessions.push(session_rec.clone());
    store
        .add_project(project.clone())
        .await
        .expect("add project");

    let broadcaster = Broadcaster::new(64);
    let mut rx = broadcaster.subscribe();
    let registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
    let live = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(project),
        worktree: None,
        session: session_rec.clone(),
        plugin: Arc::new(NoopPlugin),
        daemon_port: 0,
        cli: NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle: store.clone(),
        broadcaster: broadcaster.clone(),
    });
    registry.set(session_rec.id.clone(), Arc::new(live));
    let lifecycle = Arc::new(LifecyclePollerHandle::new(
        store.clone(),
        broadcaster.clone(),
    ));
    let demoter = Arc::new(DaemonStaleDemoter::new(
        store.clone(),
        broadcaster,
        registry,
        lifecycle,
    ));
    let sweeper = StaleSweeperHandle::new(store.clone(), demoter);

    assert_eq!(sweeper.run_once().await, 1);
    let (state, reason, _) = stored(&store, "live-json").await;
    assert_eq!(state, LifecycleState::Idle);
    assert_eq!(reason.as_deref(), Some("stale"));

    let mut events = Vec::new();
    while let Ok(ServerEvent::SessionState {
        session_id, state, ..
    }) = rx.try_recv()
    {
        events.push((session_id, state));
    }
    assert_eq!(
        events,
        vec![("live-json".to_string(), LifecycleState::Idle)]
    );

    assert_eq!(sweeper.run_once().await, 0);
}

// ---- scale / sleep ---------------------------------------------------------

/// Wraps a demoter; the first call parks until released (in-flight probe).
struct GateFirst {
    inner: CasDemoter,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    first: std::sync::atomic::AtomicBool,
}

impl StaleDemoter for GateFirst {
    fn demote<'a>(
        &'a self,
        project_id: &'a str,
        session: &'a SessionRecord,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            if !self.first.swap(true, Ordering::SeqCst) {
                self.entered.notify_one();
                self.release.notified().await;
            }
            self.inner.demote(project_id, session).await
        })
    }
}

#[tokio::test]
async fn three_hundred_stale_sessions_are_each_demoted_exactly_once() {
    const N: usize = 300;
    let sessions = |range: std::ops::Range<usize>, wt: &str| {
        range
            .map(|i| {
                session(
                    &format!("s{i:03}"),
                    Some(wt),
                    SessionType::Agent,
                    LifecycleState::WaitingForHuman,
                    STALE_TS,
                )
            })
            .collect::<Vec<_>>()
    };
    let (_dir, store) = store_with(vec![project(
        "p1",
        vec![
            ("a", sessions(0..100, "p1-wt-a")),
            ("b", sessions(100..N, "p1-wt-b")),
        ],
    )])
    .await;
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let demoter = Arc::new(GateFirst {
        inner: CasDemoter {
            store: store.clone(),
            broadcaster: Broadcaster::new(1024),
            calls: Mutex::new(Vec::new()),
        },
        entered: entered.clone(),
        release: release.clone(),
        first: std::sync::atomic::AtomicBool::new(false),
    });
    let sweeper = Arc::new(StaleSweeperHandle::new(store.clone(), demoter.clone()));

    let first = {
        let sweeper = sweeper.clone();
        tokio::spawn(async move { sweeper.run_once().await })
    };
    entered.notified().await;
    // The in-flight guard holds mid-sweep: an overlapping run does nothing.
    assert_eq!(sweeper.run_once().await, 0);
    release.notify_one();
    assert_eq!(first.await.unwrap(), N);

    let mut calls = demoter.inner.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), N, "one demote call per session");
    calls.sort();
    calls.dedup();
    assert_eq!(calls.len(), N, "no session demoted twice");
    for id in &calls {
        assert_eq!(stored(&store, id).await.0, LifecycleState::Idle);
    }

    // Nothing is eligible any more; the guard was released after the run.
    assert_eq!(sweeper.run_once().await, 0);
    assert_eq!(demoter.inner.calls.lock().unwrap().len(), N);

    // The boot log line stays bounded: count apart, at most LOGGED_ID_CAP ids.
    let ids: Vec<String> = calls;
    assert_eq!(logged_ids(&ids).len(), LOGGED_ID_CAP);
    assert_eq!(logged_ids(&ids[..3]).len(), 3);
}

/// Counts sweeps; never applies, so the session stays eligible every time.
struct CountingDemoter(AtomicUsize);

impl StaleDemoter for CountingDemoter {
    fn demote<'a>(
        &'a self,
        _project_id: &'a str,
        _session: &'a SessionRecord,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            self.0.fetch_add(1, Ordering::SeqCst);
            false
        })
    }
}

#[tokio::test(start_paused = true)]
async fn a_long_pause_runs_one_catch_up_sweep_not_a_burst() {
    let (_dir, store) = store_with(vec![project(
        "p1",
        vec![(
            "feat",
            vec![session(
                "stale-agent",
                Some("p1-wt-feat"),
                SessionType::Agent,
                LifecycleState::WaitingForHuman,
                STALE_TS,
            )],
        )],
    )])
    .await;
    let demoter = Arc::new(CountingDemoter(AtomicUsize::new(0)));
    let handle = Arc::new(StaleSweeperHandle::new(store, demoter.clone())).start();
    let sweeps = || demoter.0.load(Ordering::SeqCst);
    let settle = || async {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    };

    settle().await;
    assert_eq!(sweeps(), 1, "boot run");

    // Simulated laptop sleep: 3 h is 18 missed 10-minute ticks.
    tokio::time::advance(std::time::Duration::from_secs(3 * 3600)).await;
    settle().await;
    assert_eq!(sweeps(), 2, "one catch-up sweep, not 18");

    // The cadence resumes afterwards.
    tokio::time::advance(SWEEP_INTERVAL).await;
    settle().await;
    assert_eq!(sweeps(), 3);
    handle.abort();
}
