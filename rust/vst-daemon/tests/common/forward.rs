//! A daemon on a real loopback port, a phone's side of the tunnel and small
//! servers to tunnel to.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Request};
use axum::http::HeaderValue;
use axum::middleware::Next;
use futures::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_daemon::network::NetworkControl;
use vst_daemon::server::{build_state, router_from_state, AppState, BuildServerOptions};
use vst_git::paths::Paths;
use vst_routes::auth::{mint_token, AuthState, BrowserSession};
use vst_store::StoreHandle;
use vst_types::domain::TokenScope;
use vst_types::events::Broadcaster;

pub const MIB: usize = 1024 * 1024;
pub const KIB64: usize = 64 * 1024;
/// A request carrying this header looks like it came from another machine.
pub const LAN: (&str, &str) = ("x-test-lan", "1");
const WAIT: Duration = Duration::from_secs(10);

pub struct Daemon {
    pub host: String,
    pub port: u16,
    pub auth: AuthState,
    pub network: NetworkControl,
    pub state_hub: Arc<vst_ws::broadcaster::WsHub>,
    pub registry: Arc<vst_browser::BrowserRegistry>,
    pub client: reqwest::Client,
    pub tmp: tempfile::TempDir,
    pub store: StoreHandle,
}

pub async fn daemon() -> Daemon {
    daemon_with(|_, _| {}).await
}

/// `setup` sees the state and its auth before the router takes it.
pub async fn daemon_with(setup: impl FnOnce(&AppState, &AuthState)) -> Daemon {
    let tmp = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let auth = AuthState::new("super-secret-token", 0);
    let network = NetworkControl::fixed(true);
    let store = StoreHandle::open(tmp.path().join("t.db")).unwrap();
    let state = build_state(BuildServerOptions {
        network: network.clone(),
        port: addr.port(),
        auth_state: Some(auth.clone()),
        no_auth: false,
        stop_requested: Arc::new(tokio::sync::Notify::new()),
        dist_path: None,
        persist_epoch: None,
        store: store.clone(),
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::<JsonAgentSession>::new()),
        tmux: vst_proc::test_support::isolated_tmux(),
        started_at: Instant::now(),
        version: "test".into(),
        paths: Paths::with_home(tmp.path().to_path_buf()),
        limits: vst_harness_limits::LimitsHandle::inert(Broadcaster::new(16), "test".into()),
        update: vst_daemon::update::UpdateService::for_tests(tmp.path()),
    });
    setup(&state, &auth);
    let state_hub = state.ws_hub.clone();
    let registry = state.browser.registry.clone();
    let router = router_from_state(state).layer(axum::middleware::from_fn(
        |mut request: Request, next: Next| async move {
            if request.headers().contains_key(LAN.0) {
                let lan = SocketAddr::from(([192, 168, 1, 50], 40000));
                request.extensions_mut().insert(ConnectInfo(lan));
            }
            next.run(request).await
        },
    ));
    tokio::spawn(async move {
        axum::serve(listener, router.into_make_service())
            .await
            .unwrap();
    });
    Daemon {
        host: addr.to_string(),
        port: addr.port(),
        auth,
        network,
        state_hub,
        registry,
        client: reqwest::Client::new(),
        tmp,
        store,
    }
}

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub fn token_id(token: &str) -> &str {
    &token[..token.rfind('.').unwrap()]
}

impl Daemon {
    pub fn token(&self, scope: TokenScope) -> String {
        mint_token(scope, &self.auth, None)
    }

    /// A browser sign-in with a session record, as QR pairing makes one.
    pub fn sign_in(&self, expires_in_ms: i64) -> String {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        // Distinct expiry times keep two sign-ins of one millisecond apart.
        let expires = now + expires_in_ms;
        let token = mint_token(TokenScope::Browser, &self.auth, Some(expires));
        self.auth.record_browser_session(BrowserSession {
            token_id: token_id(&token).into(),
            scope: "browser".into(),
            issued_at: now,
            expires_at: Some(expires),
            epoch: self.auth.browser_epoch(),
            device_name: None,
            client: None,
            label: None,
            client_explicit: false,
            allowed_ports: Default::default(),
            token_hash: None,
        });
        token
    }

    pub fn url(&self, path: &str) -> String {
        format!("http://{}/api{path}", self.host)
    }

    async fn rest(&self, method: reqwest::Method, token: &str, path: &str) -> (u16, String) {
        let response = self
            .client
            .request(method, self.url(path))
            .bearer_auth(token)
            .header("x-vst-csrf", "1")
            .send()
            .await
            .unwrap();
        (response.status().as_u16(), response.text().await.unwrap())
    }

    pub async fn get(&self, token: &str, path: &str) -> (u16, String) {
        self.rest(reqwest::Method::GET, token, path).await
    }

    pub async fn post(&self, token: &str, path: &str) -> (u16, String) {
        self.rest(reqwest::Method::POST, token, path).await
    }

    pub async fn allow(&self, token: &str, port: u16) -> (u16, String) {
        let path = format!("/browser/ports/{port}");
        self.rest(reqwest::Method::PUT, token, &path).await
    }

    pub async fn take_back(&self, token: &str, port: u16) -> (u16, String) {
        let path = format!("/browser/ports/{port}");
        self.rest(reqwest::Method::DELETE, token, &path).await
    }

