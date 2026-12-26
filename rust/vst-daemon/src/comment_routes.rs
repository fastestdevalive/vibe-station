//! Thin REST handlers for comment threads. Each handler parses, calls the owner
//! (`vst_review::ReviewHandle`) and serialises; validation, caps and events live
//! in `vst-review`. Mounted under `/api` by `server.rs`.
//!
//! Worktree and project scopes are twins: the same handlers, a different
//! [`ScopeKey`]. Bodies and comment text are never logged here.

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde_json::json;
use vst_review::{AgentCaller, TerminalError};
use vst_types::artifacts::ScopeKey;
use vst_types::rest::comment_threads::{
    AttachCommentThreadsBody, AttachSomeCommentThreadsBody, CommentReplyBody,
    CommentThreadListQuery, CommentThreadResponse, CreateCommentThreadBody,
    DeleteCommentDraftResponse, PutCommentDraftBody, RenderCommentThreadsBody,
    ResolveCommentThreadBody, RestoreCommentsResponse,
};
use vst_types::rest::terminal_deliveries::{
    CreateTerminalDeliveryBody, CreateTerminalDeliveryResponse, TerminalReadinessResponse,
};
use vst_types::MAX_COMMENT_PICTURE_BYTES;
use vst_types::{CommentError, CommentThread, NormalizedEvent, NormalizedEventKind};

use crate::server::{caller_session_id, chat_err_to_response, AppState};

/// Room above the picture limit, so an oversize upload reaches the owner and is
/// answered with `picture_too_large`.
const PICTURE_BODY_LIMIT: usize = MAX_COMMENT_PICTURE_BYTES + 64 * 1024;

/// The comment routes, relative to `/api`.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/worktrees/:id/comment-threads",
            get(list_worktree).post(create_worktree),
        )
        .route(
            "/projects/:id/comment-threads",
            get(list_project).post(create_project),
        )
        .route("/comment-threads/:id", get(get_thread))
        .route(
            "/comment-threads/:id/draft",
            put(put_draft).delete(delete_draft),
        )
        .route("/comment-threads/:id/replies", post(reply))
        .route("/comment-threads/:id/resolve", post(resolve))
        .route("/comment-threads/:id/reopen", post(reopen))
        .route(
            "/worktrees/:id/comment-threads/attach",
            post(attach_worktree),
        )
        .route("/projects/:id/comment-threads/attach", post(attach_project))
        .route(
            "/worktrees/:id/comment-threads/attach-some",
            post(attach_some_worktree),
        )
        .route(
            "/projects/:id/comment-threads/attach-some",
            post(attach_some_project),
        )
        .route(
            "/worktrees/:id/comment-threads/render",
            post(render_worktree),
        )
        .route("/projects/:id/comment-threads/render", post(render_project))
        .route(
            "/worktrees/:id/comment-pictures",
            post(upload_worktree).layer(DefaultBodyLimit::max(PICTURE_BODY_LIMIT)),
        )
        .route(
            "/projects/:id/comment-pictures",
            post(upload_project).layer(DefaultBodyLimit::max(PICTURE_BODY_LIMIT)),
        )
        .route(
            "/worktrees/:id/comment-pictures/:picture_id",
            get(picture_worktree),
        )
        .route(
            "/projects/:id/comment-pictures/:picture_id",
            get(picture_project),
        )
        .route(
            "/vibes/:id/comment-threads",
            get(vibe_unsupported).post(vibe_unsupported),
        )
        .route("/vibes/:id/comment-threads/attach", post(vibe_unsupported))
        .route(
            "/vibes/:id/comment-threads/attach-some",
            post(vibe_unsupported),
        )
        .route("/vibes/:id/comment-threads/render", post(vibe_unsupported))
        .route("/vibes/:id/comment-pictures", post(vibe_unsupported))
        .route(
            "/vibes/:id/comment-pictures/:picture_id",
            get(vibe_unsupported),
        )
        .route("/vibes/:id/terminal-deliveries", post(vibe_unsupported))
        .route(
            "/sessions/:id/chat/turns/:turn_id/restore-comments",
            post(restore_comments),
        )
        .route(
            "/worktrees/:id/terminal-deliveries",
            post(create_delivery_worktree),
        )
        .route(
            "/projects/:id/terminal-deliveries",
            post(create_delivery_project),
        )
        .route("/terminal-deliveries/:id", delete(cancel_delivery))
        .route("/sessions/:id/terminal-readiness", get(terminal_readiness))
}

