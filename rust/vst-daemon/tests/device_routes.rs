//! `/api/devices` and `/ws/device` against the scripted devices.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::HeaderValue;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::{connect_async, MaybeTlsStream};

use futures::{SinkExt, StreamExt};

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_routes::auth::{mint_token, AuthState};
use vst_store::StoreHandle;
use vst_types::domain::{ProjectRecord, TokenScope};
use vst_types::events::Broadcaster;

use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, BuildServerOptions};
use vst_devices::android::AndroidOptions;
use vst_devices::{DeviceService, ServiceConfig};
use vst_types::devices::DeviceHolder;

fn make_opts(tmp: &std::path::Path, auth_state: Option<AuthState>) -> BuildServerOptions {
    let db_path = tmp.join("test.db");
    let store = StoreHandle::open(&db_path).unwrap();
    let broadcaster = Broadcaster::new(16);
    let json_registry = Arc::new(JsonAgentRegistry::<JsonAgentSession>::new());
    let paths = Paths::with_home(tmp.to_path_buf());
    BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state,
        no_auth: false,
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
        limits: vst_harness_limits::LimitsHandle::inert(
            vst_types::events::Broadcaster::new(16),
            "test".to_string(),
        ),
        update: vst_daemon::update::UpdateService::for_tests(tmp),
    }
}

/// A daemon on an ephemeral port with the scripted devices: its `host:port`
/// and store.
async fn serve(tmp: &std::path::Path, auth_state: AuthState) -> (String, StoreHandle) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let devices = DeviceService::new(ServiceConfig {
        data_dir: tmp.to_path_buf(),
        fake: true,
        machine: Arc::new(|| "test".into()),
        android: AndroidOptions::default(),
    });
    let opts = make_opts(tmp, Some(auth_state));
    let store = opts.store.clone();
    let state = build_state(opts).with_devices(devices);
    let router = router_from_state(state);
    tokio::spawn(async move {
        axum::serve(listener, router.into_make_service())
            .await
            .unwrap();
    });
    (addr.to_string(), store)
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// `GET /ws/device` for the live fake simulator, as a tunnel (remote) peer.
async fn open(host: &str, token: &str) -> Socket {
    let url = format!("ws://{host}/ws/device?id=sim:FAKE-IPHONE&token={token}");
    let mut req = url.into_client_request().unwrap();
    req.headers_mut()
        .insert("cf-connecting-ip", HeaderValue::from_static("1.2.3.4"));
    connect_async(req).await.unwrap().0
}

async fn next(ws: &mut Socket) -> Message {
    tokio::time::timeout(Duration::from_secs(10), ws.next())
        .await
        .expect("a message")
        .expect("open socket")
        .expect("readable")
}

fn close_code(message: &Message) -> Option<u16> {
    match message {
        Message::Close(Some(CloseFrame { code, .. })) => Some(u16::from(*code)),
        _ => None,
    }
}

#[tokio::test]
async fn missing_or_bad_token_is_closed_with_4401_before_any_video() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, _store) = serve(tmp.path(), AuthState::new("super-secret-token", 0)).await;
    for token in ["", "garbage.token"] {
        let mut ws = open(&host, token).await;
        assert_eq!(close_code(&next(&mut ws).await), Some(4401));
    }
}

