//! HTTP-level tests for the `/api/browser/*` routes: opens, commands, screenshots.
//!
//! Real sqlite store, real router driven with `oneshot`; no daemon TCP port is bound.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use base64::Engine;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, BuildServerOptions};
use vst_git::paths::Paths;
use vst_proc::tmux::Tmux;
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKind;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::ws::BrowserFocusUpdate;
use vst_types::{ProjectRecord, WorktreeRecord};
use vst_ws::broadcaster::WsHub;
use vst_ws::connection::{WsConnection, WsSinkHandle};

const ISO: &str = "2026-01-01T00:00:00.000Z";

fn worktree(id: &str) -> WorktreeRecord {
    WorktreeRecord {
        name_source: None,
        id: id.into(),
        name: None,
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
        sessions: vec![],
        open_files: vec![],
    }
}

struct H {
    _tmp: TempDir,
    worktree_dir: std::path::PathBuf,
    project_dir: std::path::PathBuf,
    registry: Arc<vst_browser::BrowserRegistry>,
    router: Router,
    broadcaster: Broadcaster,
    ws_hub: Arc<WsHub>,
}

impl H {
    async fn new() -> H {
        let tmp = tempfile::tempdir().unwrap();
        let vst_home = tmp.path().join("home").join(".vibe-station");
        let paths = Paths::with_home(vst_home);
        let proj = tmp.path().join("proj1");
        std::fs::create_dir_all(&proj).unwrap();
        let worktree_dir = paths.worktree_path("p1", "w1");
        std::fs::create_dir_all(&worktree_dir).unwrap();
        std::fs::write(
            worktree_dir.join("report.html"),
            "<html><body>ok</body></html>",
        )
        .unwrap();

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
                direct_sessions: vec![],
                direct_session_seq: Some(0),
                worktrees: vec![worktree("w1")],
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
            store,
            broadcaster: broadcaster.clone(),
            json_registry: Arc::new(vst_agents::json_agent_registry::JsonAgentRegistry::<
                vst_agents::json_agent_session::JsonAgentSession,
            >::new()),
            tmux: Tmux::with_socket("vst-browser-http-test"),
            started_at: Instant::now(),
            version: "test".into(),
            update: vst_daemon::update::UpdateService::for_tests(paths.vst_home()),
            paths,
            limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".into()),
        });
        let ws_hub = state.ws_hub.clone();
        let registry = state.browser.registry.clone();
        H {
            registry,
            project_dir: proj,
            ws_hub,
            _tmp: tmp,
            worktree_dir,
            router: router_from_state(state),
            broadcaster,
        }
    }

    async fn post_json(&self, uri: &str, body: Value) -> (StatusCode, Value) {
        self.post_from(uri, body, None).await
    }

    async fn post_from(&self, uri: &str, body: Value, origin: Option<&str>) -> (StatusCode, Value) {
        let mut req = Request::builder()
            .uri(uri)
            .method(Method::POST)
            .header("content-type", "application/json");
        if let Some(origin) = origin {
            req = req
                .header("origin", origin)
                .header("host", "127.0.0.1:7421");
        }
        self.send(req.body(Body::from(body.to_string())).unwrap())
            .await
    }

    async fn get_json(&self, uri: &str) -> (StatusCode, Value) {
        self.send(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
    }

    async fn send(&self, req: Request<Body>) -> (StatusCode, Value) {
        let resp = self.router.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
}

async fn next_event(
    rx: &mut tokio::sync::broadcast::Receiver<ServerEvent>,
    wanted: fn(&ServerEvent) -> bool,
) -> ServerEvent {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = rx.recv().await.unwrap();
            if wanted(&event) {
                break event;
            }
        }
    })
    .await
    .expect("timed out waiting for a server event")
}

fn dev_open(url: &str) -> Value {
    json!({
        "kind": "dev", "scopeKind": "worktree", "scopeId": "w1", "url": url, "open": true
    })
}

fn take_w1() -> Value {
    json!({ "scopeKind": "worktree", "scopeId": "w1" })
}

