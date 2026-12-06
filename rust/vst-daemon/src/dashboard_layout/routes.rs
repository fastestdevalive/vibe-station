//! Thin REST handlers for the dashboard-layout owner (`GET`/`PUT
//! /dashboard-layout`, relative to `/api`). Validation, locking, pruning,
//! revisions and the broadcast live in `mod.rs`.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use vst_types::dashboard_layout::PutDashboardLayoutBody;

use super::DashboardLayoutError;
use crate::server::AppState;

/// The dashboard-layout routes, relative to `/api`.
pub fn routes() -> Router<AppState> {
    Router::new().route("/dashboard-layout", get(get_doc).put(put_doc))
}

async fn get_doc(State(s): State<AppState>) -> Response {
    match s.dashboard_layout.get().await {
        Ok(doc) => Json(doc).into_response(),
        Err(e) => layout_error(&e),
    }
}

async fn put_doc(State(s): State<AppState>, Json(body): Json<PutDashboardLayoutBody>) -> Response {
    match s.dashboard_layout.put(body).await {
        Ok(doc) => Json(doc).into_response(),
        Err(e) => layout_error(&e),
    }
}

/// The one status/code table for this owner (`{ code, message }`); the
/// message is the error's `Display`, except a store failure, which is logged
/// and answered generically.
fn layout_error(e: &DashboardLayoutError) -> Response {
    let (status, code) = match e {
        DashboardLayoutError::BadClientId => (StatusCode::BAD_REQUEST, "bad_client_id"),
        DashboardLayoutError::EmptyPatch => (StatusCode::BAD_REQUEST, "empty_patch"),
        DashboardLayoutError::ConflictingIds => (StatusCode::BAD_REQUEST, "conflicting_ids"),
        DashboardLayoutError::TooManyIds => (StatusCode::BAD_REQUEST, "too_many_ids"),
        DashboardLayoutError::BadId => (StatusCode::BAD_REQUEST, "bad_id"),
        DashboardLayoutError::Store(msg) => {
            tracing::warn!("[vst] dashboard layout store failure: {msg}");
            let body =
                json!({ "code": "store_error", "message": "dashboard layout store failure" });
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(body)).into_response();
        }
    };
    (
        status,
        Json(json!({ "code": code, "message": e.to_string() })),
    )
        .into_response()
}
