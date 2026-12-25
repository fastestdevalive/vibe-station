//! Device control: the routes for take, release, hand back, install and
//! "Let agents use this phone", and the watcher that lets go of a device when
//! the session holding it ends, rests, is deleted or is replaced.
//!
//! The rules live in `vst_devices`; this file only knows about sessions.

use std::path::PathBuf;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{post, put};
use axum::{Json, Router};
use tokio::sync::broadcast::error::RecvError;
use tokio::task::AbortHandle;
use vst_devices::DeviceService;
use vst_routes::sessions::SessionRoutes;
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::devices::{DeviceAgentsAllowedRequest, DeviceInstallRequest};
use vst_types::events::ServerEvent;
use vst_types::LifecycleState;

use crate::device_routes::{caller, refusal, reply, user_only};
use crate::server::{chat_err_to_response, AppState};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/devices/:id/take", post(take))
        .route("/devices/:id/release", post(release))
        .route("/devices/:id/hand-back", post(hand_back))
        .route("/devices/:id/install", post(install))
        .route("/devices/:id/agents-allowed", put(agents_allowed))
}

async fn take(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    match caller(&state, &headers).await {
        Ok(agent) => reply(&state, state.devices.take(&id, agent).await).await,
        Err(refused) => refused,
    }
}

async fn release(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    match caller(&state, &headers).await {
        Ok(agent) => reply(&state, state.devices.release(&id, agent).await).await,
        Err(refused) => refused,
    }
}

/// Returns the device to the agent the user took over from, and tells it.
async fn hand_back(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(refused) = user_only(&headers) {
        return *refused;
    }
    // Runs to its end even if the client leaves, so that a failed message
    // still gives the device back to the user.
    tokio::spawn(return_to_agent(state, id))
        .await
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn return_to_agent(state: AppState, id: String) -> Response {
    let (hand_back, agent) = match state.devices.hand_back(&id) {
        Ok(handed) => handed,
        Err(e) => return refusal(&state, &e).await,
    };
    let name = state
        .devices
        .device(&id)
        .map_or_else(|| id.clone(), |d| d.name);
    let message = format!(
        "I've handed the device \"{name}\" back to you. Its screen may have changed: \
         take a new screenshot before you continue."
    );
    let message = vst_agents::skill_tokens::escape_skill_text(&message);
    match state
        .session_routes
        .send_daemon_message(&agent, message)
        .await
    {
        Ok(_) => Json(state.devices.device(&id)).into_response(),
        Err(e) => {
            state.devices.undo_hand_back(&id, hand_back);
            chat_err_to_response(e).into_response()
        }
    }
}

async fn install(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<DeviceInstallRequest>,
) -> Response {
    let agent = match caller(&state, &headers).await {
        Ok(agent) => agent,
        Err(refused) => return refused,
    };
    let path = PathBuf::from(body.path);
    let installed = state
        .devices
        .install(&id, agent, path, !body.no_source_lines)
        .await;
    reply(&state, installed).await
}

async fn agents_allowed(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<DeviceAgentsAllowedRequest>,
) -> Response {
    match user_only(&headers) {
        Ok(()) => {
            reply(
                &state,
                state.devices.set_agents_allowed(&id, body.allowed).await,
            )
            .await
        }
        Err(refused) => *refused,
    }
}

/// What happened to a session that may hold a device.
#[derive(Clone, Copy)]
enum Change {
    TurnEnded,
    /// It stopped working. A Terminal agent's short turn is never marked as
    /// ended, so this starts the grace after which its devices are free.
    Rested,
    /// The session is done or exited.
    Over,
}

/// What the watcher needs to follow sessions.
#[derive(Clone)]
struct Watcher {
    devices: DeviceService,
    sessions: SessionRoutes,
    store: StoreHandle,
    vst_home: PathBuf,
}

/// Follows session events for as long as the daemon runs.
pub(crate) fn watch_sessions(state: &AppState) -> AbortHandle {
    // Subscribe before returning, so nothing is missed.
    let mut events = state.broadcaster.subscribe();
    let watcher = Watcher {
        devices: state.devices.clone(),
        sessions: state.session_routes.clone(),
        store: state.store.clone(),
        vst_home: state.paths.vst_home().to_path_buf(),
    };
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(ServerEvent::SessionActivity {
                    session_id,
                    last_turn_ended_at: Some(_),
                    ..
                }) => watcher.follow(session_id, Change::TurnEnded).await,
                Ok(ServerEvent::SessionState {
                    session_id,
                    state: LifecycleState::Done | LifecycleState::Exited,
                    ..
                }) => watcher.follow(session_id, Change::Over).await,
                Ok(ServerEvent::SessionState {
                    session_id,
                    state: LifecycleState::WaitingForHuman | LifecycleState::Idle,
                    ..
                }) => watcher.follow(session_id, Change::Rested).await,
                Ok(ServerEvent::SessionState {
                    session_id,
                    state: LifecycleState::Working,
                    ..
                }) => watcher.devices.session_rests(&session_id, false),
                Ok(ServerEvent::SessionDeleted { session_id }) => {
                    watcher.devices.session_deleted(&session_id);
                }
                Ok(ServerEvent::SessionUpdated {
                    session_id,
                    superseded_by: Some(new),
                    ..
                }) => watcher.devices.session_moved(&session_id, &new),
                // These take sessions and captures with them.
                Ok(ServerEvent::WorktreeDeleted { worktree_id }) => {
                    watcher.gone(ScopeKey::worktree(worktree_id)).await;
                }
                Ok(ServerEvent::ProjectDeleted { project_id }) => {
                    watcher.gone(ScopeKey::project(project_id)).await;
                }
                // A lag may have hidden anything.
                Err(RecvError::Lagged(_)) => watcher.sweep().await,
                Ok(_) => {}
                Err(RecvError::Closed) => break,
            }
        }
    })
    .abort_handle()
}

