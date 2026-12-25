//! The server behind a tunnel gets the phone's bytes and nothing of ours.

#[path = "common/forward.rs"]
mod forward;

use forward::*;
use futures::SinkExt;
use tokio_tungstenite::tungstenite::Message;

#[tokio::test]
async fn neither_the_token_nor_a_cookie_reaches_the_server() {
    let d = daemon().await;
    let app = server(Health::NotFound).await;
    let token = d.sign_in(60_000);
    assert_eq!(d.allow(&token, app.port).await.0, 200);
    let bearer = format!("Bearer {token}");
    let cookie = format!("vst-session={token}");
    let port = format!("port={}", app.port);
    let mut socket = d
        .upgrade(&port, &[("authorization", &bearer), ("cookie", &cookie)])
        .await
        .unwrap();
    expect_open(&mut socket).await;

    let request = b"GET /page HTTP/1.1\r\nhost: localhost\r\n\r\n".to_vec();
    socket.send(Message::Binary(request.clone())).await.unwrap();
    assert!(matches!(next(&mut socket).await, Message::Binary(echo) if echo == request));
    socket.close(None).await.unwrap();
    app.wait_open(0).await;

    let connections = app.connections.lock().unwrap().clone();
    assert!(connections.contains(&request), "the bytes arrive unchanged");
    for seen in connections {
        let text = String::from_utf8_lossy(&seen).to_lowercase();
        for secret in ["authorization", "cookie", "vst-session", token_id(&token)] {
            assert!(!text.contains(&secret.to_lowercase()), "leaked");
        }
    }
}