    /// The upgrade with exactly these headers; `Err` is the refusing status.
    pub async fn upgrade(&self, query: &str, headers: &[(&str, &str)]) -> Result<Socket, u16> {
        let url = format!("ws://{}/api/browser/forward?{query}", self.host);
        let mut request = url.into_client_request().unwrap();
        for (name, value) in headers {
            request.headers_mut().insert(
                axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        match connect_async(request).await {
            Ok((socket, _)) => Ok(socket),
            Err(WsError::Http(response)) => Err(response.status().as_u16()),
            Err(e) => panic!("upgrade failed: {e}"),
        }
    }

    pub async fn forward(&self, token: &str, port: u16) -> Socket {
        let bearer = format!("Bearer {token}");
        self.upgrade(&format!("port={port}"), &[("authorization", &bearer)])
            .await
            .unwrap()
    }

    /// A tunnel that must open.
    pub async fn open(&self, token: &str, port: u16) -> Socket {
        let mut socket = self.forward(token, port).await;
        expect_open(&mut socket).await;
        socket
    }

    /// The code a tunnel to `port` is refused with.
    pub async fn refusal(&self, token: &str, port: u16) -> u16 {
        let mut socket = self.forward(token, port).await;
        match next(&mut socket).await {
            Message::Close(Some(frame)) => frame.code.into(),
            other => panic!("expected a close, got {other:?}"),
        }
    }
}

/// The next frame that is not a ping or pong.
pub async fn next(socket: &mut Socket) -> Message {
    loop {
        let message = tokio::time::timeout(WAIT, socket.next())
            .await
            .expect("a frame")
            .expect("open socket")
            .expect("readable");
        if !matches!(message, Message::Ping(_) | Message::Pong(_)) {
            break message;
        }
    }
}

pub async fn expect_open(socket: &mut Socket) {
    match next(socket).await {
        Message::Text(text) => assert_eq!(text, r#"{"open":true}"#),
        other => panic!("expected open, got {other:?}"),
    }
}

/// Reads, confirming what arrives, until the close: the bytes and the code.
pub async fn read_to_close(socket: &mut Socket) -> (Vec<u8>, u16) {
    let mut bytes = Vec::new();
    loop {
        match next(socket).await {
            Message::Binary(data) => {
                bytes.extend(data);
                // The close may already be on its way.
                let _ = socket.send(got(bytes.len())).await;
            }
            Message::Text(_) => {}
            Message::Close(Some(frame)) => break (bytes, frame.code.into()),
            other => panic!("unexpected {other:?}"),
        }
    }
}

pub async fn close_code(socket: &mut Socket) -> u16 {
    read_to_close(socket).await.1
}

pub fn got(total: usize) -> Message {
    Message::Text(format!(r#"{{"got":{total}}}"#))
}

/// What a server saw: each connection's bytes, and how many are open now.
#[derive(Clone)]
pub struct Server {
    pub port: u16,
    pub connections: Arc<Mutex<Vec<Vec<u8>>>>,
    pub open: Arc<watch::Sender<usize>>,
    pub health_hits: Arc<AtomicUsize>,
}

impl Server {
    /// Until exactly `left` connections are open.
    pub async fn wait_open(&self, left: usize) {
        let mut open = self.open.subscribe();
        tokio::time::timeout(Duration::from_secs(2), open.wait_for(|now| *now == left))
            .await
            .expect("the connection ended")
            .unwrap();
    }

    pub fn accepted(&self) -> usize {
        self.connections.lock().unwrap().len()
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Health {
    NotFound,
    Daemon,
    /// Reads the question and never answers.
    Silent,
}

/// Echoes every connection, except that it answers `GET /health` as told.
pub async fn server(health: Health) -> Server {
    server_on("127.0.0.1:0", health).await.unwrap()
}

pub async fn server_on(addr: &str, health: Health) -> std::io::Result<Server> {
    let listener = TcpListener::bind(addr).await?;
    let server = Server {
        port: listener.local_addr()?.port(),
        connections: Arc::default(),
        open: Arc::new(watch::Sender::new(0)),
        health_hits: Arc::default(),
    };
    let seen = server.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let index = {
                let mut connections = seen.connections.lock().unwrap();
                connections.push(Vec::new());
                connections.len() - 1
            };
            seen.open.send_modify(|open| *open += 1);
            tokio::spawn(echo(stream, index, health, seen.clone()));
        }
    });
    Ok(server)
}

async fn echo(mut stream: TcpStream, index: usize, health: Health, seen: Server) {
    let mut buffer = vec![0; KIB64];
    while let Ok(n @ 1..) = stream.read(&mut buffer).await {
        let data = &buffer[..n];
        seen.connections.lock().unwrap()[index].extend_from_slice(data);
        if data.starts_with(b"GET /health ") {
            seen.health_hits.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"ok":true,"version":"1","port":1,"uptime":1}"#;
            let answer = match health {
                Health::Silent => continue,
                Health::NotFound => {
                    "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".into()
                }
                Health::Daemon => format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                ),
            };
            let _ = stream.write_all(answer.as_bytes()).await;
            break;
        }
        if stream.write_all(data).await.is_err() {
            break;
        }
    }
    drop(stream);
    seen.open.send_modify(|open| *open -= 1);
}

/// Send and read back a few bytes through an open tunnel.
pub async fn round_trip(socket: &mut Socket) {
    socket
        .send(Message::Binary(b"hello".to_vec()))
        .await
        .unwrap();
    match next(socket).await {
        Message::Binary(data) => assert_eq!(data, b"hello"),
        other => panic!("expected the echo, got {other:?}"),
    }
}
