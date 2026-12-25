//! Thin REST handlers for devices. Each parses, calls the owner
//! (`vst_devices::DeviceService`) and serialises. Mounted under `/api`.
//! Control routes are in [`crate::device_control`].

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use vst_devices::DeviceError;
use vst_types::devices::{DeviceHolder, DeviceInputRequest, DeviceSettings, DeviceStopRequest};

use crate::server::{caller_session_id, AppState};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/devices", get(list))
        .route("/devices/settings", get(settings).put(put_settings))
        .route("/devices/:id/start", post(start))
        .route("/devices/:id/cancel-start", post(cancel_start))
        .route("/devices/:id/stop", post(stop))
        .route("/devices/:id/input", post(input))
        .route("/devices/:id/ui", get(ui))
        .route(
            "/devices/:id/screenshot",
            get(screenshot).post(crate::device_capture::save_screenshot),
        )
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": code, "message": message })),
    )
        .into_response()
}

fn status(e: &DeviceError) -> StatusCode {
    use DeviceError as E;
    match e {
        E::NoSuchDevice | E::NoSuchElement => StatusCode::NOT_FOUND,
        E::NotAllowed | E::NotYours | E::AgentsNotAllowed => StatusCode::FORBIDDEN,
        E::ToolingMissing(_) => StatusCode::SERVICE_UNAVAILABLE,
        E::BadPath(_) | E::BadPackage(_) | E::Invalid(_) => StatusCode::BAD_REQUEST,
        E::Failed(_) | E::NotSaved => StatusCode::INTERNAL_SERVER_ERROR,
        E::AlreadyRunning
        | E::Held(_)
        | E::UserTookOver
        | E::ControlEnded
        | E::NoAgent
        | E::NotLive
        | E::AlreadyRecording
        | E::NotRecording
        | E::Locked
        | E::NotStoppable
        | E::NoElementInfo
        | E::ElementsUnavailable
        | E::Unsupported
        | E::TooManyStreams => StatusCode::CONFLICT,
    }
}

/// The error answer. A `held` one names the holder and carries it.
pub(crate) async fn refusal(state: &AppState, e: &DeviceError) -> Response {
    let DeviceError::Held(holder) = e else {
        return error(status(e), e.code(), &e.to_string());
    };
    let who = match &**holder {
        DeviceHolder::Agent { session_id, .. } => {
            let found = state.store.find_session(session_id).await;
            let name = found.and_then(|(_, s)| s.name);
            format!("The agent \"{}\"", name.as_deref().unwrap_or(session_id))
        }
        DeviceHolder::User { .. } => "The user".into(),
    };
    let body = serde_json::json!({
        "error": e.code(),
        "message": format!("{who} is using this device"),
        "holder": holder,
    });
    (status(e), Json(body)).into_response()
}

pub(crate) async fn reply<T: serde::Serialize>(
    state: &AppState,
    result: Result<T, DeviceError>,
) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(e) => refusal(state, &e).await,
    }
}

/// The calling agent's session, or `None` for the user. An unknown id is
/// refused before it can own anything.
#[allow(clippy::result_large_err)]
pub(crate) async fn caller<'a>(
    state: &AppState,
    headers: &'a HeaderMap,
) -> Result<Option<&'a str>, Response> {
    let Some(id) = caller_session_id(headers) else {
        return Ok(None);
    };
    match state.store.find_session(id).await {
        Some(_) => Ok(Some(id)),
        None => Err(error(
            StatusCode::FORBIDDEN,
            "not_allowed",
            "Unknown session",
        )),
    }
}

pub(crate) fn user_only(headers: &HeaderMap) -> Result<(), Box<Response>> {
    match caller_session_id(headers) {
        None => Ok(()),
        Some(_) => Err(Box::new(error(
            StatusCode::FORBIDDEN,
            "user_only",
            "Only you can do this",
        ))),
    }
}

async fn list(State(state): State<AppState>) -> Response {
    Json(state.devices.list().await).into_response()
}

async fn start(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    match caller(&state, &headers).await {
        Ok(agent) => reply(&state, state.devices.start(&id, agent).await).await,
        Err(refused) => refused,
    }
}

async fn cancel_start(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let agent = match caller(&state, &headers).await {
        Ok(agent) => agent,
        Err(refused) => return refused,
    };
    let started_by = state.devices.device(&id).and_then(|d| d.started_by_agent);
    if agent.is_some() && started_by.as_deref() != agent {
        return refusal(&state, &DeviceError::NotYours).await;
    }
    reply(&state, state.devices.cancel_start(&id).await).await
}

async fn stop(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Option<Json<DeviceStopRequest>>,
) -> Response {
    let force = body.and_then(|Json(b)| b.force) == Some(true);
    match caller(&state, &headers).await {
        Ok(agent) => reply(&state, state.devices.stop(&id, agent, force).await).await,
        Err(refused) => refused,
    }
}

async fn input(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<DeviceInputRequest>,
) -> Response {
    let agent = match caller(&state, &headers).await {
        Ok(agent) => agent,
        Err(refused) => return refused,
    };
    let sent = state
        .devices
        .input(&id, agent, body.action, body.mirrored)
        .await
        .map(|()| serde_json::json!({}));
    reply(&state, sent).await
}

/// An agent looks at a phone only once the user allows it.
async fn may_look(state: &AppState, id: &str, agent: Option<&str>) -> Result<(), DeviceError> {
    match agent {
        Some(_) => state.devices.agent_may_use(id).await,
        None => Ok(()),
    }
}

async fn screenshot(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let agent = match caller(&state, &headers).await {
        Ok(agent) => agent,
        Err(refused) => return refused,
    };
    if let Err(e) = may_look(&state, &id, agent).await {
        return refusal(&state, &e).await;
    }
    match state.devices.screenshot(&id).await {
        Ok(png) => {
            if let Some(agent) = agent {
                state.devices.agent_looked(&id, agent);
            }
            (
                [
                    (header::CONTENT_TYPE, "image/png"),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                png,
            )
                .into_response()
        }
        Err(e) => refusal(&state, &e).await,
    }
}

#[derive(serde::Deserialize)]
struct UiQuery {
    /// `1` adds source files and lines, which takes seconds longer.
    source: Option<String>,
}

async fn ui(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<UiQuery>,
    headers: HeaderMap,
) -> Response {
    let agent = match caller(&state, &headers).await {
        Ok(agent) => agent,
        Err(refused) => return refused,
    };
    if let Err(e) = may_look(&state, &id, agent).await {
        return refusal(&state, &e).await;
    }
    let source_lines = query.source.as_deref() == Some("1");
    match state.devices.ui(&id, source_lines).await {
        Ok(tree) => {
            if let Some(agent) = agent {
                state.devices.agent_looked(&id, agent);
            }
            ([(header::CACHE_CONTROL, "no-store")], Json(tree)).into_response()
        }
        Err(e) => refusal(&state, &e).await,
    }
}

async fn settings(State(state): State<AppState>, headers: HeaderMap) -> Response {
    match user_only(&headers) {
        Ok(()) => Json(state.devices.settings()).into_response(),
        Err(refused) => *refused,
    }
}

async fn put_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DeviceSettings>,
) -> Response {
    match user_only(&headers) {
        Ok(()) => reply(&state, state.devices.set_settings(body).await).await,
        Err(refused) => *refused,
    }
}