/// Map an owner error through the one shared table (`vst_routes::comment_http`).
fn comment_error(e: CommentError) -> Response {
    let p = vst_routes::comment_http::comment_error_parts(&e);
    (
        StatusCode::from_u16(p.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(p.body()),
    )
        .into_response()
}

async fn vibe_unsupported() -> Response {
    comment_error(CommentError::UnsupportedForVibe)
}

fn thread_response(result: Result<CommentThread, CommentError>) -> Response {
    match result {
        Ok(thread) => Json(CommentThreadResponse { thread }).into_response(),
        Err(e) => comment_error(e),
    }
}

async fn list(state: &AppState, scope: ScopeKey, query: CommentThreadListQuery) -> Response {
    match state.review.list_comment_threads(&scope, query).await {
        Ok(list) => Json(list).into_response(),
        Err(e) => comment_error(e),
    }
}

async fn create(state: &AppState, scope: ScopeKey, body: CreateCommentThreadBody) -> Response {
    match state.review.create_comment_thread(&scope, body).await {
        Ok((thread, created)) => (
            if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            },
            Json(CommentThreadResponse { thread }),
        )
            .into_response(),
        Err(e) => comment_error(e),
    }
}

async fn get_thread(State(s): State<AppState>, Path(id): Path<String>) -> Response {
    thread_response(s.review.comment_thread(&id).await)
}

async fn put_draft(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<PutCommentDraftBody>,
) -> Response {
    thread_response(s.review.put_comment_draft(&id, &body.text).await)
}

async fn delete_draft(State(s): State<AppState>, Path(id): Path<String>) -> Response {
    match s.review.delete_comment_draft(&id).await {
        Ok(thread_deleted) => Json(DeleteCommentDraftResponse { thread_deleted }).into_response(),
        Err(e) => comment_error(e),
    }
}

/// The agent behind `x-vst-session`, with the turn it is writing in.
fn agent_caller(state: &AppState, session_id: &str) -> AgentCaller {
    AgentCaller {
        session_id: session_id.to_string(),
        turn_id: state
            .json_registry
            .get(session_id)
            .and_then(|agent| agent.active_turn_id()),
    }
}

/// Agents only.
async fn reply(
    State(s): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<CommentReplyBody>,
) -> Response {
    let Some(session) = caller_session_id(&headers) else {
        return comment_error(CommentError::AgentOnly);
    };
    let caller = agent_caller(&s, session);
    match s.review.agent_reply(&id, caller, &body.text).await {
        Ok(thread) => (StatusCode::CREATED, Json(CommentThreadResponse { thread })).into_response(),
        Err(e) => comment_error(e),
    }
}

/// The user resolves outright; an agent leaves a note (which may be empty).
/// The body is optional.
async fn resolve(
    State(s): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    let Some(session) = caller_session_id(&headers) else {
        return thread_response(s.review.resolve_comment_thread(&id).await);
    };
    let body: ResolveCommentThreadBody = if body.is_empty() {
        Default::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(b) => b,
            Err(_) => return StatusCode::BAD_REQUEST.into_response(),
        }
    };
    let caller = agent_caller(&s, session);
    let note = body.note.unwrap_or_default();
    thread_response(s.review.agent_resolve(&id, caller, &note).await)
}

async fn reopen(State(s): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    if caller_session_id(&headers).is_some() {
        return comment_error(CommentError::UserOnly);
    }
    thread_response(s.review.reopen_comment_thread(&id).await)
}

async fn attach(state: &AppState, scope: ScopeKey, body: AttachCommentThreadsBody) -> Response {
    match state
        .review
        .attach_comment_threads(&scope, body.session_id)
        .await
    {
        Ok(r) => Json(r).into_response(),
        Err(e) => comment_error(e),
    }
}

