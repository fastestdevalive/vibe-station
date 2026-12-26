//! `/api/browser/ports`: the loopback ports each sign-in may tunnel to, which
//! ports are vibe-station's own, and what is running now.

use std::collections::HashSet;
use std::path::PathBuf;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use futures::{stream, StreamExt};
use tokio::time::Instant;
use vst_browser::ports::{connect_loopback, PortKind};
use vst_browser::running::{page_title, scan, Running};
use vst_routes::auth::{extract_token_id_from_auth, AuthState};
use vst_types::rest::browser::{
    BrowserAllowedPorts, BrowserPorts, BrowserRunningPort, BrowserRunningPorts,
};

use crate::browser_forward::MAX_PER_SIGN_IN;
use crate::server::AppState;

const RUNNING_KEPT: Duration = Duration::from_secs(2);
/// Ports of the running list asked for `/health` and a title at once.
const ASKED_AT_ONCE: usize = 8;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/browser/ports", get(list))
        .route("/browser/ports/running", get(running))
        .route("/browser/ports/:port", put(allow).delete(take_back))
}

/// Where the lists live: the sign-in records, or memory when there is no auth.
pub(crate) fn allowed_ports_store(state: &AppState) -> AuthState {
    let no_auth = || state.forward.no_auth_ports.clone();
    state.auth_state.clone().unwrap_or_else(no_auth)
}

/// Whose list a REST request reads. Without auth all callers share one.
fn owner(state: &AppState, headers: &HeaderMap) -> String {
    if state.auth_is_off() {
        return String::new();
    }
    let value = |name| headers.get(name).and_then(|v| v.to_str().ok());
    extract_token_id_from_auth(value(header::AUTHORIZATION), value(header::COOKIE))
        .unwrap_or_default()
}

/// Ports refused by number: the daemon's, `VST_TUNNEL_PORT`, and the one an
/// enabled Cloudflare tunnel points at. A state that cannot be read reads as
/// disabled.
pub(crate) async fn daemon_ports(state: &AppState) -> Vec<u16> {
    let mut ports = vec![state.port];
    let named = std::env::var("VST_TUNNEL_PORT").ok();
    ports.extend(named.and_then(|p| p.parse::<u16>().ok()));
    let tunnel = state.store.get_tunnel_state().await;
    let stored = tunnel.port.filter(|_| tunnel.enabled);
    ports.extend(stored.and_then(|p| u16::try_from(p).ok()));
    ports
}

async fn list(State(state): State<AppState>, headers: HeaderMap) -> Json<BrowserPorts> {
    Json(BrowserPorts {
        version: 1,
        allowed: allowed_ports_store(&state).allowed_ports(&owner(&state, &headers)),
        max_tunnels: MAX_PER_SIGN_IN as u32,
    })
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    let body = serde_json::json!({ "error": message, "code": code });
    (status, Json(body)).into_response()
}

fn parse_port(port: &str) -> Option<u16> {
    port.parse().ok().filter(|p| *p != 0)
}

fn invalid_port() -> Response {
    error(StatusCode::BAD_REQUEST, "invalid_port", "Invalid port.")
}

/// Refused by number, or because another daemon answers there.
/// `browser_forward::tunnel` makes the same checks on its own connection: change
/// both.
async fn is_refused(state: &AppState, port: u16) -> bool {
    if daemon_ports(state).await.contains(&port) {
        return true;
    }
    match state.browser.registry.port_kind(port).await {
        PortKind::Own => true,
        PortKind::Report(_) => false,
        PortKind::Other => {
            let listening = connect_loopback(port).await;
            match listening.and_then(|s| s.peer_addr().ok()) {
                Some(addr) => state.forward.probe.is_daemon(addr).await,
                None => false,
            }
        }
    }
}

async fn allow(
    State(state): State<AppState>,
    Path(port): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(port) = parse_port(&port) else {
        return invalid_port();
    };
    if is_refused(&state, port).await {
        let message = "This port belongs to vibe-station.";
        return error(StatusCode::CONFLICT, "port_refused", message);
    }
    let allowed =
        allowed_ports_store(&state).set_port_allowed(&owner(&state, &headers), port, true);
    Json(BrowserAllowedPorts { allowed }).into_response()
}

