//! `GET /ws/device?id=`: one viewer's video (binary down) and touches (JSON
//! up). Same gate as `/ws`; revoke, expiry and network-off close it. It gets no
//! broadcasts. Nothing sent or received here is logged.

use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU8, AtomicUsize};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use futures::stream::{SplitSink, SplitStream};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use vst_devices::input_queue::InputQueue;
use vst_devices::viewer::ViewerInput;
use vst_devices::{DeviceError, ViewerOut};
use vst_types::devices::{Device, DeviceStatus, DeviceStreamEvent, DeviceViewerMessage};
use vst_ws::broadcaster::close_auth_expired;
use vst_ws::connection::WsConnection;

use crate::device_ws_video::{Video, Waited};
use crate::server::{caller_session_id, ws_gate, AppState, AxumWsSink, WsAuth, WsCommand};

/// Messages waiting for the socket. Small: a slow viewer must skip, not queue.
const OUT_QUEUE: usize = 4;
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// A resize settles for this long before the encoder changes.
const SIZE_DEBOUNCE: Duration = Duration::from_millis(400);

#[derive(Deserialize)]
pub(crate) struct DeviceWsQuery {
    id: String,
    token: Option<String>,
}

pub(crate) async fn handle_device_ws(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(query): Query<DeviceWsQuery>,
    headers: HeaderMap,
    connect_info: Option<ConnectInfo<SocketAddr>>,
) -> Response {
    // Video and touch are the user's: an agent drives through `vst device`.
    if caller_session_id(&headers).is_some() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let peer = connect_info.map(|ci| ci.0.ip());
    let auth = match ws_gate(&state, &headers, query.token.as_deref(), peer) {
        Ok(auth) => auth,
        Err(refused) => return refused,
    };
    let network = state.network.subscribe();
    ws.on_upgrade(move |socket| serve(socket, state, query.id, auth, peer, network))
}

async fn serve(
    socket: WebSocket,
    state: AppState,
    id: String,
    auth: WsAuth,
    peer: Option<IpAddr>,
    network: watch::Receiver<bool>,
) {
    let (sender, receiver) = socket.split();
    let (close_tx, close_rx) = mpsc::unbounded_channel();
    let conn = WsConnection::new(AxumWsSink::new(
        close_tx,
        Arc::new(AtomicUsize::new(0)),
        Arc::new(AtomicU8::new(1)),
        Arc::default(),
    ));
    conn.set_scope(auth.scope);
    conn.set_token_id(auth.token_id);
    conn.set_token_issued_at(auth.issued_at);
    conn.set_token_expires_at(auth.expires_at);
    state.ws_hub.register_cut_only(&conn);

    let (out, out_rx) = mpsc::channel(OUT_QUEUE);
    let (cut_tx, cut) = oneshot::channel();
    let writer = tokio::spawn(socket_writer(
        sender,
        out_rx,
        close_rx,
        cut_tx,
        SEND_TIMEOUT,
    ));

    if auth.rejected {
        close_auth_expired(&conn);
    }
    let network_watcher = cut_on_network_off(&conn, peer, network, state.no_auth);

    if conn.closed().is_none() {
        view(&state, &id, &conn, receiver, &out, cut).await;
    }
    drop(out);
    network_watcher.abort();
    // The writer sends the close frame, if any, then ends.
    let _ = writer.await;
    state.ws_hub.unregister_cut_only(&conn);
}

/// Closes `conn` with 4403 when it is off-machine and network access is, or
/// goes, off. Abort the returned task once the socket is done.
pub(crate) fn cut_on_network_off(
    conn: &WsConnection,
    peer: Option<IpAddr>,
    mut network: watch::Receiver<bool>,
    no_auth: bool,
) -> tokio::task::JoinHandle<()> {
    if crate::network::should_cut(peer, *network.borrow(), no_auth) {
        conn.sink().close(4403, "network access disabled");
    }
    let watched = conn.clone();
    tokio::spawn(async move {
        if no_auth || peer.map_or(true, |ip| ip.is_loopback()) {
            return;
        }
        while network.changed().await.is_ok() {
            if crate::network::should_cut(peer, *network.borrow(), no_auth) {
                watched.sink().close(4403, "network access disabled");
                break;
            }
        }
    })
}

