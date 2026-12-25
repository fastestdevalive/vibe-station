//! The bytes through a tunnel: flow control and how each side ends.

#[path = "common/forward.rs"]
mod forward;

use std::sync::Arc;
use std::time::Duration;

use forward::*;
use futures::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message;
use vst_types::domain::TokenScope;

const TOTAL: usize = 50 * MIB;

async fn listen() -> (TcpListener, u16) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    (listener, port)
}

fn byte(at: usize) -> u8 {
    (at % 251) as u8
}

fn pattern(from: usize, len: usize) -> Vec<u8> {
    (from..from + len).map(byte).collect()
}

async fn read_pattern(stream: &mut (impl AsyncReadExt + Unpin), total: usize) {
    let mut buffer = vec![0; KIB64];
    let mut at = 0;
    while at < total {
        let n = stream.read(&mut buffer).await.unwrap();
        assert!(n > 0, "ended at {at}");
        assert!(buffer[..n] == pattern(at, n), "bytes differ near {at}");
        at += n;
    }
}

async fn write_pattern(stream: &mut (impl AsyncWriteExt + Unpin), total: usize) {
    for at in (0..total).step_by(KIB64) {
        let part = pattern(at, KIB64.min(total - at));
        stream.write_all(&part).await.unwrap();
    }
}

async fn tunnel_to(port: u16) -> (Daemon, String, Socket) {
    let d = daemon().await;
    let token = d.token(TokenScope::Tauri);
    d.auth.set_port_allowed(token_id(&token), port, true);
    let socket = d.open(&token, port).await;
    (d, token, socket)
}

/// The phone's side, keeping to the protocol and checking the daemon does.
#[derive(Default)]
struct Phone {
    sent: usize,
    confirmed: usize,
    received: usize,
    acked: usize,
}

impl Phone {
    async fn upload(&mut self, socket: &mut Socket) {
        while self.sent < TOTAL && self.sent + KIB64 - self.confirmed <= MIB {
            let part = pattern(self.sent, KIB64.min(TOTAL - self.sent));
            self.sent += part.len();
            socket.send(Message::Binary(part)).await.unwrap();
        }
    }

    fn take(&mut self, message: Message) {
        match message {
            Message::Binary(data) => {
                assert!(data == pattern(self.received, data.len()), "bytes differ");
                self.received += data.len();
                assert!(self.received - self.acked <= MIB, "more than a window");
            }
            Message::Text(text) => {
                let json: serde_json::Value = serde_json::from_str(&text).unwrap();
                let total = json["got"].as_u64().unwrap() as usize;
                assert!(total >= self.confirmed && total <= self.sent);
                self.confirmed = total;
            }
            Message::Ping(_) | Message::Pong(_) => {}
            other => panic!("unexpected {other:?}"),
        }
    }

    async fn ack(&mut self, socket: &mut Socket) {
        if self.received > self.acked {
            self.acked = self.received;
            socket.send(got(self.acked)).await.unwrap();
        }
    }
}

#[tokio::test]
async fn both_directions_full_at_once_and_fifty_mib_each_way() {
    let (listener, port) = listen().await;
    let read_now = Arc::new(Notify::new());
    let gate = read_now.clone();
    let server = tokio::spawn(async move {
        // The first connection is the tunnel's; `/health` is left unanswered.
        let (stream, _) = listener.accept().await.unwrap();
        let (mut read, mut write) = stream.into_split();
        let writing = tokio::spawn(async move {
            write_pattern(&mut write, TOTAL).await;
            write
        });
        gate.notified().await;
        read_pattern(&mut read, TOTAL).await;
        writing.await.unwrap();
    });

    let (_d, _, mut socket) = tunnel_to(port).await;
    let mut phone = Phone::default();
    // The server reads nothing and the phone confirms nothing: both fill up.
    loop {
        phone.upload(&mut socket).await;
        match tokio::time::timeout(Duration::from_millis(500), socket.next()).await {
            Ok(message) => phone.take(message.unwrap().unwrap()),
            Err(_) => break,
        }
    }
    assert_eq!(
        phone.received, MIB,
        "the daemon read one window and stopped"
    );
    let stalled = phone.confirmed;
    assert!(
        stalled < 16 * MIB,
        "only what the server's socket took: {stalled}"
    );
    assert!(phone.sent <= stalled + MIB);

    // Confirmations get through behind a full upload queue.
    while phone.received < 8 * MIB {
        phone.ack(&mut socket).await;
        phone.take(next(&mut socket).await);
    }

    read_now.notify_one();
    while phone.received < TOTAL || phone.sent < TOTAL {
        phone.upload(&mut socket).await;
        phone.ack(&mut socket).await;
        phone.take(next(&mut socket).await);
    }
    tokio::time::timeout(Duration::from_secs(20), server)
        .await
        .expect("the server read it all")
        .unwrap();
}

