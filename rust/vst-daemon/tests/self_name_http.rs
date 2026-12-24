//! HTTP-level tests for the self-name routes (session + worktree): the `/api`
//! mount, the camelCase success shape, and the coded 4xx taxonomy (`error` +
//! `code` in every error body).
//!
//! Real sqlite store, real router driven with `oneshot`; no TCP port is bound
//! and no daemon is spawned.

use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, BuildServerOptions};
use vst_git::paths::Paths;
use vst_proc::tmux::Tmux;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::{
    LifecycleState, ProjectRecord, SessionLifecycle, SessionNameSource, SessionRecord, SessionType,
    WorktreeRecord,
};

const ISO: &str = "2026-01-01T00:00:00.000Z";

fn session(id: &str, worktree: Option<&str>, name: Option<&str>) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: worktree.map(Into::into),
        home: vst_types::HomeId::Project("p1".into()),
        is_main: worktree.is_some(),
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: name.map(str::to_string),
        name_source: Some(SessionNameSource::Auto),
        tmux_name: format!("{id}-pane"),
        use_tmux: true,
        channel: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: ISO.into(),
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

fn terminal(id: &str) -> SessionRecord {
    let mut s = session(id, None, Some("Terminal"));
    s.r#type = SessionType::Terminal;
    s.name_source = None;
    s
}

fn worktree(id: &str, name: Option<&str>, sessions: Vec<SessionRecord>) -> WorktreeRecord {
    WorktreeRecord {
        name_source: None,
        id: id.into(),
        name: name.map(str::to_string),
        branch: format!("feat-{id}"),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "a".repeat(40),
        created_at: ISO.into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: Some(0),
        agent_seq: Some(1),
        lsp_enabled: None,
        sessions,
        open_files: vec![],
    }
}

/// Project `p1`: worktree `w1` (main session `s1`, name == worktree name),
/// direct session `sd1`, direct terminal `t1`.
struct H {
    _tmp: TempDir,
    router: Router,
    store: StoreHandle,
}

impl H {
    async fn new() -> H {
        let tmp = tempfile::tempdir().unwrap();
        let vst_home = tmp.path().join("home").join(".vibe-station");
        let paths = Paths::with_home(vst_home);
        let proj = tmp.path().join("proj1");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::create_dir_all(paths.worktree_path("p1", "w1")).unwrap();
        let store = StoreHandle::open(tmp.path().join("t.db")).unwrap();
        store
            .add_project(ProjectRecord {
                id: "p1".into(),
                absolute_path: proj.to_string_lossy().to_string(),
                prefix: "vs".into(),
                is_git: false,
                default_branch: None,
                created_at: ISO.into(),
                hidden: None,
                direct_sessions: vec![session("sd1", None, Some("placeholder")), terminal("t1")],
                direct_session_seq: Some(2),
                worktrees: vec![worktree(
                    "w1",
                    Some("Fix draft tab"),
                    vec![session("s1", Some("w1"), Some("Fix draft tab"))],
                )],
                next_worktree_num: Some(2),
                lsp_enabled: None,
                open_files: vec![],
                icon: None,
                icon_placeholder: None,
                pinned_at: None,
            })
            .await
            .unwrap();
        let broadcaster = Broadcaster::new(1024);
        let state = build_state(BuildServerOptions {
            network: NetworkControl::fixed(false),
            port: 0,
            auth_state: None,
            no_auth: true,
            stop_requested: Arc::new(tokio::sync::Notify::new()),
            dist_path: None,
            persist_epoch: None,
            store: store.clone(),
            broadcaster: broadcaster.clone(),
            json_registry: Arc::new(vst_agents::json_agent_registry::JsonAgentRegistry::<
                vst_agents::json_agent_session::JsonAgentSession,
            >::new()),
            tmux: Tmux::with_socket("vst-snh-test"),
            started_at: Instant::now(),
            version: "test".into(),
            update: vst_daemon::update::UpdateService::for_tests(paths.vst_home()),
            paths,
            limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".into()),
        });
        H {
            _tmp: tmp,
            router: router_from_state(state),
            store,
        }
    }

    async fn json(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut req = Request::builder().uri(uri).method(method);
        let body = match body {
            Some(b) => {
                req = req.header("content-type", "application/json");
                Body::from(b.to_string())
            }
            None => Body::empty(),
        };
        let resp = self
            .router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn self_name(&self, id: &str, name: &str) -> (StatusCode, Value) {
        self.json(
            Method::POST,
            &format!("/api/sessions/{id}/self-name"),
            Some(json!({ "name": name })),
        )
        .await
    }
}

#[tokio::test]
async fn applied_returns_camel_case_shape() {
    let h = H::new().await;
    let (st, body) = h.self_name("s1", "Fix tab badge").await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({
            "ok": true,
            "applied": true,
            "name": "Fix tab badge"
        }),
        "reason must be omitted on an applied call"
    );