#[tokio::test]
async fn an_open_taken_while_waiting_is_not_queued() {
    let h = H::new().await;
    h.ws_hub
        .register_connection(&WsConnection::new(WsSinkHandle::mock(0)));
    let mut rx = h.broadcaster.subscribe();
    let focused = AtomicBool::new(false);
    let window = async {
        let event = next_event(&mut rx, |e| matches!(e, ServerEvent::BrowserOpen(_))).await;
        let (_, taken) = h.post_json("/api/browser/opens/take", take_w1()).await;
        // Let a create call that does not wait for the focus finish first.
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        let ServerEvent::BrowserOpen(open) = &event else {
            unreachable!("filtered above");
        };
        focused.store(true, Ordering::SeqCst);
        h.registry.update_browser_focus(
            Some("window".into()),
            BrowserFocusUpdate {
                target_id: open.target_id.clone().unwrap(),
                scope_kind: ScopeKind::Worktree,
                scope_id: "w1".into(),
                active: true,
                keepalive: false,
            },
        );
        (event, taken)
    };
    let create = async {
        let response = h
            .post_json(
                "/api/browser/targets",
                dev_open("http://127.0.0.1:3000/app"),
            )
            .await;
        (response, focused.load(Ordering::SeqCst))
    };
    let (((status, body), after_focus), (event, taken)) = tokio::join!(create, window);
    assert!(after_focus, "answered before the page was current");
    let request = serde_json::from_value(json!({
        "scopeKind": "worktree", "scopeId": "w1", "command": { "type": "url" }
    }))
    .unwrap();
    let (_, current) = h.registry.broker().resolve_target(&request).unwrap();
    assert_eq!(body["targetId"], current.as_str());
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body.get("queued"), None, "{body}");

    let ServerEvent::BrowserOpen(open) = event else {
        unreachable!("filtered above");
    };
    assert_eq!(open.scope_kind, ScopeKind::Worktree);
    assert_eq!(open.url.as_deref(), Some("http://127.0.0.1:3000/app"));
    assert_eq!(open.target_id.as_deref(), body["targetId"].as_str());
    assert_eq!(
        taken["opens"][0]["openId"],
        open.open_id.as_str(),
        "{taken}"
    );
}

#[tokio::test]
async fn an_untaken_report_open_is_queued_and_taken_once_without_a_target() {
    let h = H::new().await;
    std::fs::write(h.project_dir.join("plan.html"), "<p>plan</p>").unwrap();
    let body = json!({
        "kind": "report", "scopeKind": "project", "scopeId": "p1",
        "path": "plan.html", "open": true
    });
    let request = Request::builder()
        .uri("/api/browser/targets")
        .method(Method::POST)
        .header("content-type", "application/json")
        .header("x-vst-session", "s-agent")
        .body(Body::from(body.to_string()))
        .unwrap();
    let (status, body) = h.send(request).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["queued"], true);
    assert_eq!(body.get("targetId"), None, "{body}");
    let (_, targets) = h.get_json("/api/browser/targets").await;
    assert_eq!(targets["targets"], json!([]));

    let take = json!({ "scopeKind": "project", "scopeId": "p1" });
    let (_, taken) = h.post_json("/api/browser/opens/take", take.clone()).await;
    assert_eq!(taken["opens"][0]["kind"], "report", "{taken}");
    assert_eq!(taken["opens"][0]["path"], "plan.html", "{taken}");
    assert_eq!(taken["opens"][0]["openedBy"], "s-agent", "{taken}");
    let (_, again) = h.post_json("/api/browser/opens/take", take).await;
    assert_eq!(again["opens"], json!([]));
}

#[tokio::test]
async fn open_warns_only_when_nothing_listens() {
    let h = H::new().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let (_, body) = h.post_json("/api/browser/targets", dev_open(&url)).await;
    assert_eq!(body.get("warning"), None, "{body}");

    // The client end of an open connection: nothing listens on its port, and nothing else can take it.
    let client = tokio::net::TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let port = client.local_addr().unwrap().port();
    let url = format!("http://127.0.0.1:{port}/");
    let (status, body) = h.post_json("/api/browser/targets", dev_open(&url)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["warning"],
        format!("nothing is listening on 127.0.0.1:{port} yet.")
    );
}

#[tokio::test]
async fn a_command_reaches_only_the_window_used_last() {
    let h = H::new().await;
    let subscribers = h.broadcaster.receiver_count();
    let fanout = vst_ws::broadcaster::spawn_event_fanout(h.ws_hub.clone(), h.broadcaster.clone());
    // The fan-out subscribes inside its task.
    while h.broadcaster.receiver_count() == subscribers {
        tokio::task::yield_now().await;
    }
    let (_, body) = h
        .post_json(
            "/api/browser/targets",
            json!({
                "kind": "dev", "scopeKind": "worktree", "scopeId": "w1",
                "url": "http://127.0.0.1:3000/"
            }),
        )
        .await;
    let target_id = body["targetId"].as_str().unwrap().to_string();
    let click = |target: &str| {
        json!({
            "scopeKind": "worktree", "scopeId": "w1", "targetId": target,
            "command": { "type": "click", "refId": "e1" }
        })
    };

    let (status, body) = h.post_json("/api/browser/command", click("nope")).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(
        body["message"],
        "No browser target nope. Run vst browser open first."
    );
    let (status, body) = h.post_json("/api/browser/command", click(&target_id)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .starts_with("No window is showing a page for this worktree."),
        "{body}"
    );

    let window = || {
        let sent = Arc::new(Mutex::new(Vec::<Value>::new()));
        let conn = WsConnection::new(WsSinkHandle::from_parts(
            sent.clone(),
            Arc::default(),
            Arc::default(),
        ));
        h.ws_hub.register_connection(&conn);
        h.registry.update_browser_focus(
            Some(conn.id().to_string()),
            BrowserFocusUpdate {
                target_id: target_id.clone(),
                scope_kind: ScopeKind::Worktree,
                scope_id: "w1".into(),
                active: true,
                keepalive: false,
            },
        );
        sent
    };
    let (older, latest) = (window(), window());

    let has = |sent: &Arc<Mutex<Vec<Value>>>, kind: &str| {
        sent.lock().unwrap().iter().any(|m| m["type"] == kind)
    };
    let answer = async {
        // A later event reaching both proves the command's fan-out is over.
        let request_id = loop {
            let found = latest
                .lock()
                .unwrap()
                .iter()
                .find(|m| m["type"] == "browser:command")
                .map(|m| m["requestId"].clone());
            if let Some(id) = found {
                break id;
            }
            tokio::task::yield_now().await;
        };
        h.broadcaster.send(ServerEvent::DaemonRestarting);
        while !has(&older, "daemon:restarting") {
            tokio::task::yield_now().await;
        }
        assert!(!has(&older, "browser:command"));
        h.post_json(
            "/api/browser/command-result",
            json!({ "requestId": request_id, "ok": true }),
        )
        .await;
    };
    let ((status, body), ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(
            h.post_json("/api/browser/command", click(&target_id)),
            answer
        )
    })
    .await
    .expect("command did not reach the latest window");
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ok"], true);
    fanout.abort();
}

