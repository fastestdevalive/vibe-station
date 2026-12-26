//! `/api/mcp*` for the web UI, behind the daemon's auth layer. 503 when MCP is
//! not wired.
//!
//! Who may change what:
//!
//! | Action | Refused for |
//! |---|---|
//! | Allow, Deny, level, Remove | the CLI token and any `x-vst-session` request |
//! | enable, disable, sign-in, retry | the same, and remote requests |
//!
//! A spawned agent holds the CLI token and must not approve an app.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use async_trait::async_trait;
use axum::extract::rejection::JsonRejection;
use axum::extract::{ConnectInfo, FromRequestParts, Path, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};

use vst_types::domain::{TokenPayload, TokenScope};
use vst_types::rest::mcp::{
    McpAccessBody, McpEnableBody, McpRetryBody, McpSignInResult, McpStatusResponse,
};

use super::contracts::McpError;
use super::oauth::detached;
use super::McpHandle;
use crate::server::{is_off_host, AppState};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/mcp", get(status))
        .route("/mcp/enable", post(enable))
        .route("/mcp/disable", post(disable))
        .route("/mcp/retry", post(retry))
        .route("/mcp/sign-in", post(sign_in))
        .route("/mcp/requests/:id/approve", post(approve))
        .route("/mcp/requests/:id/deny", post(deny))
        .route("/mcp/apps/:clientId", patch(set_access).delete(remove))
}

/// Who is calling, as far as these rules care.
struct Caller {
    headers: HeaderMap,
    peer: Option<IpAddr>,
    scope: Option<TokenScope>,
}

#[async_trait]
impl<S: Send + Sync> FromRequestParts<S> for Caller {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(Self {
            headers: parts.headers.clone(),
            peer: parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|c| c.0.ip()),
            scope: parts.extensions.get::<TokenPayload>().map(|p| p.scope),
        })
    }
}

impl Caller {
    /// May answer requests and change or remove apps.
    fn may_decide(&self, state: &AppState) -> bool {
        if self.headers.contains_key("x-vst-session") {
            return false;
        }
        match self.scope {
            Some(TokenScope::Cli) => false,
            Some(TokenScope::Tauri | TokenScope::Browser | TokenScope::Mobile) => true,
            // Only a daemon without authentication attaches no token.
            None => state.no_auth || state.auth_state.is_none(),
        }
    }

    /// May also turn the server on or off: [`Self::may_decide`], on this computer.
    fn may_manage(&self, state: &AppState) -> bool {
        self.may_decide(state) && !is_off_host(&self.headers, self.peer, self.scope)
    }
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(serde_json::json!({ "error": message }))).into_response()
}

fn failed(err: &McpError) -> Response {
    let status = match err {
        McpError::Invalid(_) => StatusCode::BAD_REQUEST,
        McpError::Conflict(_) => StatusCode::CONFLICT,
        McpError::NotFound => StatusCode::NOT_FOUND,
        McpError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    error(status, &err.to_string())
}

/// Why a request goes no further.
struct Refusal(StatusCode, &'static str);

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        error(self.0, self.1)
    }
}

fn wired(state: &AppState) -> Result<Arc<McpHandle>, Refusal> {
    state.mcp.clone().ok_or(Refusal(
        StatusCode::SERVICE_UNAVAILABLE,
        "MCP is not available.",
    ))
}

fn decider(state: &AppState, caller: &Caller) -> Result<Arc<McpHandle>, Refusal> {
    let handle = wired(state)?;
    if !caller.may_decide(state) {
        return Err(Refusal(
            StatusCode::FORBIDDEN,
            "Answer this in the vibe-station window.",
        ));
    }
    Ok(handle)
}

fn manager(state: &AppState, caller: &Caller) -> Result<Arc<McpHandle>, Refusal> {
    let handle = wired(state)?;
    if !caller.may_manage(state) {
        return Err(Refusal(
            StatusCode::FORBIDDEN,
            "Change this from localhost on the host machine.",
        ));
    }
    Ok(handle)
}

/// A body that didn't parse; the parser's message could quote a secret.
fn body<T>(parsed: Result<Json<T>, JsonRejection>) -> Result<T, Refusal> {
    parsed
        .map(|Json(v)| v)
        .map_err(|e| Refusal(e.status(), "Unreadable request."))
}