/// Owns the socket's sending half. A close from the sink (revoke, expiry,
/// network) wins over anything queued and reports through `cut`. `send_limit` is
/// per message; a close frame has `SEND_TIMEOUT`.
pub(crate) async fn socket_writer(
    mut sender: SplitSink<WebSocket, Message>,
    mut out: mpsc::Receiver<Message>,
    mut closes: mpsc::UnboundedReceiver<WsCommand>,
    cut: oneshot::Sender<()>,
    send_limit: Duration,
) {
    let close = loop {
        let message = tokio::select! {
            biased;
            command = closes.recv() => break command,
            message = out.recv() => message,
        };
        let Some(message) = message else {
            // Finished; a close asked for meanwhile still goes out.
            break closes.try_recv().ok();
        };
        tokio::select! {
            biased;
            command = closes.recv() => break command,
            sent = tokio::time::timeout(send_limit, sender.send(message)) => {
                if !matches!(sent, Ok(Ok(()))) {
                    break None;
                }
            }
        }
    };
    if let Some(WsCommand::Close(code, reason)) = close {
        let frame = CloseFrame {
            code,
            reason: reason.into(),
        };
        let _ = tokio::time::timeout(SEND_TIMEOUT, sender.send(Message::Close(Some(frame)))).await;
        // Nobody may be listening any more.
        let _ = cut.send(());
    }
}

async fn send(out: &mpsc::Sender<Message>, event: &DeviceStreamEvent) -> bool {
    let Ok(text) = serde_json::to_string(event) else {
        return true;
    };
    out.send(Message::Text(text)).await.is_ok()
}

async fn send_code(out: &mpsc::Sender<Message>, code: String) -> bool {
    send(out, &DeviceStreamEvent::Error { code }).await
}

/// A problem with the device or its video.
async fn send_error(out: &mpsc::Sender<Message>, e: &DeviceError) -> bool {
    send_code(out, e.code().into()).await
}

async fn send_video(out: &mpsc::Sender<Message>, video: ViewerOut) -> bool {
    match video {
        ViewerOut::Frame(bytes) => out.send(Message::Binary(bytes)).await.is_ok(),
        ViewerOut::Config {
            codec,
            description,
            width,
            height,
        } => {
            let description = base64::engine::general_purpose::STANDARD.encode(description);
            send(
                out,
                &DeviceStreamEvent::Config {
                    codec,
                    description,
                    width,
                    height,
                },
            )
            .await
        }
        ViewerOut::Ended => true,
    }
}

/// Applies touches and input in order, apart from the video so that a slow
/// action doesn't stall it. Drops everything once the socket is being closed,
/// and lifts the finger at the end.
async fn apply_input(
    input: ViewerInput,
    conn: WsConnection,
    queue: Arc<InputQueue>,
    out: mpsc::Sender<Message>,
) {
    while let Some(message) = queue.pop().await {
        if conn.closed().is_some() {
            break;
        }
        let result = match message {
            DeviceViewerMessage::Touch { phase, x, y } => input.touch(phase, x, y).await,
            DeviceViewerMessage::Input { action } => input.input(action).await,
            DeviceViewerMessage::Visible { visible: false } => {
                input.release().await;
                Ok(())
            }
            _ => Ok(()),
        };
        if let Err(e) = result {
            // `input_` tells these from the video's errors.
            send_code(&out, format!("input_{}", e.code())).await;
        }
    }
    input.release().await;
}

fn streamable(device: Option<&Device>) -> bool {
    device.is_some_and(|d| d.status == DeviceStatus::Live)
}