impl Watcher {
    /// Applies a change to a held session. A reset ends the old turn before it
    /// names the replacement, so while one runs this waits for its outcome.
    async fn follow(&self, id: String, change: Change) {
        if !self.devices.held_sessions().contains(&id) {
            return;
        }
        let Some(reset) = self.sessions.reset_cancels.get(&id) else {
            self.apply(&id, change, false).await;
            return;
        };
        let watcher = self.clone();
        tokio::spawn(async move {
            reset.finished().await;
            watcher.apply(&id, change, true).await;
        });
    }

    /// Brings a held session's device in line with the change and the store.
    /// `late` means the change waited for a reset, so newer work outranks it.
    async fn apply(&self, id: &str, change: Change, late: bool) {
        let session = self.store.find_session(id).await.map(|(_, s)| s);
        let working = session
            .as_ref()
            .is_some_and(|s| s.lifecycle.state == LifecycleState::Working);
        if let Some(new) = session.and_then(|s| s.superseded_by) {
            self.devices.session_moved(id, &new);
        } else if working && (late || matches!(change, Change::Rested)) {
            self.devices.session_rests(id, false);
        } else if matches!(change, Change::Over) {
            self.devices.session_ended(id);
        } else if !self.sessions.is_awaiting_approval(id).await {
            // An approval question also ends the "turn"; the agent isn't done.
            match change {
                Change::Rested => self.devices.session_rests(id, true),
                _ => self.devices.session_ended(id),
            }
        }
    }

    /// A worktree or project was deleted.
    async fn gone(&self, scope: ScopeKey) {
        crate::device_capture::forget_scope(&self.devices, &self.vst_home, scope).await;
        self.sweep().await;
    }

    /// Checks every held session against the store.
    async fn sweep(&self) {
        for id in self.devices.held_sessions() {
            match self.store.find_session(&id).await {
                None => self.devices.session_deleted(&id),
                Some((_, session))
                    if session.superseded_by.is_some()
                        || matches!(
                            session.lifecycle.state,
                            LifecycleState::Done | LifecycleState::Exited
                        ) =>
                {
                    self.follow(id, Change::Over).await;
                }
                Some((_, session)) => match session.lifecycle.state {
                    LifecycleState::WaitingForHuman | LifecycleState::Idle => {
                        self.follow(id, Change::Rested).await;
                    }
                    LifecycleState::Working => self.devices.session_rests(&id, false),
                    _ => {}
                },
            }
        }
    }
}
