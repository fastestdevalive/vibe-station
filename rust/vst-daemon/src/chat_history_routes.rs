//! Thin REST handlers for Fork, Revert and Undo (`vst-routes` owns the logic).
//! Mounted under `/api` by `server.rs`. Bodies are never logged here.

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use vst_routes::chat_history::ChatHistoryError;
use vst_types::rest::revert::{ForkBody, RevertBody, UndoBody};

use crate::server::{caller_session_id, AppState};

/// The routes, relative to `/api`.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/sessions/:id/fork", post(fork))
        .route("/sessions/:id/revert", post(revert))
        .route("/sessions/:id/revert/preview", get(revert_preview))
        .route("/sessions/:id/revert/diff", get(revert_diff))
        .route("/sessions/:id/revert/undo", post(undo))
        .route("/sessions/:id/revert/undo/preview", get(undo_preview))
        .route("/sessions/:id/revert/undo/diff", get(undo_diff))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnQuery {
    turn_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnPathQuery {
    turn_id: String,
    path: String,
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

fn respond<T: serde::Serialize>(result: Result<T, ChatHistoryError>) -> Response {
    let error = match result {
        Ok(body) => return Json(body).into_response(),
        Err(error) => error,
    };
    let status = StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut body = json!({ "error": error.to_string(), "code": error.code() });
    if let ChatHistoryError::PlanChanged(preview) = error {
        body["preview"] = preview;
    }
    (status, Json(body)).into_response()
}

async fn fork(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<ForkBody>,
) -> Response {
    respond(
        state
            .session_routes
            .fork_session(&id, body, caller_session_id(&headers))
            .await,
    )
}

async fn revert_preview(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<TurnQuery>,
    headers: HeaderMap,
) -> Response {
    respond(
        state
            .session_routes
            .revert_preview(
                &state.checkpoints,
                &id,
                &query.turn_id,
                caller_session_id(&headers),
            )
            .await,
    )
}

async fn revert_diff(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<TurnPathQuery>,
    headers: HeaderMap,
) -> Response {
    respond(
        state
            .session_routes
            .revert_diff(
                &state.checkpoints,
                &id,
                &query.turn_id,
                &query.path,
                caller_session_id(&headers),
            )
            .await,
    )
}

async fn revert(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<RevertBody>,
) -> Response {
    respond(
        state
            .session_routes
            .revert_session(&state.checkpoints, &id, body, caller_session_id(&headers))
            .await,
    )
}

async fn undo_preview(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    respond(
        state
            .session_routes
            .undo_preview(&state.checkpoints, &id, caller_session_id(&headers))
            .await,
    )
}

async fn undo_diff(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<PathQuery>,
    headers: HeaderMap,
) -> Response {
    respond(
        state
            .session_routes
            .undo_diff(
                &state.checkpoints,
                &id,
                &query.path,
                caller_session_id(&headers),
            )
            .await,
    )
}

async fn undo(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<UndoBody>,
) -> Response {
    respond(
        state
            .session_routes
            .undo_revert(&state.checkpoints, &id, body, caller_session_id(&headers))
            .await,
    )
}
