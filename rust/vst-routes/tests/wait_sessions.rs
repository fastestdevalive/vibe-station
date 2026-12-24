//! Behavior contract for `GET /sessions/wait` (`SessionRoutes::wait_sessions`).

use std::sync::Arc;
use std::time::Duration;

use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_routes::sessions::{SessionRoutes, WaitRouteError, WaitSessionsParams};
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::{
    Channel, CliId, HomeId, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord,
    SessionType, VibeRecord,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

fn make_session(
    id: &str,
    parent: Option<&str>,
    state: LifecycleState,
    reason: Option<&str>,
    archived: bool,
) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: HomeId::Project("p1".into()),
        is_main: false,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: Some(format!("Session {id}")),
        name_source: None,
        tmux_name: format!("vst-{id}"),
        use_tmux: false,
        channel: Some(Channel::Pty),
        lifecycle: SessionLifecycle {
            state,
            reason: reason.map(str::to_string),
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
        archived_at: archived.then(|| "2026-01-02T00:00:00.000Z".into()),
        handoff_summary: None,
        carry_over: None,
        parent_session_id: parent.map(str::to_string),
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

fn make_project(sessions: Vec<SessionRecord>) -> ProjectRecord {
    ProjectRecord {
        id: "p1".into(),
        absolute_path: "/repos/p1".into(),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: sessions,
        direct_session_seq: Some(10),
        worktrees: vec![],
        next_worktree_num: None,
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    }
}

fn make_routes(store: StoreHandle, broadcaster: Broadcaster) -> SessionRoutes {
    SessionRoutes {
        store: store.clone(),
        broadcaster,
        json_registry: Arc::new(JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: vst_proc::test_support::isolated_tmux(),
        daemon_port: 3999,
        json_unsupported: Arc::new(|_| None),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: Default::default(),
        handoff_timeout: Duration::from_secs(120),
        reset_cancels: Default::default(),
        terminal_delivery: vst_routes::terminal_delivery::build_terminal_delivery(
            store,
            Broadcaster::new(16),
            Arc::new(vst_proc::test_support::isolated_tmux()),
            None,
        ),
        accounts: None,
    }
}

async fn seed() -> (tempfile::TempDir, StoreHandle, Broadcaster, SessionRoutes) {
    let tmp = tempdir().unwrap();
    let store = StoreHandle::open(tmp.path().join("vibe-station.db")).unwrap();
    store
        .add_project(make_project(vec![
            make_session(
                "child-waiting",
                Some("parent-1"),
                LifecycleState::WaitingForHuman,
                None,
                false,
            ),
            make_session(
                "child-done",
                Some("parent-1"),
                LifecycleState::Done,
                None,
                false,
            ),
            make_session(
                "child-exited",
                Some("parent-1"),
                LifecycleState::Exited,
                None,
                false,
            ),
            make_session(
                "child-working",
                Some("parent-1"),
                LifecycleState::Working,
                None,
                false,
            ),
            make_session(
                "child-ready",
                Some("parent-1"),
                LifecycleState::WaitingForHuman,
                Some("ready"),
                false,
            ),
            make_session(
                "child-archived",
                Some("parent-1"),
                LifecycleState::Done,
                None,
                true,
            ),
        ]))
        .await
        .unwrap();
    let broadcaster = Broadcaster::new(64);
    let routes = make_routes(store.clone(), broadcaster.clone());
    (tmp, store, broadcaster, routes)
}

async fn wait_for_subscriber(routes: &SessionRoutes) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while routes.broadcaster.receiver_count() == 0 {
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .expect("waiter should subscribe");
}

#[tokio::test]
async fn validation_and_not_found() {
    let (_tmp, _store, _b, routes) = seed().await;

    let err = routes
        .wait_sessions(WaitSessionsParams::default())
        .await
        .unwrap_err();
    assert!(matches!(err, WaitRouteError::BadRequest(_)));

    let err = routes
        .wait_sessions(WaitSessionsParams {
            ids: vec!["does-not-exist".into()],
            timeout_secs: Some(1),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(matches!(err, WaitRouteError::NotFound(_)));

    let err = routes
        .wait_sessions(WaitSessionsParams {
            parent_id: Some("no-such-parent".into()),
            timeout_secs: Some(1),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(matches!(err, WaitRouteError::NotFound(_)));
}

#[tokio::test]
async fn returns_immediately_for_already_terminal_targets() {
    let (_tmp, _store, _b, routes) = seed().await;

    for (id, expected) in [
        ("child-waiting", "waiting_for_human"),
        ("child-done", "done"),
        ("child-exited", "exited"),
    ] {
        let res = routes
            .wait_sessions(WaitSessionsParams {
                ids: vec![id.into()],
                timeout_secs: Some(5),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(!res.timed_out);
        assert_eq!(res.matched.len(), 1);
        assert_eq!(res.matched[0].id, id);
        assert_eq!(res.matched[0].state, expected);
        assert_eq!(
            res.matched[0].name.as_deref(),
            Some(&*format!("Session {id}"))
        );
    }

    // `all` returns every already-terminal target together.
    let res = routes
        .wait_sessions(WaitSessionsParams {
            ids: vec!["child-done".into(), "child-exited".into()],
            all: true,
            timeout_secs: Some(5),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!res.timed_out);
    assert_eq!(res.matched.len(), 2);

    // Parent resolution: includes already-terminal children, excludes archived
    // children, and ignores the silent `ready` waiting_for_human placeholder.
    let res = routes
        .wait_sessions(WaitSessionsParams {
            parent_id: Some("parent-1".into()),
            timeout_secs: Some(5),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!res.timed_out);
    let ids: std::collections::HashSet<&str> = res.matched.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        ["child-waiting", "child-done", "child-exited"]
            .into_iter()
            .collect()
    );
    assert!(!ids.contains("child-ready"));
    assert!(!ids.contains("child-archived"));
    assert!(!ids.contains("child-working"));
}

#[tokio::test]
async fn wakes_on_session_state_and_ignores_silent_reasons_except_approval() {
    let (_tmp, _store, broadcaster, routes) = seed().await;
    let params = WaitSessionsParams {
        ids: vec!["child-working".into()],
        timeout_secs: Some(5),
        ..Default::default()
    };
    let task = tokio::spawn({
        let routes = routes.clone();
        async move { routes.wait_sessions(params).await }
    });
    wait_for_subscriber(&routes).await;

    // Silent `ready` transition is ignored.
    broadcaster.send(ServerEvent::SessionState {
        session_id: "child-working".into(),
        state: LifecycleState::WaitingForHuman,
        reason: Some("ready".into()),
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!task.is_finished(), "silent reason must not match");

    // Approval IS a real pause and matches.
    broadcaster.send(ServerEvent::SessionState {
        session_id: "child-working".into(),
        state: LifecycleState::WaitingForHuman,
        reason: Some("approval".into()),
    });
    let res = tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .expect("wait should finish")
        .unwrap()
        .unwrap();
    assert!(!res.timed_out);
    assert_eq!(res.matched.len(), 1);
    assert_eq!(res.matched[0].id, "child-working");
    assert_eq!(res.matched[0].state, "waiting_for_human");
}

#[tokio::test]
async fn all_waits_for_every_target_then_returns_when_last_matches() {
    let (_tmp, _store, broadcaster, routes) = seed().await;
    let params = WaitSessionsParams {
        ids: vec!["child-working".into(), "child-done".into()],
        all: true,
        timeout_secs: Some(5),
        ..Default::default()
    };
    let task = tokio::spawn({
        let routes = routes.clone();
        async move { routes.wait_sessions(params).await }
    });
    wait_for_subscriber(&routes).await;

    // `child-done` is already terminal in the store, so only `child-working`
    // is outstanding; it does not finish until that one matches.
    broadcaster.send(ServerEvent::SessionState {
        session_id: "child-working".into(),
        state: LifecycleState::Working,
        reason: None,
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!task.is_finished());

    broadcaster.send(ServerEvent::SessionState {
        session_id: "child-working".into(),
        state: LifecycleState::Exited,
        reason: None,
    });
    let res = tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .expect("wait should finish")
        .unwrap()
        .unwrap();
    assert!(!res.timed_out);
    assert_eq!(res.matched.len(), 2);
    let states: std::collections::HashMap<&str, &str> = res
        .matched
        .iter()
        .map(|m| (m.id.as_str(), m.state.as_str()))
        .collect();
    assert_eq!(states.get("child-working"), Some(&"exited"));
    assert_eq!(states.get("child-done"), Some(&"done"));
}

#[tokio::test]
async fn reports_session_deleted() {
    let (_tmp, _store, broadcaster, routes) = seed().await;
    let params = WaitSessionsParams {
        ids: vec!["child-working".into()],
        timeout_secs: Some(5),
        ..Default::default()
    };
    let task = tokio::spawn({
        let routes = routes.clone();
        async move { routes.wait_sessions(params).await }
    });
    wait_for_subscriber(&routes).await;

    broadcaster.send(ServerEvent::SessionDeleted {
        session_id: "child-working".into(),
    });
    let res = tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .expect("wait should finish")
        .unwrap()
        .unwrap();
    assert!(!res.timed_out);
    assert_eq!(res.matched.len(), 1);
    assert_eq!(res.matched[0].id, "child-working");
    assert_eq!(res.matched[0].state, "deleted");
    assert!(res.matched[0].output_tail.is_empty());
}

#[tokio::test(start_paused = true)]
async fn times_out_with_partial_matches() {
    let (_tmp, _store, _b, routes) = seed().await;
    let res = routes
        .wait_sessions(WaitSessionsParams {
            ids: vec!["child-done".into(), "child-working".into()],
            all: true,
            timeout_secs: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(res.timed_out, "unmatched target makes it time out");
    assert_eq!(res.matched.len(), 1);
    assert_eq!(res.matched[0].id, "child-done");
    assert_eq!(res.matched[0].state, "done");
}

#[tokio::test(start_paused = true)]
async fn clamps_timeout_to_at_least_one_second() {
    let (_tmp, _store, _b, routes) = seed().await;
    let started = tokio::time::Instant::now();
    // timeout_secs = 0 clamps to 1 (never an instant timeout).
    let res = routes
        .wait_sessions(WaitSessionsParams {
            ids: vec!["child-working".into()],
            timeout_secs: Some(0),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(res.timed_out);
    assert!(
        tokio::time::Instant::now().saturating_duration_since(started) >= Duration::from_secs(1),
        "timeout must clamp to >= 1s"
    );
}

#[tokio::test]
async fn parent_resolution_includes_vibe_chats() {
    let (_tmp, store, _b, routes) = seed().await;
    let mut chat = make_session(
        "vibe-child",
        Some("vibe-parent"),
        LifecycleState::Done,
        None,
        false,
    );
    chat.home = HomeId::Vibe("v1".into());
    store
        .add_vibe(VibeRecord {
            id: "v1".into(),
            name: "Scout".into(),
            icon: "bot".into(),
            folder: "/tmp/vibes/v1".into(),
            default_mode_id: None,
            default_cli: CliId::Claude,
            default_model: None,
            pinned_at: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            last_activity_at: None,
            chats: vec![chat],
        })
        .await
        .unwrap();

    let res = routes
        .wait_sessions(WaitSessionsParams {
            parent_id: Some("vibe-parent".into()),
            timeout_secs: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(res.matched.len(), 1);
    assert_eq!(res.matched[0].id, "vibe-child");
}
