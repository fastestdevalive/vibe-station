//! Optional loopback-only voice service. Engines are supplied by the embedding application.
pub mod loader;
pub mod model;
#[cfg(feature = "onnx")]
pub mod onnx;
#[cfg(feature = "opus-stream")]
mod stream;
#[cfg(feature = "onnx")]
pub mod tts;

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{future::Future, net::SocketAddr, pin::Pin, sync::Arc, time::Duration};

pub const MAX_AUDIO_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TEXT_BYTES: usize = 16 * 1024;
const MAX_SPEAK_BYTES: usize = 512;
pub const MAX_WAV_BYTES: usize = 8 * 1024 * 1024;
const MAX_AUDIO_BASE64_BYTES: usize = MAX_AUDIO_BYTES.div_ceil(3) * 4;
const TIMEOUT: Duration = Duration::from_secs(30);
pub type EngineFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// Validate a verified-model asset path for FFI: must exist, be UTF-8, and
/// contain no NUL. Single owner for the `onnx.rs`/`tts.rs` checkers.
#[cfg(feature = "onnx")]
pub(crate) fn checked_path(path: &std::path::Path) -> Result<String, String> {
    if !path.is_file() {
        return Err("model file missing".into());
    }
    let value = path.to_str().ok_or("model path is not UTF-8")?;
    if value.contains('\0') {
        return Err("invalid model path".into());
    }
    Ok(value.to_owned())
}

