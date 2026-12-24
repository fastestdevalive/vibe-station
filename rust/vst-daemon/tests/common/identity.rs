//! In-process daemon router shared by the identity journey tests: ephemeral
//! loopback port, temp vst home, no host probes, no child processes.

// Each journey test binary uses a subset of the helpers.
#![allow(dead_code)]

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::Router;
use futures::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use serde_json::Value;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use tower::ServiceExt;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, BuildServerOptions};
use vst_git::paths::Paths;
use vst_machine::MachineHandle;
use vst_routes::auth::{mint_token, AuthState};
use vst_routes::mobile_auth::{mint_one_time_code, OneTimeCodeStore};
use vst_store::StoreHandle;
use vst_types::domain::TokenScope;
use vst_types::events::Broadcaster;

pub type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct Daemon {
    router: Router,
    ws_url: String,
    pub machine: MachineHandle,
    pub code_store: OneTimeCodeStore,
    /// The desktop app's token.
    pub desktop_token: String,
    _home: tempfile::TempDir,
}

impl Daemon {
    pub async fn start() -> Self {
        let home = tempfile::tempdir().unwrap();
        let auth_state = AuthState::new("identity-journey-secret", 0);
        let desktop_token = mint_token(TokenScope::Tauri, &auth_state, None);
        let state = build_state(BuildServerOptions {
            network: NetworkControl::fixed(true),
            port: 0,
            auth_state: Some(auth_state),
            no_auth: false,
            stop_requested: Arc::new(tokio::sync::Notify::new()),
            dist_path: None,
            persist_epoch: None,
            store: StoreHandle::open(&home.path().join("test.db")).unwrap(),
            broadcaster: Broadcaster::new(16),
            json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
            tmux: vst_proc::test_support::isolated_tmux(),
            started_at: Instant::now(),
            version: "test".to_string(),
            paths: Paths::with_home(home.path().to_path_buf()),
            limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".into()),
            update: vst_daemon::update::UpdateService::for_tests(home.path()),
        });
        let machine = state.machine.clone();
        let code_store = state.code_store.clone();
        let router = router_from_state(state);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let served = router.clone();
        tokio::spawn(async move {
            axum::serve(listener, served.into_make_service())
                .await
                .unwrap();
        });
        Self {
            router,
            ws_url,
            machine,
            code_store,
            desktop_token,
            _home: home,
        }
    }

    pub fn pairing_code(&self) -> String {
        mint_one_time_code(&self.code_store, "local").0
    }

    pub async fn send(
        &self,
        request: Request<Body>,
    ) -> (StatusCode, axum::http::HeaderMap, String) {
        let response = self.router.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let bytes = body.collect().await.unwrap().to_bytes();
        (
            parts.status,
            parts.headers,
            String::from_utf8_lossy(&bytes).into_owned(),
        )
    }

    /// An authenticated `/api` call as the desktop app.
    pub async fn api(&self, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {}", self.desktop_token))
            .header("content-type", "application/json")
            .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
            .unwrap();
        let (status, _, text) = self.send(request).await;
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// Opens a WS and waits for a `pong`, so it receives later broadcasts.
    pub async fn connect(&self, query: &str) -> Ws {
        let (mut ws, _) = connect_async(format!("{}?{query}", self.ws_url))
            .await
            .unwrap();
        ws.send(Message::Text(r#"{"type":"ping"}"#.to_string()))
            .await
            .unwrap();
        next_event(&mut ws, "pong").await;
        ws
    }
}

/// The next WS message of `kind`, skipping others. The timeout only guards
/// against a hang.
pub async fn next_event(ws: &mut Ws, kind: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(text))) => {
                    let value: Value = serde_json::from_str(&text).unwrap();
                    if value["type"] == kind {
                        return value;
                    }
                }
                Some(Ok(_)) => {}
                other => panic!("socket ended while waiting for {kind}: {other:?}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {kind}"))
}
