//! Media tickets (mounted under `/api` by `server.rs`): the desktop app mints a
//! ticket with its token, then its `<video>` element streams the ticket URL with
//! no token. Tickets live in `vst_routes::media_tickets`.

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use vst_routes::file_serving::{render_file_response, FileResponse};
use vst_routes::media_tickets::{MediaScope, MediaTarget, IDLE_TTL};
use vst_types::domain::{TokenPayload, TokenScope};
use vst_types::rest::media::{MediaTicketRequest, MediaTicketResponse};

use crate::server::{
    came_from_off_machine, harden_raw_file_response, project_err_to_response,
    worktree_err_to_response, AppState,
};

/// The media routes, relative to `/api`.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/worktrees/:id/media-tickets", post(mint_for_worktree))
        .route("/projects/:id/media-tickets", post(mint_for_project))
        .route("/vibes/:id/media-tickets", post(mint_for_vibe))
        // `get` also answers HEAD.
        .route("/media/:ticket", get(serve_ticket))
}

async fn mint_for_worktree(
    State(state): State<AppState>,
    token: Option<Extension<TokenPayload>>,
    Path(id): Path<String>,
    Json(body): Json<MediaTicketRequest>,
) -> Response {
    let target = MediaTarget::new(MediaScope::Worktree, id, &body.path, body.absolute);
    mint(state, token, target).await
}

async fn mint_for_project(
    State(state): State<AppState>,
    token: Option<Extension<TokenPayload>>,
    Path(id): Path<String>,
    Json(body): Json<MediaTicketRequest>,
) -> Response {
    let target = MediaTarget::new(MediaScope::Project, id, &body.path, body.absolute);
    mint(state, token, target).await
}

async fn mint_for_vibe(
    State(state): State<AppState>,
    token: Option<Extension<TokenPayload>>,
    Path(id): Path<String>,
    Json(body): Json<MediaTicketRequest>,
) -> Response {
    let target = MediaTarget::new(MediaScope::Vibe, id, &body.path, body.absolute);
    mint(state, token, target).await
}

async fn mint(
    state: AppState,
    token: Option<Extension<TokenPayload>>,
    target: MediaTarget,
) -> Response {
    // Browsers stream the file route with their cookie; only the desktop app
    // needs a ticket.
    let is_desktop = token.is_some_and(|Extension(t)| t.scope == TokenScope::Tauri);
    if !is_desktop && !state.auth_is_off() {
        return error(StatusCode::FORBIDDEN, "Forbidden.");
    }
    // Cheap refusal before reading anything; `read_video` still checks what was
    // actually opened, since a symlink can point at another type.
    if vst_artifacts::reader::video_mime(std::path::Path::new(&target.path)).is_none() {
        return not_a_video();
    }
    if let Err(refusal) = read_video(&state, &target).await {
        return *refusal;
    }
    let Some(ticket) = state.media_tickets.mint(target) else {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "Could not make a ticket");
    };
    let expires_at =
        (chrono::Utc::now() + IDLE_TTL).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let body = MediaTicketResponse {
        url: format!("/api/media/{ticket}"),
        expires_at,
    };
    (StatusCode::CREATED, Json(body)).into_response()
}

async fn serve_ticket(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    Path(ticket): Path<String>,
) -> Response {
    let peer = peer.map(|Extension(ConnectInfo(addr))| addr.ip());
    if !state.auth_is_off() && came_from_off_machine(&headers, peer) {
        return error(StatusCode::FORBIDDEN, "Forbidden.");
    }
    let Some(target) = state.media_tickets.resolve(&ticket) else {
        return error(StatusCode::NOT_FOUND, "Not found");
    };
    match read_video(&state, &target).await {
        Ok(video) => render_file_response(video, &headers, &method, harden_raw_file_response)
            .await
            .unwrap_or_else(IntoResponse::into_response),
        Err(refusal) => *refusal,
    }
}

/// The file route's own read, narrowed to videos. `Err` is the response to
/// send (boxed: large for an error value): the file route's own refusal, or 422
/// when the file is not a video.
async fn read_video(state: &AppState, target: &MediaTarget) -> Result<FileResponse, Box<Response>> {
    let MediaTarget { scope, id, path } = target;
    let read = match scope {
        MediaScope::Project => state
            .project_routes
            .get_file(id, path)
            .await
            .map_err(project_err_to_response),
        MediaScope::Worktree => state
            .worktree_routes
            .get_file(id, path)
            .await
            .map_err(worktree_err_to_response),
        MediaScope::Vibe => state
            .vibe_routes
            .get_file(id, path)
            .await
            .map_err(crate::server::vibe_file_err),
    };
    match read.map_err(|e| Box::new(e.into_response()))? {
        video @ (FileResponse::Video { .. } | FileResponse::ArtifactVideo(_)) => Ok(video),
        FileResponse::Text { .. } | FileResponse::Image { .. } => Err(not_a_video().into()),
        FileResponse::Artifact(
            vst_artifacts::ReadOutcome::Text { .. } | vst_artifacts::ReadOutcome::Image { .. },
        ) => Err(not_a_video().into()),
        FileResponse::Artifact(refused) => {
            Err(vst_routes::artifact_response::outcome_response(refused).into())
        }
    }
}

fn not_a_video() -> Response {
    error(StatusCode::UNPROCESSABLE_ENTITY, "not a video")
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(serde_json::json!({ "error": message }))).into_response()
}