#[derive(Clone, Debug, Serialize)]
pub struct Health {
    pub ok: bool,
    pub models_loaded: bool,
    pub manifest_id: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct Transcript {
    pub text: String,
    pub confidence: Option<f32>,
    pub model_id: String,
    pub is_draft: bool,
}
/// Implementations must not block the async executor and should stop work when their future is dropped.
pub trait VoiceEngine: Send + Sync + 'static {
    fn health(&self) -> Health;
    fn transcribe(&self, pcm16: Vec<u8>) -> EngineFuture<'_, Transcript>;
    /// Transcribe with native contextual hotwords (e.g. Parakeet hotword
    /// biasing). The default ignores hotwords and runs plain [`Self::transcribe`].
    /// Implementations that support native hotwords override this; they must
    /// not apply text-correction heuristics to the result.
    fn transcribe_with_hotwords(
        &self,
        pcm16: Vec<u8>,
        hotwords: Vec<String>,
    ) -> EngineFuture<'_, Transcript> {
        let _ = hotwords;
        self.transcribe(pcm16)
    }
    fn speak(&self, text: String) -> EngineFuture<'_, Vec<u8>>;
    fn retry_available(&self) -> bool {
        false
    }
    fn retranscribe(&self, _: Vec<u8>) -> EngineFuture<'_, Transcript> {
        Box::pin(async { Err("desktop voice model is not configured".into()) })
    }
}
#[derive(Deserialize)]
struct TranscribeRequest {
    audio_b64: String,
}
#[derive(Deserialize)]
struct SpeakRequest {
    text: String,
}
fn error(status: StatusCode, message: &'static str) -> Response {
    (status, Json(ErrorBody { error: message })).into_response()
}
#[derive(Serialize)]
struct ErrorBody {
    error: &'static str,
}
#[derive(Serialize)]
struct ReadyResponse {
    #[serde(flatten)]
    health: Health,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    retranscribe: bool,
}
async fn health(State(engine): State<Arc<dyn VoiceEngine>>) -> Json<ReadyResponse> {
    Json(ReadyResponse {
        health: engine.health(),
        retranscribe: engine.retry_available(),
    })
}
async fn retranscribe(
    State(engine): State<Arc<dyn VoiceEngine>>,
    Json(req): Json<TranscribeRequest>,
) -> Response {
    if !engine.retry_available() {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "desktop voice model unavailable",
        );
    }
    let audio = match decode_audio(req) {
        Ok(audio) => audio,
        Err((status, message)) => return error(status, message),
    };
    transcript_response(validate_transcript(engine.retranscribe(audio)).await)
}
async fn transcribe(
    State(engine): State<Arc<dyn VoiceEngine>>,
    Json(req): Json<TranscribeRequest>,
) -> Response {
    if !engine.health().models_loaded {
        return error(StatusCode::SERVICE_UNAVAILABLE, "voice models unavailable");
    }
    let audio = match decode_audio(req) {
        Ok(audio) => audio,
        Err((status, message)) => return error(status, message),
    };
    transcript_response(recognize(engine.as_ref(), audio).await)
}
fn decode_audio(req: TranscribeRequest) -> Result<Vec<u8>, (StatusCode, &'static str)> {
    if req.audio_b64.len() > MAX_AUDIO_BASE64_BYTES {
        return Err((StatusCode::PAYLOAD_TOO_LARGE, "audio too large"));
    }
    let Ok(audio) = STANDARD.decode(req.audio_b64) else {
        return Err((StatusCode::BAD_REQUEST, "invalid base64"));
    };
    if audio.len() > MAX_AUDIO_BYTES {
        return Err((StatusCode::PAYLOAD_TOO_LARGE, "audio too large"));
    }
    if audio.is_empty() || audio.len() % 2 != 0 {
        return Err((StatusCode::BAD_REQUEST, "invalid PCM16 audio"));
    }
    Ok(audio)
}
fn transcript_response(result: Result<Transcript, (StatusCode, &'static str)>) -> Response {
    match result {
        Ok(result) => Json(result).into_response(),
        Err((status, message)) => error(status, message),
    }
}
async fn recognize(
    engine: &dyn VoiceEngine,
    audio: Vec<u8>,
) -> Result<Transcript, (StatusCode, &'static str)> {
    validate_transcript(engine.transcribe(audio)).await
}
#[cfg(feature = "opus-stream")]
pub(crate) async fn recognize_with_hotwords(
    engine: &dyn VoiceEngine,
    audio: Vec<u8>,
    hotwords: Vec<String>,
) -> Result<Transcript, (StatusCode, &'static str)> {
    validate_transcript(engine.transcribe_with_hotwords(audio, hotwords)).await
}
/// Project vocabulary carried on the stream upgrade as standard-base64 JSON.
/// Missing or invalid headers mean no hotwords, never an error.
#[cfg(feature = "opus-stream")]
pub(crate) fn decode_hotwords_header(headers: &axum::http::HeaderMap) -> Vec<String> {
    let Some(value) = headers
        .get("x-vst-voice-hotwords")
        .and_then(|v| v.to_str().ok())
    else {
        return Vec::new();
    };
    let Ok(json) = STANDARD.decode(value) else {
        return Vec::new();
    };
    let Ok(words) = serde_json::from_slice::<Vec<String>>(&json) else {
        return Vec::new();
    };
    words
        .into_iter()
        .map(|w| w.trim().to_string())
        .filter(|w| !w.is_empty())
        .take(50)
        .collect()
}
async fn validate_transcript(
    result: EngineFuture<'_, Transcript>,
) -> Result<Transcript, (StatusCode, &'static str)> {
    match tokio::time::timeout(TIMEOUT, result).await {
        Ok(Ok(mut result))
            if result.text.len() <= MAX_TEXT_BYTES
                && result.model_id.len() <= 1024
                && result
                    .confidence
                    .map_or(true, |v| v.is_finite() && (0.0..=1.0).contains(&v)) =>
        {
            result.is_draft = true;
            Ok(result)
        }
        Ok(Ok(_)) => Err((StatusCode::BAD_GATEWAY, "invalid engine response")),
        Ok(Err(_)) => Err((StatusCode::BAD_GATEWAY, "engine failed")),
        Err(_) => Err((StatusCode::GATEWAY_TIMEOUT, "engine timed out")),
    }
}
async fn speak(
    State(engine): State<Arc<dyn VoiceEngine>>,
    Json(req): Json<SpeakRequest>,
) -> Response {
    if !engine.health().models_loaded {
        return error(StatusCode::SERVICE_UNAVAILABLE, "voice models unavailable");
    }
    if req.text.trim().is_empty() || req.text.len() > MAX_SPEAK_BYTES || req.text.contains('\0') {
        return error(StatusCode::BAD_REQUEST, "invalid text");
    }
    match tokio::time::timeout(TIMEOUT, engine.speak(req.text)).await {
        Ok(Ok(wav))
            if wav.len() <= MAX_WAV_BYTES
                && wav.len() >= 12
                && &wav[..4] == b"RIFF"
                && &wav[8..12] == b"WAVE" =>
        {
            ([(header::CONTENT_TYPE, "audio/wav")], Body::from(wav)).into_response()
        }
        Ok(Ok(_)) => error(StatusCode::BAD_GATEWAY, "invalid engine response"),
        Ok(Err(_)) => error(StatusCode::BAD_GATEWAY, "engine failed"),
        Err(_) => error(StatusCode::GATEWAY_TIMEOUT, "engine timed out"),
    }
}
/// Mount the sidecar HTTP and WebSocket routes.
pub fn router(engine: Arc<dyn VoiceEngine>) -> Router {
    let routes = Router::new()
        .route("/voice/health", get(health))
        .route("/voice/retranscribe", post(retranscribe))
        .route("/voice/transcribe", post(transcribe))
        .route("/voice/speak", post(speak));
    #[cfg(feature = "opus-stream")]
    let routes = routes.route("/voice/stream", get(stream::upgrade));
    #[cfg(not(feature = "opus-stream"))]
    let routes = routes.route(
        "/voice/stream",
        get(|| async { error(StatusCode::NOT_IMPLEMENTED, "streaming unsupported") }),
    );
    routes
        .layer(DefaultBodyLimit::max(MAX_AUDIO_BASE64_BYTES + 1024))
        .with_state(engine)
}
/// Bind only to a loopback address; port zero allows an OS-assigned port.
///
/// # Errors
/// Returns an error for a non-loopback address or if binding fails.
pub async fn bind(addr: SocketAddr) -> std::io::Result<tokio::net::TcpListener> {
    if !addr.ip().is_loopback() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "voice must bind to loopback",
        ));
    }
    tokio::net::TcpListener::bind(addr).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use tower::ServiceExt;
    struct Fake {
        ready: bool,
    }
    impl VoiceEngine for Fake {
        fn health(&self) -> Health {
            Health {
                ok: true,
                models_loaded: self.ready,
                manifest_id: "scaffold".into(),
            }
        }
        fn transcribe(&self, _: Vec<u8>) -> EngineFuture<'_, Transcript> {
            Box::pin(async {
                Ok(Transcript {
                    text: "hello".into(),
                    confidence: None,
                    model_id: "fake".into(),
                    is_draft: false,
                })
            })
        }
        fn speak(&self, _: String) -> EngineFuture<'_, Vec<u8>> {
            Box::pin(async { Ok(b"RIFF\x04\x00\x00\x00WAVE".to_vec()) })
        }
    }
    async fn request(path: &str, body: Option<&str>) -> Response {
        let mut req = Request::builder().uri(path);
        if body.is_some() {
            req = req
                .method("POST")
                .header("content-type", "application/json");
        }
        router(Arc::new(Fake { ready: true }))
            .oneshot(req.body(Body::from(body.unwrap_or("").to_owned())).unwrap())
            .await
            .unwrap()
    }
    #[tokio::test]
    async fn upload_requires_ready_models_and_respects_size_limit() {
        let request = || {
            Request::builder()
                .uri("/voice/transcribe")
                .method("POST")
                .header("content-type", "application/json")
        };
        let response = router(Arc::new(Fake { ready: false }))
            .oneshot(
                request()
                    .body(Body::from(r#"{"audio_b64":"AAA="}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);

        let body =
            serde_json::json!({ "audio_b64": STANDARD.encode(vec![0; MAX_AUDIO_BYTES + 2]) });
        let response = router(Arc::new(Fake { ready: true }))
            .oneshot(request().body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn contract_and_limits() {
        let res = request("/voice/health", None).await;
        assert_eq!(res.status(), StatusCode::OK);
        let health: serde_json::Value =
            serde_json::from_slice(&to_bytes(res.into_body(), 1024).await.unwrap()).unwrap();
        assert_eq!(health["models_loaded"], true);
        let res = request("/voice/transcribe", Some(r#"{"audio_b64":"AAA="}"#)).await;
        let value: serde_json::Value =
            serde_json::from_slice(&to_bytes(res.into_body(), 1024).await.unwrap()).unwrap();
        assert_eq!(value["is_draft"], true);
        assert!(value["confidence"].is_null());
        assert_eq!(
            request("/voice/transcribe", Some(r#"{"audio_b64":"AA=="}"#))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        let res = request("/voice/speak", Some(r#"{"text":"hello"}"#)).await;
        assert_eq!(res.headers()[header::CONTENT_TYPE], "audio/wav");
        assert_eq!(
            request("/voice/stream", None).await.status(),
            if cfg!(feature = "opus-stream") {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::NOT_IMPLEMENTED
            }
        );
        assert!(bind("0.0.0.0:0".parse().unwrap()).await.is_err());
    }
    #[cfg(feature = "opus-stream")]
    #[tokio::test]
    async fn opus_stream_returns_one_editable_final() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{connect_async, tungstenite::Message};

        let listener = bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router(Arc::new(Fake { ready: true })))
                .await
                .unwrap();
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            let url = format!("ws://{addr}/voice/stream");
            let (mut client, _) = connect_async(url).await.unwrap();
            let ready = client.next().await.unwrap().unwrap();
            assert_eq!(ready.to_text().unwrap(), r#"{"type":"ready"}"#);

            let mut encoder =
                opus::Encoder::new(16_000, opus::Channels::Mono, opus::Application::Voip).unwrap();
            let packet = encoder.encode_vec(&[0; 320], 1275).unwrap();
            client.send(Message::Binary(packet)).await.unwrap();
            client
                .send(Message::Text(r#"{"type":"finish"}"#.into()))
                .await
                .unwrap();

            let final_frame = client.next().await.unwrap().unwrap();
            let value: serde_json::Value =
                serde_json::from_str(final_frame.to_text().unwrap()).unwrap();
            assert_eq!(value["type"], "final");
            assert_eq!(value["text"], "hello");
            assert_eq!(value["is_draft"], true);
            assert!(matches!(
                client.next().await.unwrap().unwrap(),
                Message::Close(_)
            ));
        })
        .await
        .unwrap();
        server.abort();
    }
}
