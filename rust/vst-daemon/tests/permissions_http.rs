//! End-to-end HTTP journey for agent permissions.
//!
//! Covers:
//! - Fresh/old DB resolves to AutoApprove
//! - Agent caller (`X-Vst-Session`) gets 403 on answering a card and on loosening the session's level (worktree and global-settings 403s are in `permissions_caller.rs`)
//! - Human answers `allow_kind`, second answer gets 409 `PERMISSION_ALREADY_ANSWERED`
//! - A revoke (`DELETE .../allowed/:kind`) survives a stale `save_project`
//! - A worktree's Ask survives a rename
//! - An agent on Ask stays on Ask after Start fresh (`POST /sessions/:id/reset`)
//! - A can't-ask worktree create (`409 PERMISSION_ASK_UNSUPPORTED`) leaves no worktree
//! - Ask caller clamps child creation (`permissionClamped: true`) and is blocked from sending to AutoApprove target

use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use tempfile::tempdir;
use tower::ServiceExt;

use vst_agents::home::with_home;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::permissions::{BrokerOption, BrokerOptionKind, BrokerRequest, HandleResult};
use vst_agents::registry::resolve_plugin;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_app, BuildServerOptions};
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::shared::{Mode, Worktree};
use vst_types::{
    Channel, CliId, LifecycleState, NormalizedEventProvider, PermissionChoice, PermissionLevel,
    ProjectRecord, SessionLifecycle, SessionPermissions, SessionRecord, SessionType, ToolKind,
    WorktreeRecord,
};

fn make_opts(
    tmp: &Path,
    store: StoreHandle,
    json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
) -> BuildServerOptions {
    let broadcaster = Broadcaster::new(32);
    let paths = Paths::with_home(tmp.to_path_buf());
    BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: true,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store,
        broadcaster,
        json_registry,
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths,
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(tmp),
    }
}

fn setup_temp_modes(home_path: &Path) {
    let vst_dir = home_path.join(".vibe-station");
    std::fs::create_dir_all(&vst_dir).unwrap();
    let modes = vec![
        Mode {
            id: "claude-mode".to_string(),
            name: "Claude".to_string(),
            cli: CliId::Claude,
            context: "test".to_string(),
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
            model: Some("sonnet".to_string()),
            icon: None,
        },
        Mode {
            id: "cursor-mode".to_string(),
            name: "Cursor".to_string(),
            cli: CliId::Cursor,
            context: "test".to_string(),
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
            model: None,
            icon: None,
        },
    ];
    std::fs::write(
        vst_dir.join("modes.json"),
        serde_json::to_string(&modes).unwrap(),
    )
    .unwrap();
}

fn make_session(
    id: &str,
    worktree_id: Option<&str>,
    is_main: bool,
    mode_id: &str,
) -> SessionRecord {
    SessionRecord {
        id: id.to_string(),
        worktree_id: worktree_id.map(str::to_string),
        home: vst_types::HomeId::Project("proj-1".to_string()),
        is_main,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: Some(mode_id.to_string()),
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("__direct__-{id}"),
        use_tmux: false,
        channel: Some(Channel::Json),
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        initial_prompt: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".to_string(),
        },
        pinned_at: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        draft_prompt: None,
        draft_config: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
    }
}

async fn send_req(
    app: &axum::Router,
    method: Method,
    uri: &str,
    caller: Option<&str>,
    body: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(c) = caller {
        builder = builder.header("x-vst-session", c);
    }
    let req = if let Some(b) = body {
        builder
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&b).unwrap()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, json)
}