async fn take_back(
    State(state): State<AppState>,
    Path(port): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(port) = parse_port(&port) else {
        return invalid_port();
    };
    let owner = owner(&state, &headers);
    // The list first: a tunnel opening now reads it after taking its slot.
    let store = allowed_ports_store(&state);
    let was_allowed = store.allowed_ports(&owner).contains(&port);
    let allowed = store.set_port_allowed(&owner, port, false);
    state.forward.close_port(&owner, port);
    if was_allowed {
        // A failed write is logged; the port is taken back either way.
        let _ = store.save().await;
    }
    Json(BrowserAllowedPorts { allowed }).into_response()
}

/// The last running list, so that callers share one scan.
pub(crate) type RunningCache = tokio::sync::Mutex<Option<(Instant, BrowserRunningPorts)>>;

async fn running(State(state): State<AppState>) -> Json<BrowserRunningPorts> {
    // Held while scanning: later callers wait and take the same answer.
    let mut kept = state.forward.running.lock().await;
    if let Some((at, answer)) = &*kept {
        if at.elapsed() < RUNNING_KEPT {
            return Json(answer.clone());
        }
    }
    let answer = running_now(&state).await;
    *kept = Some((Instant::now(), answer.clone()));
    Json(answer)
}

async fn running_now(state: &AppState) -> BrowserRunningPorts {
    let found = scan().await;
    let mut refused: HashSet<u16> = daemon_ports(state).await.into_iter().collect();
    let targets = state.browser.registry.list_targets().await;
    refused.extend(targets.iter().map(|t| t.port));
    let worktrees = worktree_dirs(state).await;
    let listed = found.into_iter().filter(|f| !refused.contains(&f.port));
    let ports = stream::iter(listed.map(|f| describe(state, &worktrees, f)))
        .buffered(ASKED_AT_ONCE)
        .filter_map(std::future::ready)
        .collect()
        .await;
    BrowserRunningPorts { ports }
}

/// Every worktree's folder as the system names it, with its id.
async fn worktree_dirs(state: &AppState) -> Vec<(PathBuf, String)> {
    let mut dirs = Vec::new();
    for project in state.store.get_all_projects().await {
        for worktree in project.worktrees {
            let dir = state.paths.worktree_path(&project.id, &worktree.id);
            let real = tokio::fs::canonicalize(&dir).await.unwrap_or(dir);
            dirs.push((real, worktree.id));
        }
    }
    dirs
}

/// Whose a listening port is. Only a port of a session or worktree is contacted;
/// `None` when that shows another daemon.
async fn describe(
    state: &AppState,
    worktrees: &[(PathBuf, String)],
    found: Running,
) -> Option<BrowserRunningPort> {
    let session = match &found.session_id {
        Some(id) => state.store.find_session(id).await.map(|(_, s)| s),
        None => None,
    };
    let worktree_id = match &session {
        Some(session) => session.worktree_id.clone(),
        None => found.cwd.and_then(|cwd| {
            // `starts_with` compares whole path parts; the longest match wins.
            let inside = worktrees.iter().filter(|(dir, _)| cwd.starts_with(dir));
            let nearest = inside.max_by_key(|(dir, _)| dir.components().count());
            nearest.map(|(_, id)| id.clone())
        }),
    };
    let session_id = session.map(|s| s.id);
    let mut title = None;
    if session_id.is_some() || worktree_id.is_some() {
        if let Some(server) = connect_loopback(found.port).await {
            if let Ok(addr) = server.peer_addr() {
                if state.forward.probe.is_daemon(addr).await {
                    return None;
                }
            }
            if session_id.is_some() {
                title = page_title(server).await;
            }
        }
    }
    Some(BrowserRunningPort {
        port: found.port,
        title,
        process: found.process,
        session_id,
        worktree_id,
    })
}
