//! HTTP-level tests for `GET /api/sessions/wait` (route registration +
//! validation/404/200 mapping).

use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use tempfile::tempdir;
use tower::ServiceExt;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_app, BuildServerOptions};
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::{
    Channel, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord, SessionType,
};

fn make_opts(tmp: &std::path::Path, store: StoreHandle) -> BuildServerOptions {
    BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: true,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store,
        broadcaster: Broadcaster::new(64),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths: Paths::with_home(tmp.to_path_buf()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(tmp),
    }
}

fn make_session(id: &str, state: LifecycleState) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: vst_types::HomeId::Project("p1".into()),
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
        parent_session_id: Some("parent-1".into()),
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

async fn seed(store: &StoreHandle) {
    store
        .add_project(ProjectRecord {
            id: "p1".into(),
            absolute_path: "/repos/p1".into(),
            prefix: "vs".into(),
            is_git: true,
            default_branch: Some("main".into()),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            direct_sessions: vec![
                make_session("child-done", LifecycleState::Done),
                make_session("child-working", LifecycleState::Working),
            ],
            direct_session_seq: Some(10),
            worktrees: vec![],
            next_worktree_num: None,
            lsp_enabled: None,
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
            open_files: vec![],
        })
        .await
        .unwrap();
}

async fn get(router: axum::Router, uri: &str) -> (StatusCode, serde_json::Value) {
    let req = Request::builder()
        .uri(uri)
        .method("GET")
        .body(Body::empty())
        .unwrap();
    let resp = router.oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, body)
}

#[tokio::test]
async fn wait_route_validation_not_found_and_matched() {
    let tmp = tempdir().unwrap();
    let store = StoreHandle::open(tmp.path().join("vibe-station.db")).unwrap();
    seed(&store).await;
    let app = build_app(make_opts(tmp.path(), store));

    // Missing ids and parent_id -> 400 JSON.
    let (status, body) = get(app.clone(), "/api/sessions/wait").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body.get("error").is_some());

    // Unknown target -> 404 JSON.
    let (status, body) = get(app.clone(), "/api/sessions/wait?ids=missing").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.get("error").is_some());

    // Already-terminal child -> 200 with camelCase matched fields.
    let (status, body) = get(app.clone(), "/api/sessions/wait?ids=child-done").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["timedOut"], false);
    assert_eq!(body["matched"][0]["id"], "child-done");
    assert_eq!(body["matched"][0]["state"], "done");
    assert_eq!(body["matched"][0]["name"], "Session child-done");
    assert_eq!(body["matched"][0]["outputTail"], "");

    // Parent resolution only returns non-archived children; done child already
    // matches immediately.
    let (status, body) = get(app, "/api/sessions/wait?parent_id=parent-1&timeout_secs=5").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["timedOut"], false);
    assert_eq!(body["matched"].as_array().unwrap().len(), 1);
    assert_eq!(body["matched"][0]["id"], "child-done");
}
