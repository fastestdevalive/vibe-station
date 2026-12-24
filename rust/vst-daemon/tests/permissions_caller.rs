//! Caller clamping and effective-level send checks for agent permissions.
//!
//! - Every route that starts an agent clamps the child to the CALLING agent's
//!   level: `POST /projects/create` (startAgent) and `POST /sessions/:id/start`
//!   (draft start, direct and new-worktree arms). A cursor-mode child cannot
//!   Ask, so an Ask caller asking for Auto-approve is refused with 409
//!   `PERMISSION_ASK_UNSUPPORTED` before any side effect, and no agent spawns.
//! - `check_agent_send_permission` compares the target's EFFECTIVE running
//!   level (launched level for Terminal, can't-ask aware for Rich Chat), not
//!   its stored setting.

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
use vst_agents::json_agent_session::JsonAgentSession;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_app, BuildServerOptions};
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::shared::Mode;
use vst_types::{
    Channel, CliId, DraftConfig, DraftEntryPoint, LifecycleState, PermissionChoice,
    PermissionLevel, ProjectRecord, SessionLifecycle, SessionRecord, SessionType, WorktreeChoice,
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
    let mode = |id: &str, cli: CliId| Mode {
        id: id.to_string(),
        name: id.to_string(),
        cli,
        context: "test".to_string(),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        model: None,
        icon: None,
    };
    let modes = vec![
        mode("claude-mode", CliId::Claude),
        mode("cursor-mode", CliId::Cursor),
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

struct Fixture {
    _tmp: tempfile::TempDir,
    _home: vst_agents::home::HomeGuard,
    store: StoreHandle,
    app: axum::Router,
}

/// One project with: an Ask agent (`caller-ask`),
/// two drafts that would start a cursor-mode (can't-ask) agent, and Terminal /
/// Rich Chat send targets.
async fn fixture() -> Fixture {
    let tmp = tempdir().unwrap();
    let home = with_home(tmp.path().to_path_buf());
    setup_temp_modes(tmp.path());

    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    for args in [
        vec!["init", "-b", "main"],
        vec!["config", "user.email", "test@example.com"],
        vec!["config", "user.name", "Test"],
    ] {
        std::process::Command::new("git")
            .args(&args)
            .current_dir(&repo_dir)
            .output()
            .unwrap();
    }
    std::fs::write(repo_dir.join("README.md"), "hi\n").unwrap();
    for args in [vec!["add", "."], vec!["commit", "-m", "init"]] {
        std::process::Command::new("git")
            .args(&args)
            .current_dir(&repo_dir)
            .output()
            .unwrap();
    }

    let store = StoreHandle::open(&tmp.path().join("test.db")).unwrap();

    let direct = |id: &str, mode: &str, tmux: bool| {
        let mut s = make_session(id, None, false, mode);
        if tmux {
            s.use_tmux = true;
            s.channel = Some(Channel::Tmux);
            s.tmux_name = format!("vst-{id}");
        }
        s
    };
    let draft = |id: &str, config: DraftConfig| {
        let mode = config.mode_id.clone().unwrap();
        let mut s = direct(id, &mode, false);
        s.lifecycle.state = LifecycleState::Drafting;
        s.draft_prompt = Some("do the thing".to_string());
        s.draft_config = Some(config);
        s
    };
    let draft_config = |entry_point, worktree_new: bool| DraftConfig {
        entry_point,
        vibe_id: None,
        mode_id: Some("cursor-mode".to_string()),
        cli: None,
        dir: None,
        model: None,
        channel: Some(Channel::Json),
        channel_explicit: None,
        worktree_choice: worktree_new.then_some(WorktreeChoice::New),
        existing_worktree_id: None,
        branch: worktree_new.then(|| "feat/clamp".to_string()),
        base_branch: worktree_new.then(|| "main".to_string()),
        use_tmux: None,
        account_id: None,
        space_id: None,
        use_worktree: Some(worktree_new),
        // The human's draft asks for Auto-approve.
        permission_choice: Some(PermissionChoice::AutoApprove),
    };

    let sessions = vec![
        direct("caller-ask", "claude-mode", false),
        // Terminal targets: the stored setting and the launched level differ.
        direct("tmux-stored-ask-running-auto", "claude-mode", true),
        direct("tmux-stored-auto-running-ask", "claude-mode", true),
        // Rich Chat target that inherits Ask but whose harness can't ask.
        direct("json-inherits-ask-cant-ask", "cursor-mode", false),
        draft("draft-direct", draft_config(DraftEntryPoint::Direct, false)),
        // A draft whose harness CAN ask: the Ask caller's clamp succeeds.
        draft("draft-claude", {
            let mut c = draft_config(DraftEntryPoint::Direct, false);
            c.mode_id = Some("claude-mode".to_string());
            c
        }),
        // A plain shell, and a Rich Chat agent that really runs Auto-approve.
        {
            let mut shell = direct("plain-shell", "claude-mode", true);
            shell.r#type = SessionType::Terminal;
            shell.mode_id = None;
            shell
        },
        direct("target-auto", "claude-mode", false),
        // Explicit Ask on a harness that can't ask: a relaunch must be refused.
        direct("tmux-cursor-ask", "cursor-mode", true),
        // Explicit Ask on a mode that was deleted: its harness is unknown.
        direct("tmux-deleted-mode-ask", "deleted-mode", true),
        draft(
            "draft-new-worktree",
            draft_config(DraftEntryPoint::Worktree, true),
        ),
    ];
    let proj = ProjectRecord {
        id: "proj-1".to_string(),
        absolute_path: repo_dir.to_string_lossy().to_string(),
        prefix: "vs".to_string(),
        is_git: true,
        default_branch: Some("main".to_string()),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        hidden: None,
        direct_sessions: sessions,
        direct_session_seq: Some(10),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(proj).await.unwrap();

    let vibe_dir = tmp.path().join("vibe-1");
    std::fs::create_dir_all(&vibe_dir).unwrap();
    let mut vibe_ask = direct("vibe-ask-chat", "claude-mode", false);
    vibe_ask.home = vst_types::HomeId::Vibe("vibe-1".to_string());
    let mut vibe_cursor_ask = direct("vibe-cursor-ask", "cursor-mode", true);
    vibe_cursor_ask.home = vst_types::HomeId::Vibe("vibe-1".to_string());
    store
        .add_vibe(vst_types::VibeRecord {
            id: "vibe-1".to_string(),
            name: "Vibe 1".to_string(),
            icon: "sparkles".to_string(),
            folder: vibe_dir.to_string_lossy().to_string(),
            default_cli: CliId::Claude,
            default_mode_id: Some("claude-mode".to_string()),
            default_model: None,
            pinned_at: None,
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
            last_activity_at: None,
            chats: vec![vibe_ask, vibe_cursor_ask],
        })
        .await
        .unwrap();
    store
        .set_session_permission_choice("vibe-ask-chat", PermissionChoice::Ask)
        .await
        .unwrap();
    store
        .set_session_permission_choice("vibe-cursor-ask", PermissionChoice::Ask)
        .await
        .unwrap();

    store
        .set_session_permission_choice("caller-ask", PermissionChoice::Ask)
        .await
        .unwrap();
    store
        .set_session_permission_choice("tmux-cursor-ask", PermissionChoice::Ask)
        .await
        .unwrap();
    store
        .set_session_permission_choice("tmux-deleted-mode-ask", PermissionChoice::Ask)
        .await
        .unwrap();
    store
        .set_session_permission_choice("target-auto", PermissionChoice::AutoApprove)
        .await
        .unwrap();
    store
        .set_session_permission_choice("tmux-stored-ask-running-auto", PermissionChoice::Ask)
        .await
        .unwrap();
    store
        .set_launched_permission_level("tmux-stored-ask-running-auto", PermissionLevel::AutoApprove)
        .await
        .unwrap();
    store
        .set_session_permission_choice(
            "tmux-stored-auto-running-ask",
            PermissionChoice::AutoApprove,
        )
        .await
        .unwrap();
    store
        .set_launched_permission_level("tmux-stored-auto-running-ask", PermissionLevel::Ask)
        .await
        .unwrap();

    let json_registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
    let app = build_app(make_opts(tmp.path(), store.clone(), json_registry));
    Fixture {
        _tmp: tmp,
        _home: home,
        store,
        app,
    }
}

fn start_body() -> serde_json::Value {
    serde_json::json!({
        "draftPrompt": "do the thing",
        "draftConfig": {},
        "skipAutoTurn": true
    })
}

/// `POST /sessions/:id/start` with the draft's own config as the body.
async fn start_draft(
    f: &Fixture,
    id: &str,
    caller: Option<&str>,
) -> (StatusCode, serde_json::Value) {
    let (_, session) = f
        .store
        .find_session(id)
        .await
        .expect("draft session exists");
    let config = serde_json::to_value(session.draft_config.expect("draft config")).unwrap();
    let mut body = start_body();
    body["draftConfig"] = config;
    send_req(
        &f.app,
        Method::POST,
        &format!("/api/sessions/{id}/start"),
        caller,
        Some(body),
    )
    .await
}

#[tokio::test]
async fn project_create_start_agent_is_clamped_to_an_ask_caller() {
    let f = fixture().await;
    let dir = f._tmp.path().join("projects-out");
    std::fs::create_dir_all(&dir).unwrap();
    let body = serde_json::json!({
        "name": "clamped-app",
        "dir": dir.to_string_lossy(),
        // The request itself says Auto-approve; the Ask caller clamps it to Ask,
        // and cursor-mode cannot Ask.
        "startAgent": { "modeId": "cursor-mode", "permissionChoice": "auto_approve" }
    });
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/projects/create",
        Some("caller-ask"),
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED");
    assert!(
        !dir.join("clamped-app").exists(),
        "a refused launch must leave no project behind"
    );
}

#[tokio::test]
async fn draft_start_direct_is_clamped_to_an_ask_caller() {
    let f = fixture().await;
    let (status, resp) = start_draft(&f, "draft-direct", Some("caller-ask")).await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED");
}

#[tokio::test]
async fn draft_start_new_worktree_is_clamped_to_an_ask_caller() {
    let f = fixture().await;
    let (status, resp) = start_draft(&f, "draft-new-worktree", Some("caller-ask")).await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED");
    let (_, wts) = send_req(
        &f.app,
        Method::GET,
        "/api/worktrees?project=proj-1",
        None,
        None,
    )
    .await;
    assert_eq!(wts.as_array().map(Vec::len), Some(0), "no worktree created");
}

async fn send_as(f: &Fixture, caller: &str, target: &str) -> (StatusCode, serde_json::Value) {
    send_req(
        &f.app,
        Method::POST,
        &format!("/api/sessions/{target}/send"),
        Some(caller),
        Some(serde_json::json!({ "data": "hello", "sendEnter": true })),
    )
    .await
}

#[tokio::test]
async fn ask_caller_cannot_send_to_a_terminal_target_launched_on_auto() {
    // Stored Ask, but it was launched on Auto-approve and runs there until a
    // restart: the stored setting must not be what the check trusts.
    let f = fixture().await;
    let (status, resp) = send_as(&f, "caller-ask", "tmux-stored-ask-running-auto").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");
}

#[tokio::test]
async fn ask_caller_can_send_to_a_terminal_target_launched_on_ask() {
    // Stored Auto, but it really runs on Ask: nothing to refuse.
    let f = fixture().await;
    let (status, resp) = send_as(&f, "caller-ask", "tmux-stored-auto-running-ask").await;
    assert_ne!(status, StatusCode::FORBIDDEN, "{resp}");
}

#[tokio::test]
async fn ask_caller_cannot_send_to_a_rich_chat_target_that_cant_ask() {
    // Inherits Ask (global Ask), but cursor can't ask, so it runs Auto-approve.
    let f = fixture().await;
    f.store
        .set_global_permission_level(PermissionLevel::Ask)
        .await
        .unwrap();
    let (status, resp) = send_as(&f, "caller-ask", "json-inherits-ask-cant-ask").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");
}

#[tokio::test]
async fn ask_caller_send_to_an_unlaunched_terminal_target_fails_closed() {
    // No launched level on record (unknown): treated as Auto-approve.
    let f = fixture().await;
    f.store
        .clear_launched_permission_level("tmux-stored-auto-running-ask")
        .await
        .unwrap();
    let (status, resp) = send_as(&f, "caller-ask", "tmux-stored-auto-running-ask").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");
}

#[tokio::test]
async fn ask_caller_cannot_send_to_a_plain_terminal() {
    // A plain shell has no harness: pasted input just runs. Even when the
    // global setting is Ask, it counts as Auto-approve as a send target.
    let f = fixture().await;
    f.store
        .set_global_permission_level(PermissionLevel::Ask)
        .await
        .unwrap();
    let (status, resp) = send_as(&f, "caller-ask", "plain-shell").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");
}

#[tokio::test]
async fn ask_caller_cannot_reset_an_agent_running_auto() {
    // `POST /sessions/:id/reset` can deliver a prompt and relaunches the target
    // under its own (Auto) choice: same rule as send, checked before teardown.
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions/target-auto/reset",
        Some("caller-ask"),
        Some(serde_json::json!({ "prompt": "do something else" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");
    let (_, target) = f.store.find_session("target-auto").await.unwrap();
    assert!(
        target.archived_at.is_none(),
        "a refused reset changes nothing"
    );
}

#[tokio::test]
async fn ask_caller_cannot_schedule_or_release_messages_for_an_agent_running_auto() {
    let f = fixture().await;
    let routes = [
        (
            "/api/sessions/target-auto/schedule",
            serde_json::json!({ "message": "later", "fireAt": "2999-01-01T00:00:00Z" }),
        ),
        (
            "/api/sessions/target-auto/schedule/m1/send-now",
            serde_json::json!({}),
        ),
        (
            "/api/sessions/target-auto/schedule/m1/retry",
            serde_json::json!({}),
        ),
    ];
    for (uri, body) in routes {
        let (status, resp) = send_req(
            &f.app,
            Method::POST,
            uri,
            Some("caller-ask"),
            Some(body.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {resp}");
        assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER", "{uri}");
    }
    // A human (no caller header) is unaffected: it gets to the route's own 404.
    let (status, _) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions/target-auto/schedule/m1/send-now",
        None,
        Some(serde_json::json!({})),
    )
    .await;
    assert_ne!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn ask_caller_cannot_rewrite_the_queue_of_an_agent_running_auto() {
    let f = fixture().await;
    for (uri, body) in [
        (
            "/api/sessions/target-auto/chat/queue/t1/edit",
            serde_json::json!({}),
        ),
        (
            "/api/sessions/target-auto/chat/queue/t1/resubmit",
            serde_json::json!({ "edited": true, "message": "new text" }),
        ),
        (
            "/api/sessions/target-auto/chat/queue/t1/promote",
            serde_json::json!({}),
        ),
    ] {
        let (status, resp) =
            send_req(&f.app, Method::POST, uri, Some("caller-ask"), Some(body)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {resp}");
        assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER", "{uri}");
    }
}

#[tokio::test]
async fn ask_caller_start_of_a_supported_draft_persists_ask() {
    // The clamp's success path: the draft asked for Auto-approve, the Ask caller
    // makes the child's own setting Ask, and the harness can honour it.
    let f = fixture().await;
    let (status, resp) = start_draft(&f, "draft-claude", Some("caller-ask")).await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    assert_eq!(
        f.store
            .get_session_permission_choice("draft-claude")
            .await
            .unwrap(),
        PermissionChoice::Ask
    );
}

#[tokio::test]
async fn terminal_restart_and_resume_refuse_an_ask_the_harness_cannot_honour() {
    // Both relaunch paths answer 409 PERMISSION_ASK_UNSUPPORTED (not a 500), and
    // the restart route says so before it kills anything.
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions/tmux-cursor-ask/permissions/restart",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED");
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions/tmux-cursor-ask/resume",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED");
}

#[tokio::test]
async fn ask_caller_cannot_reset_a_terminal_target_into_auto() {
    // Launched on Ask (so the send check passes) but stored Auto-approve: reset
    // copies the stored choice onto the replacement, which would run Auto.
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions/tmux-stored-auto-running-ask/reset",
        Some("caller-ask"),
        Some(serde_json::json!({ "prompt": "do something else" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");
    let (_, target) = f
        .store
        .find_session("tmux-stored-auto-running-ask")
        .await
        .unwrap();
    assert!(
        target.archived_at.is_none(),
        "a refused reset changes nothing"
    );
}

#[tokio::test]
async fn ask_caller_cannot_use_the_remaining_input_routes_on_an_agent_running_auto() {
    let f = fixture().await;
    let delivery = |session: &str| {
        serde_json::json!({
            "terminalDeliveryId": "d1",
            "sessionId": session,
            "commentIds": [],
            "message": "run this",
        })
    };
    let routes = [
        ("/api/sessions/target-auto/handoff", serde_json::json!({})),
        (
            "/api/sessions/target-auto/chat/promote-notice",
            serde_json::json!({}),
        ),
        (
            "/api/sessions/target-auto/schedule/m1/edit",
            serde_json::json!({ "fireAt": "2999-01-01T00:00:00Z" }),
        ),
        (
            "/api/worktrees/wt-1/terminal-deliveries",
            delivery("target-auto"),
        ),
        (
            "/api/projects/proj-1/terminal-deliveries",
            delivery("target-auto"),
        ),
    ];
    for (uri, body) in routes {
        let (status, resp) =
            send_req(&f.app, Method::POST, uri, Some("caller-ask"), Some(body)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {resp}");
        assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER", "{uri}");
    }
}

#[tokio::test]
async fn deleted_mode_explicit_ask_is_refused_with_a_message_before_teardown() {
    let f = fixture().await;
    for uri in [
        "/api/sessions/tmux-deleted-mode-ask/permissions/restart",
        "/api/sessions/tmux-deleted-mode-ask/resume",
    ] {
        let (status, resp) = send_req(&f.app, Method::POST, uri, None, None).await;
        assert_eq!(status, StatusCode::CONFLICT, "{uri}: {resp}");
        assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED", "{uri}");
        assert_eq!(
            resp["error"], "This agent's mode was deleted. Set this agent to Auto-approve.",
            "{uri}"
        );
    }
}

#[tokio::test]
async fn ask_caller_clamps_vibe_chat_create() {
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions",
        Some("caller-ask"),
        Some(serde_json::json!({
            "target": "vibe",
            "vibeId": "vibe-1",
            "type": "agent",
            "modeId": "claude-mode",
            "channel": "json",
            "skipAutoTurn": true,
            "permissionChoice": "auto_approve",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    assert_eq!(resp["permissionClamped"], true, "{resp}");
    let created_id = resp["id"].as_str().unwrap();
    assert_eq!(
        f.store
            .get_session_permission_choice(created_id)
            .await
            .unwrap(),
        PermissionChoice::Ask
    );

    // Can't-ask Vibe chat from an Ask caller is refused before creating anything.
    let before = f.store.get_vibe("vibe-1").await.unwrap().chats.len();
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions",
        Some("caller-ask"),
        Some(serde_json::json!({
            "target": "vibe",
            "vibeId": "vibe-1",
            "type": "agent",
            "modeId": "cursor-mode",
            "channel": "json",
            "skipAutoTurn": true,
            "permissionChoice": "auto_approve",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED");
    assert_eq!(
        f.store.get_vibe("vibe-1").await.unwrap().chats.len(),
        before
    );
}

#[tokio::test]
async fn reset_vibe_chat_keeps_ask_choice() {
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::POST,
        "/api/sessions/vibe-ask-chat/reset",
        None,
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    let new_id = resp["newSessionId"].as_str().unwrap();
    assert_eq!(
        f.store.get_session_permission_choice(new_id).await.unwrap(),
        PermissionChoice::Ask
    );
}

#[tokio::test]
async fn ask_caller_cannot_patch_mode_on_auto_target() {
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::PATCH,
        "/api/sessions/target-auto/mode",
        Some("caller-ask"),
        Some(serde_json::json!({ "modeId": "claude-mode" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");
}

#[tokio::test]
async fn vibe_channel_switch_refuses_ask_unsupported() {
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::PATCH,
        "/api/sessions/vibe-cursor-ask/channel",
        None,
        Some(serde_json::json!({ "channel": "json" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_ASK_UNSUPPORTED");
}

#[tokio::test]
async fn ask_caller_cannot_attach_child_to_auto_parent() {
    let f = fixture().await;
    let (status, resp) = send_req(
        &f.app,
        Method::PATCH,
        "/api/sessions/json-inherits-ask-cant-ask/parent",
        Some("caller-ask"),
        Some(serde_json::json!({ "parentSessionId": "target-auto" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["code"], "PERMISSION_AGENT_CALLER");

    let (status, resp) = send_req(
        &f.app,
        Method::PATCH,
        "/api/sessions/json-inherits-ask-cant-ask/parent",
        Some("caller-ask"),
        Some(serde_json::json!({ "parentSessionId": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp}");
}
