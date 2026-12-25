//! `GET /api/browser/forward?port=N`: one WebSocket per TCP connection to a
//! loopback port of this machine. Binary frames are the bytes; each side sends
//! at most [`WINDOW`] bytes the other has not confirmed with `{"got":total}`.
//! Only the port, the close code and byte counts are logged.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures::stream::SplitStream;
use futures::StreamExt;
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::time::Instant;
use vst_browser::ports::{connect_loopback, DaemonProbe, PortKind};
use vst_routes::auth::{verify_token, AuthState};
use vst_types::domain::VerifyResult;
use vst_ws::broadcaster::close_auth_expired;
use vst_ws::connection::WsConnection;

use crate::browser_ports::{allowed_ports_store, daemon_ports, RunningCache};
use crate::device_ws::{cut_on_network_off, socket_writer};
use crate::server::{authenticate, ws_gate, AppState, AxumWsSink, WsAuth};

pub(crate) const MAX_PER_SIGN_IN: usize = 64;
const MAX_TOTAL: usize = 256;

/// Bytes either side may send that the other has not confirmed.
const WINDOW: u64 = 1024 * 1024;
const FRAME: usize = 64 * 1024;
const GOT_EVERY: u64 = 256 * 1024;
/// Above [`FRAME`], so that a slightly oversized frame is read and refused.
const MAX_MESSAGE: usize = 1024 * 1024;
const OUT_QUEUE: usize = 4;
const PING_EVERY: Duration = Duration::from_secs(30);
const PING_MISSES: u32 = 2;
const SEND_LIMIT: Duration = Duration::from_secs(60);
/// After a close: how long to wait for the next frame, and in all.
const CLOSE_IDLE: Duration = Duration::from_secs(10);
const CLOSE_LIMIT: Duration = Duration::from_secs(60);
/// For a socket with nothing left to lose: over the limit, or closed by the phone.
const SHORT_CLOSE_LIMIT: Duration = Duration::from_secs(2);

const NORMAL: u16 = 1000;
const POLICY: u16 = 1008;
const BROKEN: u16 = 1011;
const NOT_ALLOWED: u16 = 4460;
const OWN_PORT: u16 = 4461;
const NOTHING_LISTENS: u16 = 4462;
const TOO_MANY: u16 = 4429;

struct Tunnel {
    owner: String,
    port: u16,
    conn: WsConnection,
}

/// The open tunnels, for the limits and for taking a port back. Revocation,
/// expiry and network-off reach them through `WsHub`.
pub(crate) struct ForwardRegistry {
    tunnels: Mutex<HashMap<u64, Tunnel>>,
    next: AtomicU64,
    pub(crate) probe: DaemonProbe,
    pub(crate) running: RunningCache,
    /// Holds the allowed ports when the daemon runs without auth. Never checks a
    /// token.
    pub(crate) no_auth_ports: AuthState,
    #[cfg(feature = "test-seams")]
    on_upgraded: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Default for ForwardRegistry {
    fn default() -> Self {
        Self {
            tunnels: Mutex::default(),
            next: AtomicU64::new(0),
            probe: DaemonProbe::default(),
            running: RunningCache::default(),
            no_auth_ports: AuthState::new(String::new(), 0),
            #[cfg(feature = "test-seams")]
            on_upgraded: Mutex::default(),
        }
    }
}

/// A place among the open tunnels, freed on drop.
struct Slot<'a> {
    registry: &'a ForwardRegistry,
    id: u64,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.registry.tunnels().remove(&self.id);
    }
}

impl ForwardRegistry {
    fn tunnels(&self) -> MutexGuard<'_, HashMap<u64, Tunnel>> {
        self.tunnels.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn reserve(&self, owner: &str, port: u16, conn: &WsConnection) -> Option<Slot<'_>> {
        let mut tunnels = self.tunnels();
        let own = tunnels.values().filter(|t| t.owner == owner).count();
        if own >= MAX_PER_SIGN_IN || tunnels.len() >= MAX_TOTAL {
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let tunnel = Tunnel {
            owner: owner.to_string(),
            port,
            conn: conn.clone(),
        };
        tunnels.insert(id, tunnel);
        Some(Slot { registry: self, id })
    }

    /// Close this sign-in's tunnels to a port it no longer allows.
    pub(crate) fn close_port(&self, owner: &str, port: u16) {
        for tunnel in self.tunnels().values() {
            if tunnel.owner == owner && tunnel.port == port {
                tunnel.conn.sink().close(NOT_ALLOWED, "port not allowed");
            }
        }
    }
}

