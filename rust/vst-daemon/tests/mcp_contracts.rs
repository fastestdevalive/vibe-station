//! Phase 0 smoke test of the MCP seams: composition over the fakes, both
//! routers mounted, and the real constructors. Starts no binary. It asserts only
//! what holds whatever the services behind the routes do.

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use tempfile::tempdir;
use tower::ServiceExt;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::rest::mcp::{McpAccess, McpApp, McpHostKind, McpWaitingAgent};
use vst_types::{Broadcaster, ServerEvent};

use vst_daemon::mcp::fakes::{AppsCall, FakeApps, FakeAuth, FakeService, FakeTools, ServiceCall};
use vst_daemon::mcp::{McpDeps, McpHandle, Notifier};
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, AppState, BuildServerOptions};

fn state(tmp: &Path) -> AppState {
    build_state(BuildServerOptions {
        network: NetworkControl::fixed(false),
        port: 0,
        auth_state: None,
        no_auth: true,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store: StoreHandle::open(tmp.join("vibe-station.db")).unwrap(),
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".to_string(),
        paths: Paths::with_home(tmp.to_path_buf()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".to_string()),
        update: vst_daemon::update::UpdateService::for_tests(tmp),
    })
}

struct Fakes {
    apps: Arc<FakeApps>,
    service: Arc<FakeService>,
    tools: Arc<FakeTools>,
    broadcaster: Broadcaster,
    notify: Notifier,
    handle: Arc<McpHandle>,
}

fn fakes(broadcaster: Broadcaster) -> Fakes {
    let apps = Arc::new(FakeApps::default());
    let service = Arc::new(FakeService::default());
    let tools = Arc::new(FakeTools::default());
    let (notify, changes) = Notifier::channel();
    let handle = McpHandle::from_parts(
        Arc::new(FakeAuth::default()),
        apps.clone(),
        service.clone(),
        tools.clone(),
        broadcaster.clone(),
        changes,
    );
    Fakes {
        apps,
        service,
        tools,
        broadcaster,
        notify,
        handle,
    }
}

fn app() -> McpApp {
    McpApp {
        client_id: "c1".into(),
        name: "Claude".into(),
        redirect_host: "claude.ai".into(),
        host_kind: McpHostKind::Known,
        access: McpAccess::ControlAsk,
        created_at: 1,
        last_used_at: 1,
        expires_at: 2,
        has_old_address: false,
        waiting_agents: Vec::new(),
    }
}

#[tokio::test]
async fn status_is_composed_and_broadcast() {
    let f = fakes(Broadcaster::new(16));
    assert!(!f.handle.status().await.address_changed, "no apps yet");

    let mut events = f.broadcaster.subscribe();
    let waiting = McpWaitingAgent {
        session_id: "s1".into(),
    };
    f.apps.apps.lock().unwrap().push(McpApp {
        has_old_address: true,
        ..app()
    });
    f.tools
        .waiting
        .lock()
        .unwrap()
        .insert("c1".into(), vec![waiting.clone()]);
    f.notify.changed();

    let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .expect("mcp:changed")
        .unwrap();
    let ServerEvent::McpChanged { status } = event else {
        panic!("unexpected event");
    };
    assert!(status.address_changed);
    assert_eq!(status.apps[0].waiting_agents, vec![waiting]);

    f.handle.disable().await.unwrap();
    assert_eq!(*f.service.calls.lock().unwrap(), vec![ServiceCall::Disable]);
    assert_eq!(*f.apps.calls.lock().unwrap(), vec![AppsCall::CancelPending]);
}

async fn get(router: axum::Router, uri: &str, bearer: Option<&str>) -> StatusCode {
    let mut request = Request::builder().uri(uri);
    if let Some(token) = bearer {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let mut request = request.body(Body::empty()).unwrap();
    let peer: SocketAddr = "127.0.0.1:50000".parse().unwrap();
    request.extensions_mut().insert(ConnectInfo(peer));
    router.oneshot(request).await.unwrap().status()
}

#[tokio::test]
async fn ui_and_internal_routes_are_mounted() {
    let tmp = tempdir().unwrap();
    let without = router_from_state(state(tmp.path()));
    assert_eq!(
        get(without, "/api/mcp", None).await,
        StatusCode::SERVICE_UNAVAILABLE
    );

    let mut with = state(tmp.path());
    let f = fakes(with.broadcaster.clone());
    *f.service.secret.lock().unwrap() = Some("child-secret".into());
    with.mcp = Some(f.handle);
    let router = router_from_state(with);

    let ui = get(router.clone(), "/api/mcp", None).await;
    let internal = get(router, "/api/internal/mcp/meta", Some("child-secret")).await;
    for status in [ui, internal] {
        assert!(
            ![
                StatusCode::NOT_FOUND,
                StatusCode::UNAUTHORIZED,
                StatusCode::FORBIDDEN,
                StatusCode::SERVICE_UNAVAILABLE,
            ]
            .contains(&status),
            "{status}"
        );
    }
}

#[tokio::test]
async fn real_services_construct_from_the_daemon_state() {
    let tmp = tempdir().unwrap();
    let state = state(tmp.path());
    let handle = McpHandle::new(McpDeps::from_state(&state, "/nonexistent/vst".into()));
    assert!(handle.status().await.apps.is_empty());
}
