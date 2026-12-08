//! Opt-in, bounded forwarding to the local voice sidecar.
use crate::server::AppState;
use axum::{
    extract::{
        ws::{Message, WebSocket},
        DefaultBodyLimit, Query, WebSocketUpgrade,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio_tungstenite::{connect_async_with_config, tungstenite as upstream};

const MAX_REQUEST: usize = (2_usize * 1024 * 1024).div_ceil(3) * 4 + 1024;
const MAX_RESPONSE: usize = 8 * 1024 * 1024;

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Audio {
    audio_b64: String,
}
#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Speech {
    text: String,
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/voice/health", get(health))
        .route("/voice/retranscribe", post(retranscribe))
        .route("/voice/stream", get(stream))
        .route("/voice/transcribe", post(transcribe))
        .route("/voice/speak", post(speak))
        .layer(DefaultBodyLimit::max(MAX_REQUEST))
        .layer(axum::middleware::map_response(secure_response))
}
async fn secure_response(mut response: Response) -> Response {
    response.headers_mut().insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        "nosniff".parse().unwrap(),
    );
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        "no-store".parse().unwrap(),
    );
    response
}

fn allowed_mime(path: &str, status: StatusCode, mime: &str) -> bool {
    let mime = mime.split(';').next().unwrap_or("").trim();
    if status.is_redirection() {
        return false;
    }
    if status.is_success() {
        if path == "speak" {
            mime.eq_ignore_ascii_case("audio/wav")
        } else {
            mime.eq_ignore_ascii_case("application/json")
        }
    } else {
        mime.eq_ignore_ascii_case("application/json") || mime.eq_ignore_ascii_case("text/plain")
    }
}

async fn health() -> Response {
    forward("health", None).await
}
async fn retranscribe(Json(body): Json<Audio>) -> Response {
    forward_json("retranscribe", &body).await
}
async fn transcribe(Json(body): Json<Audio>) -> Response {
    forward_json("transcribe", &body).await
}
async fn speak(Json(body): Json<Speech>) -> Response {
    forward_json("speak", &body).await
}
/// One adapter for every JSON POST the daemon forwards: serialize once,
/// hand to [`forward`] for the port gate and sidecar call.
async fn forward_json(path: &str, body: &impl Serialize) -> Response {
    forward(path, Some(serde_json::to_value(body).unwrap())).await
}

fn voice_port() -> Option<u16> {
    std::env::var("VST_VOICE_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|p| *p != 0)
}

/// One adapter for the opt-in gate: every voice route runs only when the
/// loopback sidecar port is configured, and reports 503 otherwise.
fn port_or_unavailable() -> Result<u16, Response> {
    voice_port().ok_or_else(|| StatusCode::SERVICE_UNAVAILABLE.into_response())
}

async fn forward(path: &str, body: Option<serde_json::Value>) -> Response {
    let port = match port_or_unavailable() {
        Ok(port) => port,
        Err(unavailable) => return unavailable,
    };
    forward_to(port, path, body).await
}

/// Project vocabulary for the stream, carried browser → daemon as a query
/// param (native WebSocket has no headers) and daemon → sidecar as the
/// `X-VST-Voice-Hotwords` upgrade header. Opaque here; the sidecar decodes
/// tolerantly and treats missing/invalid as no hotwords.
#[derive(Deserialize)]
struct StreamParams {
    hotwords: Option<String>,
}

async fn stream(ws: WebSocketUpgrade, Query(params): Query<StreamParams>) -> Response {
    let port = match port_or_unavailable() {
        Ok(port) => port,
        Err(unavailable) => return unavailable,
    };
    stream_to(ws, port, params.hotwords).await
}

async fn stream_to(ws: WebSocketUpgrade, port: u16, hotwords: Option<String>) -> Response {
    let config = upstream::protocol::WebSocketConfig {
        max_message_size: Some(128 * 1024),
        max_frame_size: Some(128 * 1024),
        ..Default::default()
    };
    let url = format!("ws://127.0.0.1:{port}/voice/stream");
    let mut upgrade = axum::http::Request::builder().uri(url);
    if let Some(hotwords) = hotwords.filter(|h| !h.is_empty() && h.len() <= 4096) {
        upgrade = upgrade.header("x-vst-voice-hotwords", hotwords);
    }
    let Ok(request) = upgrade.body(()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(Ok((sidecar, _))) = tokio::time::timeout(
        Duration::from_secs(5),
        connect_async_with_config(request, Some(config), false),
    )
    .await
    else {
        return StatusCode::BAD_GATEWAY.into_response();
    };

    ws.max_message_size(1275)
        .max_frame_size(1275)
        .on_upgrade(move |browser| async move {
            let _ = tokio::time::timeout(Duration::from_secs(115), relay(browser, sidecar)).await;
        })
        .into_response()
}

async fn relay(
    mut browser: WebSocket,
    mut sidecar: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    loop {
        tokio::select! {
            input = browser.recv() => {
                let frame = match input {
                    Some(Ok(Message::Binary(data))) => upstream::Message::Binary(data),
                    Some(Ok(Message::Text(text))) => upstream::Message::Text(text),
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => return,
                };
                if sidecar.send(frame).await.is_err() {
                    return;
                }
            }
            output = sidecar.next() => {
                let frame = match output {
                    Some(Ok(upstream::Message::Text(text))) => Message::Text(text),
                    Some(Ok(upstream::Message::Ping(_) | upstream::Message::Pong(_))) => continue,
                    _ => break,
                };
                if browser.send(frame).await.is_err() {
                    return;
                }
            }
        }
    }
    let _ = browser.send(Message::Close(None)).await;
}

fn client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(40))
            .build()
            .expect("voice HTTP client")
    })
}