#[cfg(feature = "test-seams")]
impl AppState {
    /// Runs between a tunnel's upgrade and its registration.
    pub fn set_forward_upgrade_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut slot) = self.forward.on_upgraded.lock() {
            *slot = Some(hook);
        }
    }
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/browser/forward", get(handle))
}

#[derive(Deserialize)]
struct ForwardQuery {
    port: Option<String>,
}

struct Request {
    port: u16,
    auth: WsAuth,
    /// The raw Bearer token, checked again once the socket can be cut.
    token: Option<String>,
    peer: Option<IpAddr>,
}

async fn handle(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(query): Query<ForwardQuery>,
    mut headers: HeaderMap,
    connect_info: Option<ConnectInfo<SocketAddr>>,
) -> Response {
    // Bearer only: a cookie or a token in the address never opens a tunnel.
    headers.remove(header::COOKIE);
    let peer = connect_info.map(|ci| ci.0.ip());
    let auth = match ws_gate(&state, &headers, None, peer) {
        Ok(auth) => auth,
        Err(refused) => return refused,
    };
    if auth.rejected {
        let body = serde_json::json!({ "error": "Not authenticated." });
        return (StatusCode::UNAUTHORIZED, Json(body)).into_response();
    }
    let port = query.port.and_then(|p| p.parse::<u16>().ok());
    let Some(port) = port.filter(|p| *p != 0) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let token = if state.auth_is_off() {
        None
    } else {
        authenticate(&headers, None)
    };
    let request = Request {
        port,
        auth,
        token,
        peer,
    };
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| serve(socket, state, request))
}

/// Bytes moved. Logged at the end; `down` is also the most the phone may confirm.
#[derive(Default)]
struct Counts {
    /// Written to the server.
    up: AtomicU64,
    /// Sent to the phone.
    down: AtomicU64,
}

async fn serve(socket: WebSocket, state: AppState, request: Request) {
    #[cfg(feature = "test-seams")]
    {
        let hook = state
            .forward
            .on_upgraded
            .lock()
            .ok()
            .and_then(|h| h.clone());
        if let Some(hook) = hook {
            hook();
        }
    }
    let (sender, mut receiver) = socket.split();
    let (close_tx, close_rx) = mpsc::unbounded_channel();
    let conn = WsConnection::new(AxumWsSink::new(
        close_tx,
        Arc::new(AtomicUsize::new(0)),
        Arc::new(AtomicU8::new(1)),
        Arc::default(),
    ));
    conn.set_scope(request.auth.scope);
    conn.set_token_id(request.auth.token_id.clone());
    conn.set_token_issued_at(request.auth.issued_at);
    conn.set_token_expires_at(request.auth.expires_at);
    state.ws_hub.register_cut_only(&conn);

    let (out, out_rx) = mpsc::channel(OUT_QUEUE);
    let (cut_tx, mut cut) = oneshot::channel();
    let mut writer = tokio::spawn(socket_writer(sender, out_rx, close_rx, cut_tx, SEND_LIMIT));

    // A revoke that ran before the registration above did not see this socket.
    if let (Some(token), Some(auth)) = (&request.token, &state.auth_state) {
        if !matches!(verify_token(token, auth), VerifyResult::Ok { .. }) {
            close_auth_expired(&conn);
        }
    }
    let network = state.network.subscribe();
    let network_watcher = cut_on_network_off(&conn, request.peer, network, state.no_auth);

    let counts = Counts::default();
    let mut ended = None;
    // Without auth there is no token id: all callers share one list and limit.
    let owner = request.auth.token_id.clone().unwrap_or_default();
    // Held until the socket is gone, so that closing sockets count too.
    let slot = state.forward.reserve(&owner, request.port, &conn);
    if slot.is_none() {
        ended = Some(TOO_MANY);
    } else if conn.closed().is_none() {
        tokio::select! {
            biased;
            // A cut, or the writer gave up on a phone that takes no frames.
            _ = &mut cut => {}
            code = tunnel(&state, &request, &owner, &conn, &mut receiver, &out, &counts) => ended = code,
        }
    }
    let cut_code = conn.closed().map(|(code, _)| code);
    if let (Some(code), None) = (ended, cut_code) {
        let frame = CloseFrame {
            code,
            reason: "".into(),
        };
        let _ = out.send(Message::Close(Some(frame))).await;
    }
    drop(out);
    let code = cut_code.or(ended);
    if code.is_some() {
        // Reading on until the peer closes keeps unread frames from resetting
        // the connection before the last bytes arrive.
        let limit = if slot.is_some() {
            CLOSE_LIMIT
        } else {
            SHORT_CLOSE_LIMIT
        };
        wait_for_close(&mut receiver, limit).await;
    } else {
        // Reading once more sends the answer to the phone's own close.
        let _ = tokio::time::timeout(SHORT_CLOSE_LIMIT, receiver.next()).await;
    }
    if tokio::time::timeout(CLOSE_IDLE, &mut writer).await.is_err() {
        writer.abort();
    }
    network_watcher.abort();
    state.ws_hub.unregister_cut_only(&conn);
    tracing::info!(
        port = request.port,
        code,
        up = counts.up.load(Ordering::Relaxed),
        down = counts.down.load(Ordering::Relaxed),
        "[forward] closed"
    );
}

