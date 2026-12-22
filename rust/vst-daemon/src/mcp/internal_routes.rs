//! `/api/internal/mcp/*`: the only routes the public MCP process may call.
//!
//! Merged **outside** the daemon's auth layer, so the layer here is the whole
//! boundary: the child's per-spawn secret, from a loopback peer, with no proxy
//! headers and no `Origin`. It applies under `VST_NO_AUTH` too, and no daemon
//! token passes it. Refusals are 403, because 401 on `/call` means "the app's
//! access token is not valid".

use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};

use vst_mcp::tools::READ_REPLIES;
use vst_types::mcp_internal::{
    AuthorizeRequest, CallRequest, CallResponse, CodeRequest, IntrospectRequest,
    IntrospectResponse, OAuthError, RegisterRequest, TokenRequest,
};

use super::McpHandle;

const BODY_LIMIT: usize = 64 * 1024;
/// A 32,000 character message can exceed 64 KiB.
const CALL_BODY_LIMIT: usize = 256 * 1024;

pub fn router(handle: Arc<McpHandle>) -> Router {
    let small = || DefaultBodyLimit::max(BODY_LIMIT);
    Router::new()
        .route("/api/internal/mcp/meta", get(meta))
        .route("/api/internal/mcp/register", post(register).layer(small()))
        .route(
            "/api/internal/mcp/authorize",
            post(authorize).layer(small()),
        )
        .route(
            "/api/internal/mcp/authorize/code",
            post(submit_code).layer(small()),
        )
        .route("/api/internal/mcp/token", post(token).layer(small()))
        .route(
            "/api/internal/mcp/introspect",
            post(introspect).layer(small()),
        )
        .route(
            "/api/internal/mcp/call",
            post(call).layer(DefaultBodyLimit::max(CALL_BODY_LIMIT)),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            handle.clone(),
            public_process_only,
        ))
        .with_state(handle)
}

/// Headers that show a request was relayed, or came from a web page.
const RELAY_HEADERS: [&str; 4] = [
    "cf-connecting-ip",
    "x-forwarded-for",
    "x-forwarded-host",
    "origin",
];

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

async fn public_process_only(
    State(handle): State<Arc<McpHandle>>,
    req: Request,
    next: Next,
) -> Response {
    // Unlike the daemon's other routes, an unknown peer is refused.
    let local = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|c| c.0.ip().to_canonical().is_loopback());
    let relayed = RELAY_HEADERS
        .iter()
        .any(|name| req.headers().contains_key(*name));
    let secret_ok = bearer(req.headers()).is_some_and(|s| handle.service.secret_matches(s));
    if !local || relayed || !secret_ok {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Forbidden." })),
        )
            .into_response();
    }
    next.run(req).await
}

/// The same table as `oauth_status` in `vst-mcp/src/oauth_http.rs`.
fn oauth_failure(error: OAuthError) -> Response {
    let status = match error.error.as_str() {
        "invalid_client" => StatusCode::UNAUTHORIZED,
        "temporarily_unavailable" => StatusCode::TOO_MANY_REQUESTS,
        "server_error" => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, Json(error)).into_response()
}

/// The parser's own message can quote the body, so it is not passed on.
fn bad_body(rejection: &JsonRejection) -> Response {
    let body = OAuthError {
        error: "invalid_request".to_string(),
        error_description: "Unreadable request.".to_string(),
        redirect_to: None,
    };
    (rejection.status(), Json(body)).into_response()
}

fn inactive() -> Response {
    let body = OAuthError {
        error: "invalid_token".to_string(),
        error_description: "The access token is not valid.".to_string(),
        redirect_to: None,
    };
    (StatusCode::UNAUTHORIZED, Json(body)).into_response()
}

async fn meta(State(handle): State<Arc<McpHandle>>) -> Response {
    Json(handle.service.meta().await).into_response()
}

async fn register(
    State(handle): State<Arc<McpHandle>>,
    body: Result<Json<RegisterRequest>, JsonRejection>,
) -> Response {
    match body {
        Err(e) => bad_body(&e),
        Ok(Json(request)) => match handle.auth.register(request).await {
            Ok(response) => Json(response).into_response(),
            Err(e) => oauth_failure(e),
        },
    }
}

async fn authorize(
    State(handle): State<Arc<McpHandle>>,
    body: Result<Json<AuthorizeRequest>, JsonRejection>,
) -> Response {
    match body {
        Err(e) => bad_body(&e),
        Ok(Json(request)) => match handle.auth.authorize(request).await {
            Ok(response) => Json(response).into_response(),
            Err(e) => oauth_failure(e),
        },
    }
}

async fn submit_code(
    State(handle): State<Arc<McpHandle>>,
    body: Result<Json<CodeRequest>, JsonRejection>,
) -> Response {
    match body {
        Err(e) => bad_body(&e),
        Ok(Json(request)) => match handle.auth.submit_code(request).await {
            Ok(response) => Json(response).into_response(),
            Err(e) => oauth_failure(e),
        },
    }
}

async fn token(
    State(handle): State<Arc<McpHandle>>,
    body: Result<Json<TokenRequest>, JsonRejection>,
) -> Response {
    match body {
        Err(e) => bad_body(&e),
        Ok(Json(request)) => match handle.auth.token(request).await {
            Ok(response) => Json(response).into_response(),
            Err(e) => oauth_failure(e),
        },
    }
}

async fn introspect(
    State(handle): State<Arc<McpHandle>>,
    body: Result<Json<IntrospectRequest>, JsonRejection>,
) -> Response {
    let request = match body {
        Ok(Json(request)) => request,
        Err(e) => return bad_body(&e),
    };
    let grant = handle.auth.verify(request.access_token.expose()).await;
    if grant.is_some() {
        handle.service.note_authenticated().await;
    }
    Json(IntrospectResponse {
        active: grant.is_some(),
        client_name: grant.map(|g| g.client_name),
    })
    .into_response()
}

async fn call(
    State(handle): State<Arc<McpHandle>>,
    body: Result<Json<CallRequest>, JsonRejection>,
) -> Response {
    let CallRequest {
        access_token,
        tool,
        arguments,
    } = match body {
        Ok(Json(request)) => request,
        Err(e) => return bad_body(&e),
    };
    let Some(grant) = handle.auth.verify(access_token.expose()).await else {
        return inactive();
    };
    let outcome = handle.tools.call(grant, &tool, arguments).await;
    // `read_replies` can wait for most of a minute; access removed meanwhile
    // must not receive what it read.
    if tool == READ_REPLIES && handle.auth.verify(access_token.expose()).await.is_none() {
        return inactive();
    }
    let response = match outcome {
        Ok(result) => CallResponse {
            ok: true,
            result: Some(result),
            message: None,
        },
        Err(message) => CallResponse {
            ok: false,
            result: None,
            message: Some(message),
        },
    };
    Json(response).into_response()
}
