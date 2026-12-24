//! In-process HTTP + WS journey for `POST /api/sessions/:id/undone` and guarded tmux/ACP send-to-done.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use serde_json::json;
use tower::ServiceExt;
use vst_agents::home::with_home;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_app, BuildServerOptions};
use vst_git::paths::Paths;
use vst_proc::tmux::Tmux;
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::{Channel, HomeId, LifecycleState, SessionLifecycle};

use common::journey::{make_project, make_session, make_vibe, JourneyEnv};

#[tokio::test]
async fn undone_json_journey() {
    let mut env = JourneyEnv::new();
    let proj_dir = env.home.join("proj");
    let vibe_dir = env.home.join("vibe");
    std::fs::create_dir_all(&proj_dir).unwrap();
    std::fs::create_dir_all(&vibe_dir).unwrap();

    let mut s_proj = make_session("s-json", HomeId::Project("p1".into()), None);
    s_proj.lifecycle.state = LifecycleState::Done;
    let mut s_work = make_session("s-work", HomeId::Project("p1".into()), None);
    s_work.lifecycle.state = LifecycleState::Working;

    let mut proj = make_project("p1", &proj_dir, false);
    proj.direct_sessions = vec![s_proj, s_work];
    env.store.add_project(proj).await.unwrap();

    let mut s_vibe = make_session("s-vibe", HomeId::Vibe("v1".into()), None);
    s_vibe.lifecycle.state = LifecycleState::Done;
    env.store
        .add_vibe(make_vibe("v1", &vibe_dir, vec![s_vibe]))
        .await
        .unwrap();

    // 1. Non-done session -> not_done.
    let (status, err) = env
        .post_json("/api/sessions/s-work/undone", json!({}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"], "not_done");

    // 2. Done json project session -> waiting_for_human(ready) + SessionState event.
    let (status, res) = env
        .post_json("/api/sessions/s-json/undone", json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(res["ok"], true);
    assert_eq!(res["session"]["state"], "waiting_for_human");
    let (_, stored) = env.store.find_session("s-json").await.unwrap();
    assert_eq!(stored.lifecycle.state, LifecycleState::WaitingForHuman);
    assert_eq!(stored.lifecycle.reason.as_deref(), Some("ready"));
    assert!(env.json_registry.get("s-json").is_none());
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionState {
                session_id,
                state: LifecycleState::WaitingForHuman,
                reason: Some(r),
            } if session_id == "s-json" && r == "ready"
        )
    })
    .await;

    // 3. Done json vibe-home chat -> waiting_for_human(ready).
    let (status, vres) = env
        .post_json("/api/sessions/s-vibe/undone", json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(vres["session"]["state"], "waiting_for_human");
    let (_, vstored) = env.store.find_session("s-vibe").await.unwrap();
    assert_eq!(vstored.lifecycle.state, LifecycleState::WaitingForHuman);
    assert_eq!(vstored.lifecycle.reason.as_deref(), Some("ready"));
    assert!(env.json_registry.get("s-vibe").is_none());
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionState {
                session_id,
                state: LifecycleState::WaitingForHuman,
                reason: Some(r),
            } if session_id == "s-vibe" && r == "ready"
        )
    })
    .await;
}

/// Restores this process's `PATH` on drop (also on a failed assert), so the
/// stub dir never leaks into another test in the same binary.
struct PathGuard(Option<std::ffi::OsString>);

impl PathGuard {
    fn prepend(dir: &std::path::Path) -> Self {
        let old = std::env::var_os("PATH");
        let mut paths = vec![dir.to_path_buf()];
        paths.extend(old.iter().flat_map(std::env::split_paths));
        std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
        Self(old)
    }
}

impl Drop for PathGuard {
    fn drop(&mut self) {
        match self.0.take() {
            Some(old) => std::env::set_var("PATH", old),
            None => std::env::remove_var("PATH"),
        }
    }
}

struct TmuxGuard {
    socket: String,
}

impl Drop for TmuxGuard {
    fn drop(&mut self) {
        Tmux::with_socket(&self.socket).kill_server();
    }
}

