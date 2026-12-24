//! Thin REST handlers for machine and paired-device identity, plus the helpers
//! the root protocol routes share. State lives in `vst_machine::MachineHandle`
//! and `vst_routes::auth::AuthState`. Mounted under `/api` by `server.rs`.
//!
//! Header, query and name values are never logged.

use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::routing::{get, patch};
use axum::{Json, Router};
use vst_machine::MachineError;
use vst_routes::auth::{extract_token_id_from_auth, AuthRouteError};
use vst_routes::client_info::ClientHints;
use vst_types::domain::TokenPayload;
use vst_types::rest::auth::{AuthCheckResponse, OkResult, PatchAuthSessionBody};
use vst_types::{Machine, PatchMachineBody};

use crate::server::AppState;

type ErrorReply = (StatusCode, Json<serde_json::Value>);

/// The identity routes, relative to `/api`.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/auth/check", get(handle_auth_check))
        .route("/auth/sessions/:id", patch(handle_patch_auth_session))
        .route("/machine", patch(handle_patch_machine))
}

/// What a request says about its client. Headers are read here; the query
/// values come from the caller's own extractor.
pub(crate) fn client_hints<'a>(
    headers: &'a HeaderMap,
    query: Option<&'a str>,
    query_version: Option<&'a str>,
) -> ClientHints<'a> {
    let value = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    ClientHints {
        header: value("x-vst-client"),
        header_version: value("x-vst-client-version"),
        query,
        query_version,
        user_agent: value("user-agent"),
    }
}

pub(crate) fn auth_error(e: AuthRouteError) -> ErrorReply {
    let (status, message) = match e {
        AuthRouteError::DesktopOnly => (StatusCode::FORBIDDEN, "DESKTOP_ONLY".to_string()),
        AuthRouteError::Forbidden => (StatusCode::FORBIDDEN, e.to_string()),
        AuthRouteError::NotFound => (StatusCode::NOT_FOUND, "Session not found.".to_string()),
        AuthRouteError::LabelTooLong => (StatusCode::BAD_REQUEST, e.to_string()),
        AuthRouteError::Internal(m) => (StatusCode::INTERNAL_SERVER_ERROR, m),
    };
    (status, Json(serde_json::json!({ "error": message })))
}

async fn handle_auth_check(State(state): State<AppState>, req: Request) -> Json<AuthCheckResponse> {
    let ok = match state.auth_routes.as_ref() {
        Some(routes) if !state.no_auth => {
            routes
                .check(req.extensions().get::<TokenPayload>())
                .await
                .ok
        }
        _ => true,
    };
    Json(AuthCheckResponse {
        ok,
        machine: Some(state.machine.get()),
    })
}

async fn handle_patch_machine(
    State(state): State<AppState>,
    Json(body): Json<PatchMachineBody>,
) -> Result<Json<Machine>, ErrorReply> {
    let machine = state.machine.clone();
    // `patch` writes `machine.json`.
    let result = tokio::task::spawn_blocking(move || machine.patch(body)).await;
    let internal = |m: String| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": m })),
        )
    };
    match result {
        Ok(Ok(machine)) => Ok(Json(machine)),
        Ok(Err(e @ MachineError::Invalid(_))) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )),
        Ok(Err(e @ MachineError::Io(_))) => Err(internal(e.to_string())),
        Err(e) => Err(internal(e.to_string())),
    }
}

async fn handle_patch_auth_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    payload: Option<axum::Extension<TokenPayload>>,
    Json(body): Json<PatchAuthSessionBody>,
) -> Result<Json<OkResult>, ErrorReply> {
    // No-auth mode records no device sessions.
    let Some(routes) = state.auth_routes.as_ref().filter(|_| !state.no_auth) else {
        return Err(auth_error(AuthRouteError::NotFound));
    };
    let value = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let current = extract_token_id_from_auth(value(header::AUTHORIZATION), value(header::COOKIE));
    routes
        .patch_session(
            &id,
            body,
            payload.as_ref().map(|p| &p.0),
            current.as_deref(),
        )
        .map(Json)
        .map_err(auth_error)
}