    let s = h.store.find_session("s1").await.unwrap().1;
    assert_eq!(s.name.as_deref(), Some("Fix tab badge"));
    assert_eq!(s.name_source, Some(SessionNameSource::Agent));
    let wt = h
        .store
        .get_project("p1")
        .await
        .unwrap()
        .worktrees
        .into_iter()
        .find(|w| w.id == "w1")
        .unwrap();
    assert_eq!(
        wt.name.as_deref(),
        Some("Fix draft tab"),
        "a session name never renames the worktree"
    );
}

#[tokio::test]
async fn skip_returns_200_with_reason() {
    let h = H::new().await;
    let (st, _) = h.self_name("s1", "Fix tab badge").await;
    assert_eq!(st, StatusCode::OK);

    let (st, body) = h.self_name("s1", "Another title").await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({
            "ok": true,
            "applied": false,
            "name": "Fix tab badge",
            "reason": "already_named"
        })
    );
}

#[tokio::test]
async fn user_named_skip_shape() {
    let h = H::new().await;
    // Rename via the real route so `name_source` becomes `user`.
    let (st, _) = h
        .json(
            Method::PATCH,
            "/api/sessions/s1/rename",
            Some(json!({ "name": "User chosen" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, body) = h.self_name("s1", "Agent title").await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["applied"], false);
    assert_eq!(body["reason"], "user_named");
    assert_eq!(body["name"], "User chosen");
}

#[tokio::test]
async fn empty_name_400_has_error_and_code() {
    let h = H::new().await;
    for raw in ["", "   ", "\"\"", "!!"] {
        let (st, body) = h.self_name("s1", raw).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{raw:?}: {body}");
        assert_eq!(body["code"], "empty_name", "{raw:?}: {body}");
        assert!(body["error"].is_string(), "{raw:?}: {body}");
    }
}

#[tokio::test]
async fn not_agent_400_has_error_and_code() {
    let h = H::new().await;
    let (st, body) = h.self_name("t1", "Terminal title").await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "not_agent", "{body}");
    assert!(body["error"].is_string(), "{body}");
}

#[tokio::test]
async fn unknown_session_404_has_error_and_code() {
    let h = H::new().await;
    let (st, body) = h.self_name("nope", "Agent title").await;
    assert_eq!(st, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["code"], "not_found", "{body}");
    assert!(body["error"].is_string(), "{body}");
}

#[tokio::test]
async fn direct_session_renames_without_a_worktree() {
    let h = H::new().await;
    let (st, body) = h.self_name("sd1", "Direct title").await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["applied"], true);
    assert_eq!(body["name"], "Direct title");
}

// --- POST /api/worktrees/:id/self-name ---------------------------------------

#[tokio::test]
async fn worktree_self_name_applies_for_the_main_agent() {
    let h = H::new().await;
    let (st, body) = h
        .json(
            Method::POST,
            "/api/worktrees/w1/self-name",
            Some(json!({ "name": "Draft tab polish", "sessionId": "s1" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({ "ok": true, "applied": true, "name": "Draft tab polish" })
    );
    let wt = h
        .store
        .get_project("p1")
        .await
        .unwrap()
        .worktrees
        .into_iter()
        .find(|w| w.id == "w1")
        .unwrap();
    assert_eq!(wt.name.as_deref(), Some("Draft tab polish"));
    assert_eq!(wt.name_source, Some(SessionNameSource::Agent));
}

#[tokio::test]
async fn worktree_self_name_skip_after_user_rename() {
    let h = H::new().await;
    let (st, _) = h
        .json(
            Method::PATCH,
            "/api/worktrees/w1/rename",
            Some(json!({ "name": "Mine" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, body) = h
        .json(
            Method::POST,
            "/api/worktrees/w1/self-name",
            Some(json!({ "name": "Goal", "sessionId": "s1" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({ "ok": true, "applied": false, "name": "Mine", "reason": "user_named" })
    );
}

#[tokio::test]
async fn worktree_self_name_error_codes() {
    let h = H::new().await;
    let post = |wt: &'static str, sid: &'static str, name: &'static str| {
        h.json(
            Method::POST,
            match wt {
                "w1" => "/api/worktrees/w1/self-name",
                _ => "/api/worktrees/nope/self-name",
            },
            Some(json!({ "name": name, "sessionId": sid })),
        )
    };
    let (st, body) = post("w1", "s1", "  ").await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "empty_name");
    let (st, body) = post("w1", "nope", "Goal").await;
    assert_eq!(st, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["code"], "not_found");
    let (st, body) = post("nope", "s1", "Goal").await;
    assert_eq!(st, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["code"], "not_found");
    assert!(body["error"].is_string(), "{body}");
}

#[tokio::test]
async fn mounted_under_api_not_root() {
    let h = H::new().await;
    let (st, body) = h
        .json(
            Method::POST,
            "/sessions/s1/self-name",
            Some(json!({ "name": "Fix tab badge" })),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "root POST is not routed: {body}");
    assert!(body["code"].is_null(), "{body}");

    // The rename did not happen through the root path.
    let s = h.store.find_session("s1").await.unwrap().1;
    assert_eq!(s.name.as_deref(), Some("Fix draft tab"));
}