fn install_stub_claude(home_dir: &std::path::Path) {
    let bin = home_dir.join(".vibe-station").join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let script = bin.join("claude");
    std::fs::write(
        &script,
        "#!/bin/sh\nprintf '\\342\\235\\257 '\nwhile IFS= read -r line; do echo \"GOT:$line\"; done\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[tokio::test]
async fn undone_tmux_and_send_to_done() {
    if !vst_testkit::native_daemon_tests_enabled("undone_tmux_and_send_to_done") {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().to_path_buf();
    let _guard = with_home(home.clone());
    std::fs::create_dir_all(home.join(".vibe-station")).unwrap();
    install_stub_claude(&home);
    // tmux takes a new pane's PATH from the CLIENT (this process), not from
    // `-e PATH=`; without this the pane runs the machine's own `claude`, or none.
    let _path = PathGuard::prepend(&home.join(".vibe-station/bin"));

    let proj_dir = home.join("proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    let store = StoreHandle::open(home.join("test.db")).unwrap();

    let mut s_undone = make_session("s-tmux-u", HomeId::Project("p1".into()), None);
    s_undone.channel = Some(Channel::Tmux);
    s_undone.use_tmux = true;
    s_undone.lifecycle = SessionLifecycle {
        state: LifecycleState::Done,
        reason: None,
        last_transition_at: "2026-01-01T00:00:00.000Z".into(),
    };
    let mut s_send = make_session("s-tmux-s", HomeId::Project("p1".into()), None);
    s_send.channel = Some(Channel::Tmux);
    s_send.use_tmux = true;
    s_send.lifecycle = SessionLifecycle {
        state: LifecycleState::Done,
        reason: None,
        last_transition_at: "2026-01-01T00:00:00.000Z".into(),
    };
    let undone_tmux = s_undone.tmux_name.clone();
    let send_tmux = s_send.tmux_name.clone();

    let mut proj = make_project("p1", &proj_dir, false);
    proj.direct_sessions = vec![s_undone, s_send];
    store.add_project(proj).await.unwrap();

    let socket = format!("vst-undone-{}", std::process::id());
    let _tmux_guard = TmuxGuard {
        socket: socket.clone(),
    };
    let tmux = Tmux::with_socket(&socket);
    let router = build_app(BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: true,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store: store.clone(),
        broadcaster: Broadcaster::new(64),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: tmux.clone(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths: Paths::with_home(home.clone()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(&home),
    });

    let resp = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/s-tmux-u/undone")
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    let (parts, b) = resp.into_parts();
    let b = axum::body::to_bytes(b, 100_000).await.unwrap();
    assert_eq!(
        parts.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&b)
    );
    assert!(tmux.has_session(&undone_tmux));
    let (_, u_stored) = store.find_session("s-tmux-u").await.unwrap();
    assert_eq!(u_stored.lifecycle.state, LifecycleState::Working);

    let resp2 = router
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/sessions/s-tmux-s/send")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::to_vec(&json!({ "data": "ping", "sendEnter": true })).unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp2.status(), StatusCode::OK);
    assert!(tmux.has_session(&send_tmux));
    let (_, stored) = store.find_session("s-tmux-s").await.unwrap();
    assert_eq!(stored.lifecycle.state, LifecycleState::Working);
    let delivered = tokio::time::timeout(Duration::from_secs(2), async {
        let mut tick = tokio::time::interval(Duration::from_millis(25));
        loop {
            tick.tick().await;
            if let Ok(screen) = tmux.capture_screen(&send_tmux) {
                if screen.contains("GOT:ping") {
                    return true;
                }
            }
        }
    })
    .await
    .expect("timed out waiting for GOT:ping in tmux pane");
    assert!(delivered);
}

#[tokio::test]
async fn send_to_done_json() {
    if !vst_testkit::native_daemon_tests_enabled("send_to_done_json") {
        return;
    }
    let mut env = JourneyEnv::new();
    let proj_dir = env.home.join("proj");
    std::fs::create_dir_all(&proj_dir).unwrap();

    let mut s1 = make_session("s-chat", HomeId::Project("p1".into()), None);
    s1.lifecycle.state = LifecycleState::Done;
    let mut s2 = make_session("s-send", HomeId::Project("p1".into()), None);
    s2.lifecycle.state = LifecycleState::Done;

    let mut proj = make_project("p1", &proj_dir, false);
    proj.direct_sessions = vec![s1, s2];
    env.store.add_project(proj).await.unwrap();

    let (status, chat_res) = env
        .post_json("/api/sessions/s-chat/chat", json!({ "message": "hello" }))
        .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert!(chat_res["turnId"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(env.json_registry.get("s-chat").is_some());
    let (_, stored1) = env.store.find_session("s-chat").await.unwrap();
    assert_eq!(stored1.lifecycle.state, LifecycleState::Working);
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionState {
                session_id,
                state: LifecycleState::Working,
                ..
            } if session_id == "s-chat"
        )
    })
    .await;

    let (status, _) = env
        .post_json(
            "/api/sessions/s-send/send",
            json!({ "data": "hello via send", "sendEnter": true }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(env.json_registry.get("s-send").is_some());
    let (_, stored2) = env.store.find_session("s-send").await.unwrap();
    assert_eq!(stored2.lifecycle.state, LifecycleState::Working);
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionState {
                session_id,
                state: LifecycleState::Working,
                ..
            } if session_id == "s-send"
        )
    })
    .await;
}