async fn forward_to(port: u16, path: &str, body: Option<serde_json::Value>) -> Response {
    let client = client();
    let url = format!("http://127.0.0.1:{port}/voice/{path}");
    let request = match body {
        Some(body) => client.post(url).json(&body),
        None => client.get(url),
    };
    let Ok(mut response) = request.send().await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let status = response.status();
    if response
        .content_length()
        .is_some_and(|n| n > MAX_RESPONSE as u64)
    {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .cloned();
    if !content_type
        .as_ref()
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| allowed_mime(path, status, v))
    {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= MAX_RESPONSE => {
                bytes.extend_from_slice(&chunk);
            }
            Ok(Some(_)) | Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
            Ok(None) => break,
        }
    }
    let mut result = (status, bytes).into_response();
    if let Some(value) = content_type {
        result
            .headers_mut()
            .insert(axum::http::header::CONTENT_TYPE, value);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn response_types_and_redirects_are_restricted() {
        assert!(allowed_mime("speak", StatusCode::OK, "audio/wav"));
        assert!(allowed_mime(
            "health",
            StatusCode::OK,
            "application/json; charset=utf-8"
        ));
        assert!(allowed_mime("speak", StatusCode::BAD_REQUEST, "text/plain"));
        assert!(!allowed_mime("health", StatusCode::OK, "audio/wav"));
        assert!(!allowed_mime("speak", StatusCode::OK, "text/html"));
        assert!(!allowed_mime(
            "speak",
            StatusCode::FOUND,
            "application/json"
        ));
    }
    #[tokio::test]
    async fn forwarding_rejects_html_and_redirects_and_accepts_wav() {
        let port = mockito::server_address().port();
        let html = mockito::mock("GET", "/voice/health")
            .with_status(200)
            .with_header("content-type", "text/html")
            .with_body("<script>bad()</script>")
            .create();
        assert_eq!(
            forward_to(port, "health", None).await.status(),
            StatusCode::BAD_GATEWAY
        );
        html.assert();
        drop(html);
        let redirect = mockito::mock("GET", "/voice/health")
            .with_status(302)
            .with_header("location", "/voice/speak")
            .with_header("content-type", "application/json")
            .create();
        assert_eq!(
            forward_to(port, "health", None).await.status(),
            StatusCode::BAD_GATEWAY
        );
        redirect.assert();
        let wav = mockito::mock("POST", "/voice/speak")
            .match_body(mockito::Matcher::Json(serde_json::json!({"text":"hello"})))
            .with_status(200)
            .with_header("content-type", "audio/wav")
            .with_body("wave")
            .create();
        assert_eq!(
            forward_to(port, "speak", Some(serde_json::json!({"text":"hello"})))
                .await
                .status(),
            StatusCode::OK
        );
        wav.assert();
    }
    #[tokio::test]
    async fn relay_forwards_one_recording_and_final() {
        let local = || tokio::net::TcpListener::bind("127.0.0.1:0");
        let listener = local().await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let upstream = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
            socket
                .send(upstream::Message::Text(r#"{"type":"ready"}"#.into()))
                .await
                .unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap(),
                upstream::Message::Binary(vec![1])
            );
            assert_eq!(
                socket.next().await.unwrap().unwrap().into_text().unwrap(),
                r#"{"type":"finish"}"#
            );
            socket
                .send(upstream::Message::Text(r#"{"type":"final"}"#.into()))
                .await
                .unwrap();
            socket.close(None).await.unwrap();
        });
        let listener = local().await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let app = Router::new().route("/api/voice/stream", get(move |ws| stream_to(ws, port)));
            axum::serve(listener, app).await.unwrap();
        });
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            let (mut client, _) =
                tokio_tungstenite::connect_async(format!("ws://{address}/api/voice/stream"))
                    .await
                    .unwrap();
            assert_eq!(
                client.next().await.unwrap().unwrap().into_text().unwrap(),
                r#"{"type":"ready"}"#
            );
            client
                .send(upstream::Message::Binary(vec![1]))
                .await
                .unwrap();
            client
                .send(upstream::Message::Text(r#"{"type":"finish"}"#.into()))
                .await
                .unwrap();
            assert_eq!(
                client.next().await.unwrap().unwrap().into_text().unwrap(),
                r#"{"type":"final"}"#
            );
            assert!(matches!(
                client.next().await.unwrap().unwrap(),
                upstream::Message::Close(_)
            ));
            upstream.await.unwrap();
        })
        .await;
        server.abort();
        result.unwrap();
    }
}