async fn view(
    state: &AppState,
    id: &str,
    conn: &WsConnection,
    mut receiver: SplitStream<WebSocket>,
    out: &mpsc::Sender<Message>,
    mut cut: oneshot::Receiver<()>,
) {
    let devices = &state.devices;
    let mut changes = devices.subscribe();
    let mut device = match devices.find(id).await {
        Ok(device) => device,
        Err(e) => {
            send_error(out, &e).await;
            return;
        }
    };
    let mut viewer = devices.viewer(id);
    let queue = Arc::new(InputQueue::default());
    let applier = tokio::spawn(apply_input(
        viewer.input_handle(),
        conn.clone(),
        Arc::clone(&queue),
        out.clone(),
    ));
    let state_event = |d: &Device| DeviceStreamEvent::State {
        device: Box::new(d.clone()),
    };
    let mut open = send(out, &state_event(&device)).await;
    let mut video = Video::new();
    let mut resize: Option<(Instant, u32)> = None;

    while open {
        // Nothing is encoded until the viewer says it is visible.
        video.start(
            &viewer,
            streamable(Some(&device)) && !devices.is_stopping(id),
        );
        let resize_at = resize.map(|(at, _)| at);
        tokio::select! {
            _ = &mut cut => break,
            frame = receiver.next() => {
                // Once a close is under way, buffered frames are dropped.
                if conn.closed().is_some() {
                    break;
                }
                let text = match frame {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                // Unparseable frames are ignored: they may hold typed text.
                let Ok(message) = serde_json::from_str::<DeviceViewerMessage>(&text) else {
                    continue;
                };
                match message {
                    DeviceViewerMessage::Ack { seq, backlog } => viewer.ack(seq, backlog),
                    // Nothing on screen to keep: no need to let it settle.
                    DeviceViewerMessage::Size { long } if !viewer.watching() => {
                        resize = None;
                        viewer.resize(long);
                        video.reset();
                    }
                    DeviceViewerMessage::Size { long } => {
                        resize = Some((Instant::now() + SIZE_DEBOUNCE, long));
                    }
                    DeviceViewerMessage::Visible { visible } => {
                        viewer.set_visible(visible);
                        video.reset();
                        if !visible {
                            queue.push(message);
                        }
                    }
                    input => {
                        if !queue.push(input) {
                            open = send_code(out, "input_busy".into()).await;
                        }
                    }
                }
            }
            frame = viewer.next() => {
                if matches!(frame, ViewerOut::Ended) {
                    let error = video.ended();
                    // Stopping the device ends its video on purpose.
                    if streamable(devices.device(id).as_ref()) && !devices.is_stopping(id) {
                        open = send_error(out, &error).await;
                    }
                } else {
                    open = send_video(out, frame).await;
                }
            }
            waited = video.wait(), if video.pending() => {
                match waited {
                    Waited::Opened(Ok(subscription)) => viewer.adopt(subscription),
                    Waited::Opened(Err(e)) => {
                        video.failed(&e);
                        open = send_error(out, &e).await;
                    }
                    Waited::RetryDue => {}
                }
            }
            changed = changes.changed() => {
                if changed.is_err() {
                    break;
                }
                let now = changes.borrow_and_update().devices.iter().find(|d| d.id == id).cloned();
                match now {
                    Some(now) if now != device => {
                        if !streamable(Some(&now)) {
                            viewer.unwatch();
                        }
                        if streamable(Some(&device)) != streamable(Some(&now)) {
                            video.reset();
                        }
                        device = now;
                        open = send(out, &state_event(&device)).await;
                    }
                    Some(_) => {}
                    None => {
                        send_error(out, &DeviceError::NoSuchDevice).await;
                        break;
                    }
                }
            }
            () = tokio::time::sleep_until(resize_at.unwrap_or_else(Instant::now)), if resize.is_some() => {
                if let Some((_, long)) = resize.take() {
                    viewer.resize(long);
                    video.reset();
                }
            }
        }
    }
    // The applier drains what it has, then lifts the finger.
    queue.close();
    drop(viewer);
    let _ = applier.await;
}