#[tokio::test]
async fn too_much_or_bad_data_from_the_phone_closes_with_1008() {
    let app = server(Health::NotFound).await;
    let (d, token, mut socket) = tunnel_to(app.port).await;

    socket
        .send(Message::Binary(vec![0; KIB64 + 1]))
        .await
        .unwrap();
    assert_eq!(close_code(&mut socket).await, 1008);

    let mut socket = d.open(&token, app.port).await;
    socket.send(Message::Text("hi".into())).await.unwrap();
    assert_eq!(close_code(&mut socket).await, 1008);

    // A server that never reads: past the window nothing is confirmed.
    let (listener, port) = listen().await;
    let _server = tokio::spawn(async move {
        let mut held = Vec::new();
        loop {
            held.push(listener.accept().await.unwrap());
        }
    });
    d.auth.set_port_allowed(token_id(&token), port, true);
    let mut socket = d.open(&token, port).await;
    // A phone that ignores the window.
    let blast = async {
        for _ in 0..512 {
            socket.send(Message::Binary(vec![0; KIB64])).await.unwrap();
        }
    };
    tokio::time::timeout(Duration::from_secs(20), blast)
        .await
        .expect("the daemon keeps reading");
    assert_eq!(close_code(&mut socket).await, 1008);
}

#[tokio::test]
async fn the_phone_leaving_closes_a_quiet_server_connection() {
    let app = server(Health::NotFound).await;
    let (_d, _, mut socket) = tunnel_to(app.port).await;
    round_trip(&mut socket).await;
    socket.close(None).await.unwrap();
    assert!(matches!(next(&mut socket).await, Message::Close(_)));
    app.wait_open(0).await;
}

#[tokio::test]
async fn the_server_ending_loses_no_byte_and_gives_1000() {
    let (listener, port) = listen().await;
    tokio::spawn(async move {
        // The first connection is the tunnel's; `/health` is left unanswered.
        let (mut stream, _) = listener.accept().await.unwrap();
        write_pattern(&mut stream, 5 * MIB).await;
    });
    let (_d, _, mut socket) = tunnel_to(port).await;
    let (bytes, code) = read_to_close(&mut socket).await;
    assert_eq!(code, 1000);
    assert!(bytes == pattern(0, 5 * MIB), "{} bytes", bytes.len());
}

#[tokio::test]
async fn an_early_answer_arrives_while_the_upload_is_still_going() {
    let (listener, port) = listen().await;
    let done = Arc::new(Notify::new());
    let release = done.clone();
    let answer = b"HTTP/1.1 413 Payload Too Large\r\ncontent-length: 0\r\n\r\n";
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut first = [0; 1024];
        stream.read_exact(&mut first).await.unwrap();
        stream.write_all(answer).await.unwrap();
        stream.shutdown().await.unwrap();
        // Held open without reading, so the upload stays stuck.
        release.notified().await;
    });

    let (_d, _, mut socket) = tunnel_to(port).await;
    let mut phone = Phone::default();
    let mut bytes = Vec::new();
    phone.upload(&mut socket).await;
    let code = loop {
        match next(&mut socket).await {
            Message::Binary(data) => bytes.extend(data),
            Message::Close(Some(frame)) => break u16::from(frame.code),
            other => {
                phone.take(other);
                phone.upload(&mut socket).await;
            }
        }
    };
    assert_eq!((bytes.as_slice(), code), (&answer[..], 1000));
    done.notify_one();
}

#[tokio::test]
async fn an_ipv6_only_server_and_a_websocket_work() {
    let listener = TcpListener::bind("[::1]:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                while let Some(Ok(message @ Message::Text(_))) = socket.next().await {
                    socket.send(message).await.unwrap();
                }
            });
        }
    });
    let (_d, _, mut tunnel) = tunnel_to(port).await;

    // Stand in for the app: a local stream carried by the tunnel.
    let (local, far) = tokio::io::duplex(KIB64);
    let (mut read, mut write) = tokio::io::split(far);
    tokio::spawn(async move {
        let mut buffer = vec![0; 4096];
        let mut received = 0;
        loop {
            tokio::select! {
                n = read.read(&mut buffer) => match n {
                    Ok(n @ 1..) => tunnel.send(Message::Binary(buffer[..n].to_vec())).await.unwrap(),
                    _ => break,
                },
                message = tunnel.next() => match message {
                    Some(Ok(Message::Binary(data))) => {
                        received += data.len();
                        tunnel.send(got(received)).await.unwrap();
                        write.write_all(&data).await.unwrap();
                    }
                    Some(Ok(_)) => {}
                    _ => break,
                },
            }
        }
    });
    let url = format!("ws://localhost:{port}/");
    let (mut socket, _) = tokio_tungstenite::client_async(url, local).await.unwrap();
    socket.send(Message::Text("live".into())).await.unwrap();
    let echoed = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .unwrap();
    assert_eq!(echoed.unwrap().unwrap(), Message::Text("live".into()));
}
