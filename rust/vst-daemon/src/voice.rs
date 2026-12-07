//! Opt-in, bounded forwarding to the local voice sidecar.
use crate::server::AppState;
use axum::{
    extract::DefaultBodyLimit,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;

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
async fn transcribe(Json(body): Json<Audio>) -> Response {
    forward("transcribe", Some(serde_json::to_value(body).unwrap())).await
}
async fn speak(Json(body): Json<Speech>) -> Response {
    forward("speak", Some(serde_json::to_value(body).unwrap())).await
}

async fn forward(path: &str, body: Option<serde_json::Value>) -> Response {
    let Some(port) = std::env::var("VST_VOICE_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|p| *p != 0)
    else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    forward_to(port, path, body).await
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
}