async fn wait_for_close(receiver: &mut SplitStream<WebSocket>, limit: Duration) {
    let drain = async {
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(CLOSE_IDLE, receiver.next()).await {
            if matches!(frame, Message::Close(_)) {
                break;
            }
        }
    };
    let _ = tokio::time::timeout(limit, drain).await;
}

/// Checks the port, connects and moves the bytes. The code to close with;
/// `None` when there is none to send: the phone is gone or silent, or the socket
/// was already cut (`conn.closed()` has that code).
async fn tunnel(
    state: &AppState,
    request: &Request,
    owner: &str,
    conn: &WsConnection,
    receiver: &mut SplitStream<WebSocket>,
    out: &mpsc::Sender<Message>,
    counts: &Counts,
) -> Option<u16> {
    let port = request.port;
    let registry = &state.browser.registry;
    if daemon_ports(state).await.contains(&port) {
        return Some(OWN_PORT);
    }
    let before = registry.port_kind(port).await;
    match &before {
        PortKind::Own => return Some(OWN_PORT),
        PortKind::Report(_) => {}
        // Read after the slot was taken, so that a take-back cannot slip between.
        PortKind::Other => {
            if !allowed_ports_store(state)
                .allowed_ports(owner)
                .contains(&port)
            {
                return Some(NOT_ALLOWED);
            }
        }
    }
    let Some(server) = connect_loopback(port).await else {
        return Some(NOTHING_LISTENS);
    };
    // The port may have changed hands while connecting: judge who has it now.
    let after = registry.port_kind(port).await;
    match &after {
        PortKind::Own => return Some(OWN_PORT),
        PortKind::Report(now) => {
            // Another report than the one looked up.
            if matches!(&before, PortKind::Report(was) if was.target_id() != now.target_id()) {
                return Some(NOTHING_LISTENS);
            }
        }
        PortKind::Other => {
            // The report that needed no permission is gone.
            if matches!(before, PortKind::Report(_)) {
                return Some(NOTHING_LISTENS);
            }
            let Ok(addr) = server.peer_addr() else {
                return Some(BROKEN);
            };
            if state.forward.probe.is_daemon(addr).await {
                return Some(OWN_PORT);
            }
        }
    }
    if out
        .send(Message::Text(r#"{"open":true}"#.into()))
        .await
        .is_err()
    {
        return None;
    }
    // `after` keeps an open report from being swept.
    pump(server, conn, receiver, out, counts).await
}

#[derive(Deserialize)]
struct Got {
    got: u64,
}

/// State shared by the two directions.
struct Flow {
    /// Bytes from the phone waiting for the server, at most [`WINDOW`].
    upload: Mutex<Vec<u8>>,
    uploaded: Notify,
    /// Total last confirmed to the phone.
    confirmed_to_phone: AtomicU64,
    /// Total the phone last confirmed.
    confirmed_by_phone: watch::Sender<u64>,
    /// A frame arrived since the last ping.
    heard: AtomicBool,
}

impl Flow {
    fn upload(&self) -> MutexGuard<'_, Vec<u8>> {
        self.upload.lock().unwrap_or_else(|e| e.into_inner())
    }
}

async fn pump(
    server: TcpStream,
    conn: &WsConnection,
    receiver: &mut SplitStream<WebSocket>,
    out: &mpsc::Sender<Message>,
    counts: &Counts,
) -> Option<u16> {
    let flow = Flow {
        upload: Mutex::default(),
        uploaded: Notify::new(),
        confirmed_to_phone: AtomicU64::new(0),
        confirmed_by_phone: watch::Sender::new(0),
        heard: AtomicBool::new(true),
    };
    let (read, write) = server.into_split();
    // Returning drops both halves, which closes the server's connection.
    tokio::select! {
        code = from_phone(&flow, conn, receiver, counts) => code,
        () = to_server(&flow, write, out, counts) => None,
        code = from_server(&flow, read, out, counts) => code,
        () = pings(&flow, out) => None,
    }
}

/// Reads the WebSocket without ever waiting for the server: the phone's
/// confirmations sit behind its data.
async fn from_phone(
    flow: &Flow,
    conn: &WsConnection,
    receiver: &mut SplitStream<WebSocket>,
    counts: &Counts,
) -> Option<u16> {
    let mut received = 0u64;
    loop {
        let frame = receiver.next().await;
        // Frames still arriving after a cut are not forwarded.
        if conn.closed().is_some() {
            return None;
        }
        flow.heard.store(true, Ordering::SeqCst);
        match frame {
            Some(Ok(Message::Binary(bytes))) => {
                if bytes.len() > FRAME {
                    return Some(POLICY);
                }
                received += bytes.len() as u64;
                if received - flow.confirmed_to_phone.load(Ordering::SeqCst) > WINDOW {
                    return Some(POLICY);
                }
                flow.upload().extend_from_slice(&bytes);
                flow.uploaded.notify_one();
            }
            Some(Ok(Message::Text(text))) => {
                let Ok(Got { got }) = serde_json::from_str(&text) else {
                    return Some(POLICY);
                };
                if got > counts.down.load(Ordering::SeqCst) {
                    return Some(POLICY);
                }
                flow.confirmed_by_phone
                    .send_modify(|old| *old = got.max(*old));
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(Message::Close(_)) | Err(_)) | None => return None,
        }
    }
}

/// Writes the phone's bytes and confirms what was written. After a failed write
/// it stops, so the server's answer can still be read to its end.
async fn to_server(
    flow: &Flow,
    mut server: tokio::net::tcp::OwnedWriteHalf,
    out: &mpsc::Sender<Message>,
    counts: &Counts,
) {
    let mut written = 0u64;
    loop {
        let bytes = std::mem::take(&mut *flow.upload());
        if bytes.is_empty() {
            flow.uploaded.notified().await;
            continue;
        }
        for part in bytes.chunks(FRAME) {
            if server.write_all(part).await.is_err() {
                // Keep the write half: dropping it would half-close.
                std::future::pending::<()>().await;
            }
            written += part.len() as u64;
            counts.up.store(written, Ordering::Relaxed);
            if written - flow.confirmed_to_phone.load(Ordering::SeqCst) >= GOT_EVERY {
                flow.confirmed_to_phone.store(written, Ordering::SeqCst);
                let got = format!(r#"{{"got":{written}}}"#);
                if out.send(Message::Text(got)).await.is_err() {
                    return;
                }
            }
        }
    }
}

/// Reads the server only while the phone has room.
async fn from_server(
    flow: &Flow,
    mut server: tokio::net::tcp::OwnedReadHalf,
    out: &mpsc::Sender<Message>,
    counts: &Counts,
) -> Option<u16> {
    let mut got = flow.confirmed_by_phone.subscribe();
    let mut buffer = vec![0; FRAME];
    let mut sent = 0u64;
    loop {
        let room = WINDOW.saturating_sub(sent - *got.borrow_and_update());
        if room == 0 {
            got.changed().await.ok()?;
            continue;
        }
        let most = FRAME.min(room as usize);
        match server.read(&mut buffer[..most]).await {
            Ok(0) => return Some(NORMAL),
            Ok(n) => {
                sent += n as u64;
                // Counted before sending: the phone may confirm at once.
                counts.down.store(sent, Ordering::SeqCst);
                let frame = Message::Binary(buffer[..n].to_vec());
                out.send(frame).await.ok()?;
            }
            Err(_) => return Some(BROKEN),
        }
    }
}

/// Returns when the phone missed two pings. Any frame counts: a pong can sit
/// behind a lot of data on a slow link.
async fn pings(flow: &Flow, out: &mpsc::Sender<Message>) {
    let mut ticks = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
    let mut missed = 0;
    loop {
        ticks.tick().await;
        if flow.heard.swap(false, Ordering::SeqCst) {
            missed = 0;
        } else {
            missed += 1;
            if missed >= PING_MISSES {
                return;
            }
        }
        // A full queue means data is on its way anyway.
        let _ = out.try_send(Message::Ping(Vec::new()));
    }
}