fn report(path: &str) -> Value {
    json!({
        "kind": "report",
        "scopeKind": "worktree",
        "scopeId": "w1",
        "path": path,
        "pathKind": "repo",
        "open": true
    })
}

/// GET the report listener the daemon bound on loopback.
async fn fetch(url: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (authority, path) = url
        .strip_prefix("http://")
        .and_then(|rest| rest.split_once('/'))
        .unwrap();
    let mut stream = tokio::net::TcpStream::connect(authority).await.unwrap();
    let request = format!("GET /{path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    stream.read_to_end(&mut out).await.unwrap();
    String::from_utf8_lossy(&out).into_owned()
}

#[tokio::test]
async fn report_open_rejects_missing_and_non_html_files() {
    let h = H::new().await;
    let (status, body) = h
        .post_json("/api/browser/targets", report("nope.html"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");

    std::fs::write(h.worktree_dir.join("notes.txt"), "x").unwrap();
    let (status, body) = h
        .post_json("/api/browser/targets", report("notes.txt"))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    let outside = h._tmp.path().join("outside.html");
    std::fs::write(&outside, "<p>x</p>").unwrap();
    let outside = outside.to_string_lossy().into_owned();
    let (status, body) = h.post_json("/api/browser/targets", report(&outside)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let message = body["message"].as_str().unwrap();
    assert!(
        message.ends_with(
            "is outside this worktree and is not an artifact. Add it first: \
             vst artifact add <file> [--assets <dir>], then open it again."
        ),
        "{message}"
    );
}

#[tokio::test]
async fn the_callers_allowed_origin_becomes_a_bridge_parent() {
    let h = H::new().await;
    let mut url = String::new();
    for origin in ["http://localhost:5173", "http://evil.example"] {
        let mut request = report("report.html");
        request["open"] = json!(false);
        let (status, body) = h
            .post_from("/api/browser/targets", request, Some(origin))
            .await;
        if status == StatusCode::OK {
            url = body["url"].as_str().unwrap().to_string();
        }
    }
    let page = fetch(&url).await;
    assert!(page.contains("__VST_PARENT_ORIGINS__"), "{page}");
    assert!(page.contains("http://localhost:5173"), "{page}");
    assert!(!page.contains("evil.example"), "{page}");
}

#[tokio::test]
async fn screenshot_upload_accepts_large_bodies_up_to_the_decoded_cap() {
    let h = H::new().await;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let upload = |bytes: Vec<u8>| json!({ "scopeKind": "worktree", "scopeId": "w1", "pngBase64": encode(&bytes) });
    let png = |len: usize| {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.resize(len, 0);
        bytes
    };
    let (status, body) = h
        .post_json("/api/browser/screenshots", upload(png(3 * 1024 * 1024)))
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let saved = std::path::PathBuf::from(body["path"].as_str().unwrap());
    let shots = saved.parent().unwrap().to_path_buf();
    for rejected in [png(5 * 1024 * 1024 + 1), b"<svg/>".to_vec()] {
        let (status, body) = h
            .post_json("/api/browser/screenshots", upload(rejected))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["error"], "VALIDATION_ERROR");
    }
    assert_eq!(std::fs::read_dir(shots).unwrap().count(), 1);
}

#[tokio::test]
async fn this_machines_own_address_opens_as_localhost() {
    let h = H::new().await;
    let (status, body) = h.get_json("/api/browser/local-addresses").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let addresses: Vec<std::net::Ipv4Addr> = serde_json::from_value(body["addresses"].clone())
        .expect("addresses is a list of IPv4 literals");
    // A host with no network has nothing to rewrite.
    let Some(own) = addresses.iter().find(|ip| !ip.is_loopback()) else {
        return;
    };
    let url = format!("http://{own}:3000/a?b=1");
    let (status, body) = h.post_json("/api/browser/targets", dev_open(&url)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, taken) = h.post_json("/api/browser/opens/take", take_w1()).await;
    assert_eq!(
        taken["opens"][0]["url"], "http://localhost:3000/a?b=1",
        "{taken}"
    );
}
