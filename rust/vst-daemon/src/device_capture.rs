//! Screenshots and screen recordings saved to Artifacts. The user only.

use std::future::Future;
use std::path::{Path as FsPath, PathBuf};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use vst_devices::DeviceError;
use vst_devices::DeviceService;
use vst_types::artifacts::ScopeKey;
use vst_types::devices::{DeviceCaptureRequest, DeviceCaptureResponse, DeviceStatus};

use crate::device_routes::{refusal, user_only};
use crate::server::AppState;

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route(
        "/devices/:id/recording",
        post(start_recording).delete(stop_recording),
    )
}

/// `Pixel 9 (work)` → `pixel-9-work`.
fn slug(name: &str) -> String {
    let parts: Vec<String> = name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|p| !p.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    if parts.is_empty() {
        "device".into()
    } else {
        parts.join("-")
    }
}

/// Creates a new empty `<slug>-HHMM[-n].<extension>` in `dir`.
async fn new_file(dir: PathBuf, stem: String, extension: &str) -> std::io::Result<PathBuf> {
    tokio::fs::create_dir_all(&dir).await?;
    let mut n = 1;
    loop {
        let suffix = if n == 1 {
            String::new()
        } else {
            format!("-{n}")
        };
        let path = dir.join(format!("{stem}{suffix}.{extension}"));
        let open = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .await;
        match open {
            Ok(_) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 100 => n += 1,
            Err(e) => return Err(e),
        }
    }
}

fn not_saved(why: impl std::fmt::Display) -> DeviceError {
    DeviceError::Failed(format!("couldn't save: {why}"))
}

fn captures_dir(vst_home: &FsPath, scope: &ScopeKey) -> PathBuf {
    vst_home
        .join(vst_artifacts::resolver::DEVICE_CAPTURES_DIR)
        .join(scope.scope_kind.as_str())
        .join(&scope.scope_id)
}

/// A worktree or project was deleted: its recordings end and its captures go.
pub(crate) async fn forget_scope(devices: &DeviceService, vst_home: &FsPath, scope: ScopeKey) {
    devices
        .stop_recordings_in(scope.scope_kind, &scope.scope_id)
        .await;
    let removed = tokio::fs::remove_dir_all(captures_dir(vst_home, &scope)).await;
    if let Err(e) = removed.or_else(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(e),
    }) {
        tracing::warn!("[devices] could not delete captures: {e}");
    }
}

/// Runs to its end even if the client leaves, so no empty file is left behind.
async fn detached(
    work: impl Future<Output = Result<String, DeviceError>> + Send + 'static,
) -> Result<String, DeviceError> {
    tokio::spawn(work)
        .await
        .unwrap_or_else(|_| Err(not_saved("the task failed")))
}

/// A new file in the scope's captures folder, named after the device.
async fn capture_file(
    state: &AppState,
    id: &str,
    scope: &ScopeKey,
    extension: &str,
) -> Result<PathBuf, DeviceError> {
    let name = state
        .devices
        .device(id)
        .map_or_else(String::new, |d| d.name);
    let dir = captures_dir(state.paths.vst_home(), scope);
    let stem = format!("{}-{}", slug(&name), chrono::Local::now().format("%H%M"));
    new_file(dir, stem, extension).await.map_err(not_saved)
}

/// The scope to save to, for the user only.
#[allow(clippy::result_large_err)]
async fn scope(
    state: &AppState,
    headers: &HeaderMap,
    body: DeviceCaptureRequest,
) -> Result<ScopeKey, Response> {
    user_only(headers).map_err(|refused| *refused)?;
    let scope = ScopeKey {
        scope_kind: body.scope_kind,
        scope_id: body.scope_id,
    };
    if !state.artifacts.scope_exists(&scope).await {
        let body = serde_json::json!({
            "error": "no_such_scope",
            "message": "Unknown place to save to",
        });
        return Err((StatusCode::NOT_FOUND, Json(body)).into_response());
    }
    Ok(scope)
}

async fn add_to_artifacts(
    artifacts: &vst_artifacts::ArtifactsHandle,
    scope: ScopeKey,
    file: PathBuf,
) -> Result<String, DeviceError> {
    if !artifacts.scope_exists(&scope).await {
        // Nothing will ever list it.
        let _ = tokio::fs::remove_file(&file).await;
        return Err(not_saved("the place to save to is gone"));
    }
    match artifacts.add_file(scope, file).await {
        Ok(row) => Ok(row.path),
        Err(e) => {
            tracing::warn!("[devices] capture not recorded: {e}");
            Err(DeviceError::Failed("couldn't add it to Artifacts".into()))
        }
    }
}

pub(crate) async fn save_screenshot(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<DeviceCaptureRequest>,
) -> Response {
    let scope = match scope(&state, &headers, body).await {
        Ok(scope) => scope,
        Err(refused) => return refused,
    };
    let shared = state.clone();
    let saved = detached(async move {
        let png = shared.devices.screenshot(&id).await?;
        let file = capture_file(&shared, &id, &scope, "png").await?;
        tokio::fs::write(&file, png).await.map_err(not_saved)?;
        add_to_artifacts(&shared.artifacts, scope, file).await
    });
    answer(&state, saved.await).await
}

async fn answer(state: &AppState, saved: Result<String, DeviceError>) -> Response {
    match saved {
        Ok(path) => Json(DeviceCaptureResponse { path }).into_response(),
        Err(e) => refusal(state, &e).await,
    }
}

async fn start_recording(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<DeviceCaptureRequest>,
) -> Response {
    let scope = match scope(&state, &headers, body.clone()).await {
        Ok(scope) => scope,
        Err(refused) => return refused,
    };
    let shared = state.clone();
    let started = detached(async move {
        let state = shared;
        if state.devices.find(&id).await?.status != DeviceStatus::Live {
            return Err(DeviceError::NotLive);
        }
        let file = capture_file(&state, &id, &scope, "mp4").await?;
        let artifacts = state.artifacts.clone();
        let add = move |done| async move { add_to_artifacts(&artifacts, scope, done).await };
        let result = state
            .devices
            .start_recording(&id, body, file.clone(), add)
            .await;
        if result.is_err() {
            // The empty file we reserved.
            let _ = tokio::fs::remove_file(&file).await;
        }
        result.map(|()| file.to_string_lossy().into_owned())
    });
    answer(&state, started.await).await
}

/// The body names the scope again; the recording already knows it.
async fn stop_recording(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(refused) = user_only(&headers) {
        return *refused;
    }
    answer(&state, state.devices.stop_recording(&id).await).await
}