async fn attach_some(
    state: &AppState,
    scope: ScopeKey,
    body: AttachSomeCommentThreadsBody,
) -> Response {
    match state
        .review
        .attach_some_comment_threads(&scope, body.session_id, body.thread_ids)
        .await
    {
        Ok(r) => Json(r).into_response(),
        Err(e) => comment_error(e),
    }
}

async fn render(state: &AppState, scope: ScopeKey, body: RenderCommentThreadsBody) -> Response {
    match state.review.render_comment_threads(&scope, body).await {
        Ok(r) => Json(r).into_response(),
        Err(e) => comment_error(e),
    }
}

async fn upload(state: &AppState, scope: ScopeKey, bytes: Bytes) -> Response {
    match state
        .review
        .upload_comment_picture(&scope, bytes.to_vec())
        .await
    {
        Ok(r) => (StatusCode::CREATED, Json(r)).into_response(),
        Err(e) => comment_error(e),
    }
}

async fn picture(state: &AppState, scope: ScopeKey, picture_id: &str) -> Response {
    let (path, content_type) = match state.review.comment_picture(&scope, picture_id).await {
        Ok(found) => found,
        Err(e) => return comment_error(e),
    };
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, content_type),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => comment_error(CommentError::NotFound),
    }
}

async fn list_worktree(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<CommentThreadListQuery>,
) -> Response {
    list(&s, ScopeKey::worktree(id), q).await
}
async fn list_project(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<CommentThreadListQuery>,
) -> Response {
    list(&s, ScopeKey::project(id), q).await
}
async fn create_worktree(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<CreateCommentThreadBody>,
) -> Response {
    create(&s, ScopeKey::worktree(id), b).await
}
async fn create_project(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<CreateCommentThreadBody>,
) -> Response {
    create(&s, ScopeKey::project(id), b).await
}
async fn attach_worktree(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<AttachCommentThreadsBody>,
) -> Response {
    attach(&s, ScopeKey::worktree(id), b).await
}
async fn attach_project(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<AttachCommentThreadsBody>,
) -> Response {
    attach(&s, ScopeKey::project(id), b).await
}
async fn attach_some_worktree(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<AttachSomeCommentThreadsBody>,
) -> Response {
    attach_some(&s, ScopeKey::worktree(id), b).await
}
async fn attach_some_project(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<AttachSomeCommentThreadsBody>,
) -> Response {
    attach_some(&s, ScopeKey::project(id), b).await
}
async fn render_worktree(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<RenderCommentThreadsBody>,
) -> Response {
    render(&s, ScopeKey::worktree(id), b).await
}
async fn render_project(
    State(s): State<AppState>,
    Path(id): Path<String>,
    Json(b): Json<RenderCommentThreadsBody>,
) -> Response {
    render(&s, ScopeKey::project(id), b).await
}
async fn upload_worktree(
    State(s): State<AppState>,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Response {
    upload(&s, ScopeKey::worktree(id), bytes).await
}
async fn upload_project(
    State(s): State<AppState>,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Response {
    upload(&s, ScopeKey::project(id), bytes).await
}
async fn picture_worktree(
    State(s): State<AppState>,
    Path((id, picture_id)): Path<(String, String)>,
) -> Response {
    picture(&s, ScopeKey::worktree(id), &picture_id).await
}
async fn picture_project(
    State(s): State<AppState>,
    Path((id, picture_id)): Path<(String, String)>,
) -> Response {
    picture(&s, ScopeKey::project(id), &picture_id).await
}

/// The live `user` row of a turn; a cancelled or superseded one cannot be
/// restored from.
fn restorable_row<'a>(
    events: &'a [NormalizedEvent],
    turn_id: &str,
) -> Result<&'a NormalizedEvent, CommentError> {
    let mut rows = events
        .iter()
        .filter(|e| e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(turn_id))
        .peekable();
    if rows.peek().is_none() {
        return Err(CommentError::NoSuchTurn);
    }
    rows.find(|e| e.cancelled != Some(true))
        .filter(|e| e.superseded != Some(true))
        .ok_or(CommentError::Unavailable)
}

