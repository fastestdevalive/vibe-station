//! Thin REST handlers for the self-name owner (session + worktree). Parses, calls
//! `SelfNameHandle` and serialises; validation, dedupe, the store write and the
//! broadcasts live in `mod.rs`. Mounted under `/api` by `server.rs`.
//!
//! Error bodies carry BOTH `error` (the message the CLI reads,
//! `vst-cli/src/client.rs`) and `code` (the machine-readable reason) — unlike
//! `draft_text`'s `{code, message}` envelope.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::json;
use vst_types::rest::self_name::{SelfNameBody, WorktreeSelfNameBody};

use crate::self_name::SelfNameError;
use crate::server::AppState;

/// The self-name routes, relative to `/api`.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/sessions/:id/self-name", post(self_name))
        .route("/worktrees/:id/self-name", post(self_name_worktree))
}

async fn self_name(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<SelfNameBody>,
) -> Response {
    match s.self_name.self_name(&id, &body.name).await {
        Ok(result) => Json(result).into_response(),
        Err(e) => self_name_error(e),
    }
}

async fn self_name_worktree(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<WorktreeSelfNameBody>,
) -> Response {
    match s
        .self_name
        .self_name_worktree(&id, &body.session_id, &body.name)
        .await
    {
        Ok(result) => Json(result).into_response(),
        Err(e) => self_name_error(e),
    }
}

/// The one error table for this owner (both routes).
fn self_name_error(e: SelfNameError) -> Response {
    match e {
        SelfNameError::NotFound => error(
            StatusCode::NOT_FOUND,
            "not_found",
            "no such session or worktree",
        ),
        SelfNameError::NotAgent => error(
            StatusCode::BAD_REQUEST,
            "not_agent",
            "only agent sessions can name themselves",
        ),
        SelfNameError::EmptyName => error(
            StatusCode::BAD_REQUEST,
            "empty_name",
            "name is empty after cleaning",
        ),
        SelfNameError::Internal(msg) => {
            tracing::warn!("[vst] self-name store failure: {msg}");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "self-name store failure",
            )
        }
    }
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "error": message, "code": code }))).into_response()
}