#[tokio::test]
async fn permissions_http_journey() {
    let tmp = tempdir().unwrap();
    let _guard = with_home(tmp.path().to_path_buf());
    setup_temp_modes(tmp.path());

    // Initialize a real git repo for the project so worktree pre-validation reaches permissions.
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    std::process::Command::new("git")
        .args(["init", "-b", "main"])
        .current_dir(&repo_dir)
        .output()
        .unwrap();
    std::process::Command::new("git")
        .args(["config", "user.email", "test@example.com"])
        .current_dir(&repo_dir)
        .output()
        .unwrap();
    std::process::Command::new("git")
        .args(["config", "user.name", "Test"])
        .current_dir(&repo_dir)
        .output()
        .unwrap();
    std::fs::write(repo_dir.join("README.md"), "hi\n").unwrap();
    std::process::Command::new("git")
        .args(["add", "."])
        .current_dir(&repo_dir)
        .output()
        .unwrap();
    std::process::Command::new("git")
        .args(["commit", "-m", "init"])
        .current_dir(&repo_dir)
        .output()
        .unwrap();

    let db_path = tmp.path().join("test.db");
    let store = StoreHandle::open(&db_path).unwrap();

    let ask_session = make_session("sess-ask", Some("wt-1"), true, "claude-mode");
    let auto_session = make_session("sess-auto", None, false, "claude-mode");
    let wt = WorktreeRecord {
        id: "wt-1".to_string(),
        name: Some("wt-one".to_string()),
        name_source: None,
        branch: "feat/one".to_string(),
        branch_is_placeholder: None,
        base_branch: "main".to_string(),
        base_sha: "abc".to_string(),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: Some(0),
        agent_seq: Some(1),
        lsp_enabled: None,
        sessions: vec![ask_session.clone()],
        open_files: vec![],
    };
    let proj = ProjectRecord {
        id: "proj-1".to_string(),
        absolute_path: repo_dir.to_string_lossy().to_string(),
        prefix: "vs".to_string(),
        is_git: true,
        default_branch: Some("main".to_string()),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        hidden: None,
        direct_sessions: vec![auto_session.clone()],
        direct_session_seq: Some(1),
        worktrees: vec![wt],
        next_worktree_num: Some(2),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(proj.clone()).await.unwrap();

    let json_registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
    let json_session = Arc::new(JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(proj.clone()),
        worktree: Some(proj.worktrees[0].clone()),
        session: ask_session.clone(),
        plugin: Arc::from(resolve_plugin(CliId::Claude)),
        daemon_port: 0,
        cli: NormalizedEventProvider::Claude,
        model: Some("sonnet".to_string()),
        mode_id: Some("claude-mode".to_string()),
        mode_name: Some("Claude".to_string()),
        store_handle: store.clone(),
        broadcaster: Broadcaster::new(16),
    }));
    json_registry.set(ask_session.id.clone(), Arc::clone(&json_session));

    let app = build_app(make_opts(tmp.path(), store.clone(), json_registry.clone()));

    // 1. Old DB resolves to AutoApprove
    let (status, body) = send_req(
        &app,
        Method::GET,
        "/api/sessions/sess-ask/permissions",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let perms: SessionPermissions = serde_json::from_value(body).unwrap();
    assert_eq!(perms.effective.level, PermissionLevel::AutoApprove);

    // 2. Human sets sess-ask to Ask
    let (status, body) = send_req(
        &app,
        Method::PATCH,
        "/api/sessions/sess-ask/permissions",
        None,
        Some(serde_json::json!({ "permissionChoice": "ask" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let perms: SessionPermissions = serde_json::from_value(body).unwrap();
    assert_eq!(perms.effective.level, PermissionLevel::Ask);
    let rev1 = perms.rev;

    // 3. Inject a pending request via broker test seam
    let HandleResult::Pending { request_id, rx } = json_session
        .permission_broker()
        .register(BrokerRequest {
            tool_call_id: "tc-1".to_string(),
            kind: Some(ToolKind::Execute),
            title: "cargo test".to_string(),
            preview: None,
            options: vec![
                BrokerOption {
                    option_id: "allow-once".to_string(),
                    kind: BrokerOptionKind::AllowOnce,
                },
                BrokerOption {
                    option_id: "reject".to_string(),
                    kind: BrokerOptionKind::RejectOnce,
                },
            ],
        })
        .await
    else {
        panic!("expected Pending request in Ask mode");
    };

    // 4. Agent caller gets 403 on answer and on loosening
    let (status, _) = send_req(
        &app,
        Method::POST,
        &format!("/api/sessions/sess-ask/permissions/requests/{request_id}/answer"),
        Some("sess-ask"),
        Some(serde_json::json!({ "choice": "allow_once" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_req(
        &app,
        Method::PATCH,
        "/api/sessions/sess-ask/permissions",
        Some("sess-ask"),
        Some(serde_json::json!({ "permissionChoice": "auto_approve" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 5. Human answers with allow_kind; second answer gets 409 PERMISSION_ALREADY_ANSWERED
    let (status, body) = send_req(
        &app,
        Method::POST,
        &format!("/api/sessions/sess-ask/permissions/requests/{request_id}/answer"),
        None,
        Some(serde_json::json!({ "choice": "allow_kind" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let perms: SessionPermissions = serde_json::from_value(body).unwrap();
    assert!(perms.rev > rev1);
    assert!(perms.pending.is_empty());
    assert_eq!(perms.allowed_kinds, vec![ToolKind::Execute]);
    let _ = rx.await;

    let (status, body) = send_req(
        &app,
        Method::POST,
        &format!("/api/sessions/sess-ask/permissions/requests/{request_id}/answer"),
        None,
        Some(serde_json::json!({ "choice": "allow_once" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "PERMISSION_ALREADY_ANSWERED");

    // 6. Revoke survives a stale project save
    let stale_proj = store.get_project("proj-1").await.unwrap();
    let (status, body) = send_req(
        &app,
        Method::DELETE,
        "/api/sessions/sess-ask/permissions/allowed/execute",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let perms: SessionPermissions = serde_json::from_value(body).unwrap();
    assert!(perms.allowed_kinds.is_empty());

    store
        .mutate_project("proj-1", move |_| Ok(stale_proj.clone()))
        .await
        .unwrap();
    let (status, body) = send_req(
        &app,
        Method::GET,
        "/api/sessions/sess-ask/permissions",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let perms: SessionPermissions = serde_json::from_value(body).unwrap();
    assert!(perms.allowed_kinds.is_empty());

    // 7. Worktree Ask survives a rename
    let (status, _) = send_req(
        &app,
        Method::PATCH,
        "/api/worktrees/wt-1/permissions",
        None,
        Some(serde_json::json!({ "permissionChoice": "ask" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_req(
        &app,
        Method::PATCH,
        "/api/worktrees/wt-1/rename",
        None,
        Some(serde_json::json!({ "name": "renamed-wt" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = send_req(
        &app,
        Method::GET,
        "/api/worktrees?project=proj-1",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let wts: Vec<Worktree> = serde_json::from_value(body).unwrap();
    assert_eq!(wts[0].permission_choice, PermissionChoice::Ask);

    // 8. Start fresh preserves Ask on the new session
    let (status, body) = send_req(
        &app,
        Method::POST,
        "/api/sessions/sess-ask/reset",
        None,
        Some(serde_json::json!({ "carryOver": "none" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let new_id = body["newSessionId"].as_str().unwrap().to_string();
    let (status, body) = send_req(
        &app,
        Method::GET,
        &format!("/api/sessions/{new_id}/permissions"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let perms: SessionPermissions = serde_json::from_value(body).unwrap();
    assert_eq!(perms.effective.level, PermissionLevel::Ask);

    // 9. Can't-ask worktree create leaves no worktree
    let (status, body) = send_req(
        &app,
        Method::POST,
        "/api/worktrees",
        None,
        Some(serde_json::json!({
            "projectId": "proj-1",
            "modeId": "cursor-mode",
            "channel": "json",
            "permissionChoice": "ask",
            "branch": "feat/cant-ask"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "PERMISSION_ASK_UNSUPPORTED");
    let (_, wts_body) = send_req(
        &app,
        Method::GET,
        "/api/worktrees?project=proj-1",
        None,
        None,
    )
    .await;
    let wts_after: Vec<Worktree> = serde_json::from_value(wts_body).unwrap();
    assert_eq!(wts_after.len(), 1);

    // 10. Ask caller clamps child creation and is blocked from sending to AutoApprove target
    let (status, body) = send_req(
        &app,
        Method::POST,
        "/api/sessions",
        Some(&new_id),
        Some(serde_json::json!({
            "target": "direct",
            "projectId": "proj-1",
            "type": "agent",
            "modeId": "claude-mode",
            "channel": "json",
            "permissionChoice": "auto_approve",
            "skipAutoTurn": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["permissionClamped"], true);

    let (status, body) = send_req(
        &app,
        Method::POST,
        "/api/sessions/sess-auto/chat",
        Some(&new_id),
        Some(serde_json::json!({ "message": "bypass ask" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "PERMISSION_AGENT_CALLER");
}