#[tokio::test]
async fn viewer_gets_state_config_and_video_until_revoked() {
    let tmp = tempfile::tempdir().unwrap();
    let auth = AuthState::new("super-secret-token", 0);
    let (host, _store) = serve(tmp.path(), auth.clone()).await;
    let token = mint_token(TokenScope::Browser, &auth, None);
    let mut ws = open(&host, &token).await;

    // State arrives at once, video only after the viewer says it is visible.
    assert!(matches!(next(&mut ws).await, Message::Text(t) if t.contains(r#""type":"state""#)));
    assert!(
        tokio::time::timeout(Duration::from_millis(300), ws.next())
            .await
            .is_err(),
        "no video before visible"
    );
    ws.send(Message::Text(r#"{"type":"visible","visible":true}"#.into()))
        .await
        .unwrap();

    let mut config = false;
    let key_frame = loop {
        match next(&mut ws).await {
            Message::Text(t) if t.contains(r#""type":"config""#) => config = true,
            Message::Binary(b) => break b,
            Message::Text(_) | Message::Ping(_) => {}
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(config, "config comes before video");
    assert_eq!(key_frame[0], 1, "the first frame is a key frame");

    // Input on a live socket is accepted.
    ws.send(Message::Text(
        r#"{"type":"touch","phase":"down","x":0.5,"y":0.5}"#.into(),
    ))
    .await
    .unwrap();

    // A refused input is told apart from a video error.
    ws.send(Message::Text(
        r#"{"type":"input","action":{"type":"openLink","url":"nope"}}"#.into(),
    ))
    .await
    .unwrap();
    loop {
        if let Message::Text(t) = next(&mut ws).await {
            if t.contains(r#""type":"error""#) {
                assert!(t.contains(r#""code":"input_invalid""#), "{t}");
                break;
            }
        }
    }

    // Signing that browser out closes the video socket too.
    let client = reqwest::Client::new();
    let desktop = mint_token(TokenScope::Tauri, &auth, None);
    let response = client
        .post(format!("http://{host}/api/auth/revoke-browser"))
        .bearer_auth(desktop)
        .header("x-vst-csrf", "1")
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success(), "{}", response.status());
    let code = loop {
        let message = next(&mut ws).await;
        if matches!(message, Message::Close(_)) {
            break close_code(&message);
        }
    };
    assert_eq!(code, Some(4401));
}

#[tokio::test]
async fn rest_routes_list_and_refuse_agents() {
    let tmp = tempfile::tempdir().unwrap();
    let auth = AuthState::new("super-secret-token", 0);
    let (host, _store) = serve(tmp.path(), auth.clone()).await;
    let token = mint_token(TokenScope::Tauri, &auth, None);
    let client = reqwest::Client::new();
    let url = |path: &str| format!("http://{host}/api{path}");

    let list: serde_json::Value = client
        .get(url("/devices"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list["devices"].as_array().map(Vec::len), Some(4));

    let shot = client
        .get(url("/devices/sim:FAKE-IPHONE/screenshot"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(shot.headers()["content-type"], "image/png");
    let tree: serde_json::Value = client
        .get(url("/devices/sim:FAKE-IPHONE/ui"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tree["elements"][2]["id"], "row#2");

    let unknown_agent = client
        .post(url("/devices/avd:Fake_Pixel/start"))
        .bearer_auth(&token)
        .header("x-vst-session", "nobody")
        .header("x-vst-csrf", "1")
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_agent.status(), 403);

    let post = |path: &str| {
        client
            .post(url(path))
            .bearer_auth(&token)
            .header("x-vst-csrf", "1")
            .json(&serde_json::json!({}))
            .send()
    };
    let taken = post("/devices/sim:FAKE-IPHONE/take").await.unwrap();
    let taken: serde_json::Value = taken.json().await.unwrap();
    assert_eq!(taken["holder"]["by"], "user");
    let nobody = post("/devices/sim:FAKE-IPHONE/hand-back").await.unwrap();
    assert_eq!(nobody.status(), 409);
    // The user needs no permission to take a phone; agents do (see the service tests).
    let phone = post("/devices/phone:FAKE1/take").await.unwrap();
    assert_eq!(phone.status(), 200);
}

#[tokio::test]
async fn a_deleted_session_lets_go_of_its_device() {
    let tmp = tempfile::tempdir().unwrap();
    let devices = DeviceService::new(ServiceConfig {
        data_dir: tmp.path().to_path_buf(),
        fake: true,
        machine: Arc::new(|| "test".into()),
        android: AndroidOptions::default(),
    });
    let opts = make_opts(tmp.path(), None);
    let broadcaster = opts.broadcaster.clone();
    let _state = build_state(opts).with_devices(devices.clone());
    let mut changes = devices.subscribe();

    devices
        .take("sim:FAKE-IPHONE", Some("a"))
        .await
        .expect("claim");
    broadcaster.send(vst_types::events::ServerEvent::SessionDeleted {
        session_id: "a".into(),
    });
    let released = async {
        while devices
            .device("sim:FAKE-IPHONE")
            .is_some_and(|d| d.holder.is_some())
        {
            changes.changed().await.unwrap();
        }
    };
    tokio::time::timeout(Duration::from_secs(5), released)
        .await
        .expect("released");
}

#[tokio::test]
async fn a_saved_screenshot_lands_in_artifacts() {
    let tmp = tempfile::tempdir().unwrap();
    let auth = AuthState::new("super-secret-token", 0);
    let (host, store) = serve(tmp.path(), auth.clone()).await;
    let token = mint_token(TokenScope::Tauri, &auth, None);
    let project = ProjectRecord {
        id: "p-1".into(),
        absolute_path: tmp.path().join("repo").to_string_lossy().into_owned(),
        prefix: "p1".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(project).await.unwrap();
    let client = reqwest::Client::new();
    let save = |scope: &str| {
        client
            .post(format!(
                "http://{host}/api/devices/sim:FAKE-IPHONE/screenshot"
            ))
            .bearer_auth(&token)
            .header("x-vst-csrf", "1")
            .json(&serde_json::json!({"scopeKind": "project", "scopeId": scope}))
            .send()
    };

    assert_eq!(save("nope").await.unwrap().status(), 404);
    let response = save("p-1").await.unwrap();
    assert_eq!(response.status(), 200);
    let body: serde_json::Value = response.json().await.unwrap();
    let path = std::path::PathBuf::from(body["path"].as_str().expect("path"));
    assert!(path
        .to_string_lossy()
        .contains("device-captures/project/p-1/"));
    assert!(std::fs::read(&path).unwrap().starts_with(b"\x89PNG"));
    let listed: serde_json::Value = client
        .get(format!("http://{host}/api/projects/p-1/artifacts"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(listed.to_string().contains(body["path"].as_str().unwrap()));
}

/// The real order of a reset: the old turn ends, then the replacement is named.
#[tokio::test]
async fn a_reset_moves_the_hold_though_the_old_turn_ends_first() {
    use vst_types::events::ServerEvent;
    let tmp = tempfile::tempdir().unwrap();
    let devices = DeviceService::new(ServiceConfig {
        data_dir: tmp.path().to_path_buf(),
        fake: true,
        machine: Arc::new(|| "test".into()),
        android: AndroidOptions::default(),
    });
    let opts = make_opts(tmp.path(), None);
    let broadcaster = opts.broadcaster.clone();
    let state = build_state(opts).with_devices(devices.clone());
    let resets = state.session_routes.reset_cancels.clone();
    let turn_end = |id: &str| ServerEvent::SessionActivity {
        session_id: id.into(),
        last_activity_at: "2026-01-01T00:00:00Z".into(),
        last_line: None,
        last_tool: None,
        last_turn_ended_at: Some("2026-01-01T00:00:00Z".into()),
    };
    let holder = || devices.device("sim:FAKE-IPHONE").and_then(|d| d.holder);
    let held_by = |id: &str| matches!(holder(), Some(DeviceHolder::Agent { session_id, .. }) if session_id == id);
    let mut changes = devices.subscribe();

    devices
        .take("sim:FAKE-IPHONE", Some("a"))
        .await
        .expect("claim");
    let _flag = resets.register("a").expect("reset");
    broadcaster.send(turn_end("a"));
    broadcaster.send(ServerEvent::SessionUpdated {
        session_id: "a".into(),
        superseded_by: Some("b".into()),
        pinned_at: None,
        channel: None,
        name: None,
        archived_at: None,
        sort_order: None,
        pr: None,
        is_main: None,
        parent_session_id: None,
        worktree_id: None,
        draft_prompt: None,
        draft_config: None,
        mode_id: None,
        mode_icon: None,
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !held_by("b") {
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("moved");
    resets.remove("a");

    // A reset that fails: the turn end counts once it is over.
    let _flag = resets.register("b").expect("reset");
    broadcaster.send(turn_end("b"));
    resets.remove("b");
    tokio::time::timeout(Duration::from_secs(5), async {
        while holder().is_some() {
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("released");
}

/// A Terminal agent's short turn is never marked as ended.
#[tokio::test]
async fn an_agent_that_stops_working_loses_its_device_after_a_grace() {
    use vst_types::events::ServerEvent;
    use vst_types::LifecycleState;
    let tmp = tempfile::tempdir().unwrap();
    let devices = DeviceService::new(ServiceConfig {
        data_dir: tmp.path().to_path_buf(),
        fake: true,
        machine: Arc::new(|| "test".into()),
        android: AndroidOptions::default(),
    });
    let opts = make_opts(tmp.path(), None);
    let broadcaster = opts.broadcaster.clone();
    let _state = build_state(opts).with_devices(devices.clone());
    let holder = |id: &str| devices.device(id).and_then(|d| d.holder);
    let mut changes = devices.subscribe();
    devices.start("avd:Fake_Pixel", None).await.expect("start");
    tokio::time::timeout(Duration::from_secs(5), async {
        while devices
            .device("avd:Fake_Pixel")
            .is_none_or(|d| d.status != vst_types::devices::DeviceStatus::Live)
        {
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("live");
    for (device, session) in [("sim:FAKE-IPHONE", "a"), ("avd:Fake_Pixel", "barrier")] {
        devices.take(device, Some(session)).await.expect("claim");
    }

    broadcaster.send(ServerEvent::SessionState {
        session_id: "a".into(),
        state: LifecycleState::WaitingForHuman,
        reason: None,
    });
    // Events are handled in order: once this shows, the one above was.
    broadcaster.send(ServerEvent::SessionDeleted {
        session_id: "barrier".into(),
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while holder("avd:Fake_Pixel").is_some() {
            changes.changed().await.unwrap();
        }
    })
    .await
    .expect("barrier");
    devices.expire();
    assert!(holder("sim:FAKE-IPHONE").is_some(), "held for the grace");

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(11)).await;
    devices.expire();
    assert!(holder("sim:FAKE-IPHONE").is_none());
}
