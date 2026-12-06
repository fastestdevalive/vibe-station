//! Thin REST handlers for the dashboard-grouping owner (`GET`/`PUT
//! /dashboard-grouping`, relative to `/api`). Validation, revisions and the
//! broadcast live in `mod.rs`.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use vst_types::dashboard_grouping::PutDashboardGroupingBody;

use super::DashboardGroupingError;
use crate::server::AppState;

/// The dashboard-grouping routes, relative to `/api`.
pub fn routes() -> Router<AppState> {
    Router::new().route("/dashboard-grouping", get(get_doc).put(put_doc))
}

async fn get_doc(State(s): State<AppState>) -> Response {
    match s.dashboard_grouping.get().await {
        Ok(doc) => Json(doc).into_response(),
        Err(e) => grouping_error(e),
    }
}

async fn put_doc(
    State(s): State<AppState>,
    Json(body): Json<PutDashboardGroupingBody>,
) -> Response {
    match s
        .dashboard_grouping
        .put(&body.grouping, &body.client_id)
        .await
    {
        Ok(doc) => Json(doc).into_response(),
        Err(e) => grouping_error(e),
    }
}

/// The one error table for this owner (`{ code, message }`).
fn grouping_error(e: DashboardGroupingError) -> Response {
    let (status, code, message) = match e {
        DashboardGroupingError::BadGrouping => (
            StatusCode::BAD_REQUEST,
            "bad_grouping",
            "grouping must be \"agents\" or \"worktrees\"",
        ),
        DashboardGroupingError::BadClientId => (
            StatusCode::BAD_REQUEST,
            "bad_client_id",
            "clientId must be 1..=64 bytes",
        ),
        DashboardGroupingError::Store(msg) => {
            tracing::warn!("[vst] dashboard grouping store failure: {msg}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "store_error",
                "dashboard grouping store failure",
            )
        }
    };
    (status, Json(json!({ "code": code, "message": message }))).into_response()
}