/// The new snapshot, or the error.
async fn respond(handle: &McpHandle, result: Result<(), McpError>) -> Response {
    match result {
        Ok(()) => Json(handle.status().await).into_response(),
        Err(e) => failed(&e),
    }
}

/// Turning MCP off, on or again must not stop halfway when the browser goes
/// away: the server could come back at the next start after being turned off.
async fn finish(
    change: impl Future<Output = Result<(), McpError>> + Send + 'static,
) -> Result<(), McpError> {
    detached(change)
        .await
        .unwrap_or_else(|| Err(McpError::Internal("The change failed.".to_string())))
}

async fn status(State(state): State<AppState>, caller: Caller) -> Response {
    let handle = match wired(&state) {
        Ok(h) => h,
        Err(r) => return r.into_response(),
    };
    Json(McpStatusResponse {
        status: handle.status().await,
        can_manage: caller.may_manage(&state),
    })
    .into_response()
}

async fn enable(
    State(state): State<AppState>,
    caller: Caller,
    parsed: Result<Json<McpEnableBody>, JsonRejection>,
) -> Response {
    let (handle, request) = match manager(&state, &caller).and_then(|h| Ok((h, body(parsed)?))) {
        Ok(v) => v,
        Err(r) => return r.into_response(),
    };
    let owned = handle.clone();
    let result = finish(async move { owned.service.enable(request).await }).await;
    respond(&handle, result).await
}

async fn disable(State(state): State<AppState>, caller: Caller) -> Response {
    let handle = match manager(&state, &caller) {
        Ok(h) => h,
        Err(r) => return r.into_response(),
    };
    let owned = handle.clone();
    let result = finish(async move { owned.disable().await }).await;
    respond(&handle, result).await
}

async fn retry(
    State(state): State<AppState>,
    caller: Caller,
    parsed: Result<Json<McpRetryBody>, JsonRejection>,
) -> Response {
    let (handle, request) = match manager(&state, &caller).and_then(|h| Ok((h, body(parsed)?))) {
        Ok(v) => v,
        Err(r) => return r.into_response(),
    };
    let owned = handle.clone();
    let result = finish(async move { owned.service.retry(request).await }).await;
    respond(&handle, result).await
}

async fn sign_in(State(state): State<AppState>, caller: Caller) -> Response {
    let handle = match manager(&state, &caller) {
        Ok(h) => h,
        Err(r) => return r.into_response(),
    };
    match handle.service.sign_in().await {
        Ok(login_url) => Json(McpSignInResult { login_url }).into_response(),
        Err(e) => failed(&e),
    }
}

async fn approve(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<String>,
    parsed: Result<Json<McpAccessBody>, JsonRejection>,
) -> Response {
    let (handle, request) = match decider(&state, &caller).and_then(|h| Ok((h, body(parsed)?))) {
        Ok(v) => v,
        Err(r) => return r.into_response(),
    };
    let result = handle.apps.approve(&id, request.access).await;
    respond(&handle, result).await
}

async fn deny(State(state): State<AppState>, caller: Caller, Path(id): Path<String>) -> Response {
    let handle = match decider(&state, &caller) {
        Ok(h) => h,
        Err(r) => return r.into_response(),
    };
    let result = handle.apps.deny(&id).await;
    respond(&handle, result).await
}

async fn set_access(
    State(state): State<AppState>,
    caller: Caller,
    Path(client_id): Path<String>,
    parsed: Result<Json<McpAccessBody>, JsonRejection>,
) -> Response {
    let (handle, request) = match decider(&state, &caller).and_then(|h| Ok((h, body(parsed)?))) {
        Ok(v) => v,
        Err(r) => return r.into_response(),
    };
    let result = handle.apps.set_access(&client_id, request.access).await;
    respond(&handle, result).await
}

async fn remove(
    State(state): State<AppState>,
    caller: Caller,
    Path(client_id): Path<String>,
) -> Response {
    let handle = match decider(&state, &caller) {
        Ok(h) => h,
        Err(r) => return r.into_response(),
    };
    let result = handle.apps.remove(&client_id).await;
    respond(&handle, result).await
}