/// `POST /sessions/:id/chat/turns/:turnId/restore-comments`: the unanswered
/// messages of that turn's send become drafts again. A row written before
/// comment threads (a `review` field) makes new threads from the card.
async fn restore_comments(
    State(s): State<AppState>,
    Path((id, turn_id)): Path<(String, String)>,
) -> Response {
    let Some(ctx) = vst_agents::json_agent_chat::find_json_session_context(&s.store, &id).await
    else {
        return comment_error(CommentError::NotFound);
    };
    let scope = match (&ctx.home, &ctx.worktree) {
        (_, Some(w)) => ScopeKey::worktree(w.id.clone()),
        (vst_types::SessionHome::Project(project), None) => ScopeKey::project(project.id.clone()),
        (vst_types::SessionHome::Vibe(_), None) => {
            return comment_error(CommentError::UnsupportedForVibe)
        }
    };
    let events = vst_agents::json_agent_chat::read_session_transcript(&ctx, &s.json_registry);
    let row = match restorable_row(&events, &turn_id) {
        Ok(row) => row,
        Err(e) => return comment_error(e),
    };
    let restored = match (&row.comments, &row.review) {
        (Some(comments), _) => s.review.restore_send_comments(&comments.send_id).await,
        (None, Some(record)) => s.review.restore_review_card(&scope, record.clone()).await,
        (None, None) => Err(CommentError::NoComments),
    };
    match restored {
        Ok((restored, skipped)) => {
            Json(RestoreCommentsResponse { restored, skipped }).into_response()
        }
        Err(e) => comment_error(e),
    }
}

/// Map a Terminal owner error to its HTTP status and code.
fn terminal_error(e: TerminalError) -> Response {
    let body = |status: StatusCode, code: &str, message: &str| {
        (status, Json(json!({ "error": code, "message": message }))).into_response()
    };
    match e {
        TerminalError::Comments(e) => comment_error(e),
        TerminalError::Unsupported(msg) => body(
            StatusCode::BAD_REQUEST,
            "TERMINAL_DELIVERY_UNSUPPORTED",
            msg,
        ),
        TerminalError::Pasting => body(
            StatusCode::CONFLICT,
            "delivery_pasting",
            "the paste already started and cannot be cancelled",
        ),
        TerminalError::NoComments => body(
            StatusCode::BAD_REQUEST,
            "no_comments",
            "no comments to send",
        ),
    }
}

/// `POST /worktrees/:id/terminal-deliveries` (and the project twin): the
/// comments are marked `sending` on an immediate row and its job starts. `202`.
async fn create_delivery(
    state: &AppState,
    headers: &HeaderMap,
    scope: ScopeKey,
    body: CreateTerminalDeliveryBody,
) -> Response {
    // The paste lands in `body.session_id`'s terminal: an Ask agent must not
    // type into an Auto-approve one.
    if let Err(e) = state
        .session_routes
        .guard_agent_caller(caller_session_id(headers), &body.session_id)
        .await
    {
        return chat_err_to_response(e).into_response();
    }
    match state.review.send_terminal(&scope, body).await {
        Ok(delivery) => (
            StatusCode::ACCEPTED,
            Json(CreateTerminalDeliveryResponse { delivery }),
        )
            .into_response(),
        Err(e) => terminal_error(e),
    }
}

async fn create_delivery_worktree(
    State(s): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(b): Json<CreateTerminalDeliveryBody>,
) -> Response {
    create_delivery(&s, &headers, ScopeKey::worktree(id), b).await
}

async fn create_delivery_project(
    State(s): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(b): Json<CreateTerminalDeliveryBody>,
) -> Response {
    create_delivery(&s, &headers, ScopeKey::project(id), b).await
}

/// `DELETE /terminal-deliveries/:id`: stop the job; the outcome observer gives
/// the comments back. 409 `delivery_pasting` mid-paste.
async fn cancel_delivery(State(s): State<AppState>, Path(id): Path<String>) -> Response {
    match s.review.cancel_terminal(&id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => terminal_error(e),
    }
}

/// `GET /sessions/:id/terminal-readiness`: one bounded pane probe, nothing is
/// pasted (the Send menu's "ready" label).
async fn terminal_readiness(State(s): State<AppState>, Path(id): Path<String>) -> Response {
    let readiness = s.review.terminal_readiness(&id).await;
    Json(TerminalReadinessResponse {
        readiness: readiness.into(),
    })
    .into_response()
}
