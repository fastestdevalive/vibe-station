//! Thin REST handlers for in-app browser targets.
//!
//! Routes are relative to `/api` (mounted by `server.rs`):
//! - `POST   /browser/targets`
//! - `GET    /browser/targets`
//! - `GET    /browser/local-addresses`
//! - `GET    /browser/targets/:id`
//! - `DELETE /browser/targets/:id`
//! - `POST   /browser/targets/:id/allow-project`
//! - `POST   /browser/targets/:id/add-assets`
//! - `POST   /browser/opens/take`
//! - `POST   /browser/screenshots`
//! - `POST   /browser/command`
//! - `POST   /browser/command-result`
//!
//! Rules and listener ownership live in `vst-browser`; this module resolves
//! scopes/paths, adapts `vst-artifacts` to [`PageFileReader`], and saves
//! screenshots under the project's data dir.

use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, FromRef, Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use uuid::Uuid;
use vst_artifacts::ARTIFACT_ASSETS_CAP;
use vst_browser::{
    is_safe_rel_path, BoxPageFuture, BrokerError, BrowserRegistry, CreateTargetError, PageFile,
    PageFileReader, PageGrant, PageReadError,
};
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::comment_anchor::PathKind;
use vst_types::events::Broadcaster;
use vst_types::rest::browser::{
    AddTargetAssetsRequest, AddTargetAssetsResponse, AllowProjectResponse, BrowserCommandRequest,
    BrowserCommandResultAck, BrowserCommandResultRequest, BrowserLocalAddressesResponse,
    BrowserOpen, BrowserOpenAck, BrowserTargetKind, BrowserTargetsResponse,
    CreateBrowserTargetRequest, SaveScreenshotRequest, SaveScreenshotResponse,
    TakeBrowserOpensRequest, TakeBrowserOpensResponse,
};
use vst_vibes::folder_guard::canonical_vibe_root;
use vst_ws::broadcaster::WsHub;

use crate::browser_opens::PendingBrowserOpens;
use crate::origin_policy::OriginPolicy;

/// Decoded screenshot cap (5 MiB).
const MAX_SCREENSHOT_BYTES: usize = 5 * 1024 * 1024;
/// Request body cap of the screenshot route: 5 MiB as base64 JSON.
const SCREENSHOT_BODY_LIMIT: usize = 7 * 1024 * 1024;
/// How long the create call then waits for the taken page to be the current one.
const OPEN_SHOWN_WAIT: Duration = Duration::from_secs(3);
/// The 8 bytes every PNG file starts with.
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

/// Where a project's browser screenshots are saved.
async fn browser_shots_dir(
    store: &StoreHandle,
    paths: &Paths,
    scope_kind: ScopeKind,
    scope_id: &str,
) -> Option<PathBuf> {
    let project_id = match scope_kind {
        ScopeKind::Project => store.get_project(scope_id).await.map(|p| p.id),
        ScopeKind::Worktree => store
            .get_all_projects()
            .await
            .into_iter()
            .find(|p| p.worktrees.iter().any(|w| w.id == scope_id))
            .map(|p| p.id),
        // A Vibe belongs to no project and has no Browser pane.
        ScopeKind::Vibe => None,
    }?;
    Some(paths.project_dir(&project_id).join("browser-shots"))
}

/// Everything the browser routes (and [`DaemonPageFileReader`]) need.
#[derive(Clone)]
pub struct BrowserRouteState {
    pub registry: Arc<BrowserRegistry>,
    pub artifacts: vst_artifacts::ArtifactsHandle,
    pub store: StoreHandle,
    pub paths: Paths,
    pub broadcaster: Broadcaster,
    pub ws_hub: Arc<WsHub>,
    pub pending_opens: PendingBrowserOpens,
    pub origin_policy: OriginPolicy,
    pub no_auth: bool,
    pub vibes_root: PathBuf,
}

/// Routes relative to `/api`, so `server.rs` can `.merge(browser_routes::routes::<AppState>())`
/// inside the existing `/api` router (and keep the auth/network layers).
pub fn routes<S>() -> Router<S>
where
    S: Clone + Send + Sync + 'static,
    BrowserRouteState: FromRef<S>,
{
    Router::new()
        .route("/browser/targets", get(list_targets).post(create_target))
        .route(
            "/browser/targets/:id",
            get(get_target).delete(remove_target),
        )
        .route("/browser/local-addresses", get(local_addresses))
        .route("/browser/targets/:id/allow-project", post(allow_project))
        .route("/browser/targets/:id/add-assets", post(add_assets))
        .route("/browser/opens/take", post(take_opens))
        .route(
            "/browser/screenshots",
            post(save_screenshot).layer(DefaultBodyLimit::max(SCREENSHOT_BODY_LIMIT)),
        )
        .route("/browser/command", post(browser_command))
        .route("/browser/command-result", post(browser_command_result))
}

fn error_response(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": code, "message": message })),
    )
        .into_response()
}

fn validation_error(message: &str) -> Response {
    error_response(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message)
}

fn target_not_found() -> Response {
    error_response(
        StatusCode::NOT_FOUND,
        "TARGET_NOT_FOUND",
        "No such browser target",
    )
}

fn read_error_response(err: PageReadError) -> Response {
    match err {
        PageReadError::Denied | PageReadError::Unsupported => {
            error_response(StatusCode::FORBIDDEN, "FORBIDDEN", "Operation denied")
        }
        PageReadError::NotFound => error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "Not found"),
        PageReadError::TooLarge => error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "VALIDATION_ERROR",
            "File too large",
        ),
    }
}

async fn resolve_scope_root(
    state: &BrowserRouteState,
    scope_kind: ScopeKind,
    scope_id: &str,
) -> Option<PathBuf> {
    match scope_kind {
        ScopeKind::Project => state
            .store
            .get_project(scope_id)
            .await
            .map(|p| PathBuf::from(p.absolute_path)),
        ScopeKind::Worktree => {
            for project in state.store.get_all_projects().await {
                if project.worktrees.iter().any(|w| w.id == scope_id) {
                    return Some(state.paths.worktree_path(&project.id, scope_id));
                }
            }
            None
        }
        ScopeKind::Vibe => {
            let folder = PathBuf::from(state.store.get_vibe(scope_id).await?.folder);
            let vibes_root = state.vibes_root.clone();
            tokio::task::spawn_blocking(move || canonical_vibe_root(&vibes_root, &folder))
                .await
                .ok()
                .flatten()
        }
    }
}

fn build_grant(
    root: &FsPath,
    path: &str,
    path_kind: PathKind,
    artifact_id: Option<String>,
) -> Result<PageGrant, String> {
    match path_kind {
        PathKind::Repo => {
            let rel = if FsPath::new(path).is_absolute() {
                FsPath::new(path)
                    .strip_prefix(root)
                    .map_err(|_| "path is outside the scope root".to_string())?
                    .to_string_lossy()
                    .replace('\\', "/")
            } else {
                path.trim_start_matches('/').to_string()
            };
            if !is_safe_rel_path(&rel) {
                return Err("path must be a safe scope-relative path".into());
            }
            Ok(PageGrant {
                document_path: root.join(&rel),
                document_rel_path: rel,
                scope_root: Some(root.to_path_buf()),
                artifact_id: None,
            })
        }
        PathKind::Artifact => {
            let doc = PathBuf::from(path);
            if !doc.is_absolute() {
                return Err("artifact paths must be absolute".into());
            }
            let Some(name) = doc.file_name().and_then(|n| n.to_str()) else {
                return Err("artifact path needs a file name".into());
            };
            if !is_safe_rel_path(name) {
                return Err("artifact file name is not safe".into());
            }
            Ok(PageGrant {
                document_rel_path: name.to_string(),
                document_path: doc,
                scope_root: None,
                artifact_id,
            })
        }
    }
}

/// The caller's `Origin`, when the daemon's own policy accepts it.
fn ui_origin(state: &BrowserRouteState, headers: &HeaderMap) -> Option<String> {
    let text = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let origin = text(header::ORIGIN)?;
    let allowed = if state.no_auth {
        state.origin_policy.origin_host_allowed(origin)
    } else {
        state
            .origin_policy
            .origin_allowed(origin, text(header::HOST))
    };
    allowed.then(|| origin.to_string())
}

fn create_error_response(err: CreateTargetError) -> Response {
    match err {
        CreateTargetError::InvalidTarget(m) => {
            error_response(StatusCode::BAD_REQUEST, "INVALID_TARGET", &m)
        }
        CreateTargetError::PortConflict(m) => {
            error_response(StatusCode::CONFLICT, "PORT_CONFLICT", &m)
        }
    }
}

/// An absolute report path becomes scope-relative when it is inside the root,
/// and an artifact path otherwise. `None`: there is no such file.
async fn locate_report(
    root: &FsPath,
    path: &str,
    path_kind: PathKind,
) -> Option<(String, PathKind)> {
    if path_kind != PathKind::Repo || !FsPath::new(path).is_absolute() {
        return Some((path.to_string(), path_kind));
    }
    let canonical = tokio::fs::canonicalize(path).await.ok()?;
    let root = tokio::fs::canonicalize(root)
        .await
        .unwrap_or_else(|_| root.to_path_buf());
    Some(match canonical.strip_prefix(&root) {
        Ok(rel) => (rel.to_string_lossy().into_owned(), PathKind::Repo),
        Err(_) => (canonical.to_string_lossy().into_owned(), PathKind::Artifact),
    })
}

fn report_not_found() -> Response {
    error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "Report file not found")
}

/// What messages call the scope.
fn scope_noun(kind: ScopeKind) -> &'static str {
    match kind {
        ScopeKind::Worktree => "worktree",
        ScopeKind::Project => "project",
        ScopeKind::Vibe => "vibe",
    }
}

fn unknown_scope(kind: ScopeKind, id: &str) -> Response {
    let message = format!(
        "Unknown {} \"{id}\". Check --worktree/--project or $VST_WORKTREE.",
        scope_noun(kind)
    );
    error_response(StatusCode::FORBIDDEN, "FORBIDDEN", &message)
}

/// Wait until a window focuses the opened page, so the caller's next command acts
/// on it: `target_id` for a dev URL, any report target of the scope otherwise.
/// Giving up is not an error; the open was taken.
async fn wait_until_current(
    registry: &BrowserRegistry,
    before: u64,
    scope: &ScopeKey,
    target_id: Option<&str>,
) {
    let broker = registry.broker();
    let mut changes = broker.focus_changes();
    let shown = async {
        loop {
            for id in broker.focused_since(before, scope.scope_kind, &scope.scope_id) {
                let opened = match target_id {
                    Some(wanted) => id == wanted,
                    None => registry
                        .get_target(&id)
                        .await
                        .is_some_and(|t| t.kind == BrowserTargetKind::Report),
                };
                if opened {
                    return;
                }
            }
            if changes.changed().await.is_err() {
                return;
            }
        }
    };
    // A timeout only means no window showed it yet.
    let _ = tokio::time::timeout(OPEN_SHOWN_WAIT, shown).await;
}

async fn local_addresses() -> Response {
    let addresses = tokio::task::spawn_blocking(vst_routes::mobile_auth::own_ipv4_addrs)
        .await
        .unwrap_or_default()
        .iter()
        .map(ToString::to_string)
        .collect();
    Json(BrowserLocalAddressesResponse { addresses }).into_response()
}

async fn create_target(
    State(state): State<BrowserRouteState>,
    headers: HeaderMap,
    Json(body): Json<CreateBrowserTargetRequest>,
) -> Response {
    let Some(root) = resolve_scope_root(&state, body.scope_kind, &body.scope_id).await else {
        return unknown_scope(body.scope_kind, &body.scope_id);
    };
    if body.open == Some(true) && body.scope_kind == ScopeKind::Vibe {
        return validation_error("The in-app browser is not available in Vibe chats");
    }
    let scope = ScopeKey {
        scope_kind: body.scope_kind,
        scope_id: body.scope_id.clone(),
    };
    let origin = ui_origin(&state, &headers);
    let opened_by = crate::server::caller_session_id(&headers).map(str::to_string);
    match body.kind {
        BrowserTargetKind::Dev => create_dev(&state, scope, body, origin, opened_by).await,
        BrowserTargetKind::Report => {
            create_report(&state, &root, scope, body, origin, opened_by).await
        }
    }
}

/// Hand an `open` to a window and, once one takes it, wait for the page to be
/// the current one. Returns whether it is still queued.
async fn deliver_open(state: &BrowserRouteState, scope: &ScopeKey, open: BrowserOpen) -> bool {
    let before = state.registry.broker().focus_seq();
    let target_id = open.target_id.clone();
    let queued = state
        .pending_opens
        .deliver(&state.ws_hub, &state.broadcaster, open)
        .await;
    if !queued {
        wait_until_current(&state.registry, before, scope, target_id.as_deref()).await;
    }
    queued
}

async fn create_dev(
    state: &BrowserRouteState,
    scope: ScopeKey,
    body: CreateBrowserTargetRequest,
    origin: Option<String>,
    opened_by: Option<String>,
) -> Response {
    let Some(url) = body.url.as_deref() else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_TARGET",
            "url is required for dev targets",
        );
    };
    let raw = url.to_string();
    let url = tokio::task::spawn_blocking(move || {
        vst_browser::proxy::own_address_as_localhost(&raw, vst_routes::mobile_auth::own_ipv4_addrs)
    })
    .await
    .unwrap_or_else(|_| url.to_string());
    let url = url.as_str();
    let mut info = match state
        .registry
        .create_dev_target(scope.clone(), url, body.client_host.as_deref())
        .await
    {
        Ok(info) => info,
        Err(e) => return create_error_response(e),
    };
    if let Some(origin) = origin {
        state
            .registry
            .add_parent_origin(&info.target_id, &origin)
            .await;
    }
    if body.open == Some(true) {
        info.warning = vst_browser::proxy::unreachable_dev_server(url)
            .await
            .map(|host| format!("nothing is listening on {host} yet."));
        let open = BrowserOpen {
            open_id: Uuid::new_v4().to_string(),
            scope_kind: scope.scope_kind,
            scope_id: scope.scope_id.clone(),
            kind: BrowserTargetKind::Dev,
            url: Some(url.to_string()),
            path: None,
            target_id: Some(info.target_id.clone()),
            opened_by,
        };
        info.queued = deliver_open(state, &scope, open).await.then_some(true);
    }
    Json(info).into_response()
}

async fn create_report(
    state: &BrowserRouteState,
    root: &FsPath,
    scope: ScopeKey,
    body: CreateBrowserTargetRequest,
    origin: Option<String>,
    opened_by: Option<String>,
) -> Response {
    let Some(requested_path) = body.path.as_deref() else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_TARGET",
            "path is required for report targets",
        );
    };
    let requested = body.path_kind.unwrap_or(PathKind::Repo);
    let Some((path, path_kind)) = locate_report(root, requested_path, requested).await else {
        return report_not_found();
    };
    let artifact_id = if path_kind == PathKind::Artifact {
        let Ok(canon) = tokio::fs::canonicalize(&path).await else {
            return report_not_found();
        };
        match state.artifacts.authorize_read(&scope, &canon).await {
            Some(id) => Some(id),
            None => {
                let message = format!(
                    "{requested_path} is outside this {} and is not an artifact. Add it first: \
                     vst artifact add <file> [--assets <dir>], then open it again.",
                    scope_noun(body.scope_kind)
                );
                return error_response(StatusCode::FORBIDDEN, "FORBIDDEN", &message);
            }
        }
    } else {
        None
    };
    let grant = match build_grant(root, &path, path_kind, artifact_id) {
        Ok(g) => g,
        Err(msg) => return error_response(StatusCode::BAD_REQUEST, "INVALID_TARGET", &msg),
    };
    if !tokio::fs::metadata(&grant.document_path)
        .await
        .is_ok_and(|m| m.is_file())
    {
        return report_not_found();
    }
    let is_html = grant
        .document_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("html") || e.eq_ignore_ascii_case("htm"));
    if !is_html {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_TARGET",
            "A report must be an .html or .htm file",
        );
    }
    // An agent's `open` only names the file: the window that takes it makes its
    // own listener, so one made here would be a target no pane shows.
    if body.open == Some(true) {
        let path = if path_kind == PathKind::Artifact {
            path
        } else {
            grant.document_rel_path
        };
        let open = BrowserOpen {
            open_id: Uuid::new_v4().to_string(),
            scope_kind: body.scope_kind,
            scope_id: body.scope_id,
            kind: BrowserTargetKind::Report,
            url: None,
            path: Some(path),
            target_id: None,
            opened_by,
        };
        let queued = deliver_open(state, &scope, open).await;
        return Json(BrowserOpenAck {
            kind: BrowserTargetKind::Report,
            target_id: None,
            queued: queued.then_some(true),
            warning: None,
        })
        .into_response();
    }
    let info = match state
        .registry
        .create_report_target(scope, grant, body.client_host.as_deref())
        .await
    {
        Ok(info) => info,
        Err(e) => return create_error_response(e),
    };
    if let Some(origin) = origin {
        state
            .registry
            .add_parent_origin(&info.target_id, &origin)
            .await;
    }
    Json(info).into_response()
}

async fn take_opens(
    State(state): State<BrowserRouteState>,
    Json(body): Json<TakeBrowserOpensRequest>,
) -> Json<TakeBrowserOpensResponse> {
    Json(TakeBrowserOpensResponse {
        opens: state.pending_opens.take(body.scope_kind, &body.scope_id),
    })
}

async fn get_target(State(state): State<BrowserRouteState>, Path(id): Path<String>) -> Response {
    match state.registry.get_target(&id).await {
        Some(info) => Json(info).into_response(),
        None => target_not_found(),
    }
}

async fn list_targets(State(state): State<BrowserRouteState>) -> Json<BrowserTargetsResponse> {
    Json(BrowserTargetsResponse {
        targets: state.registry.list_targets().await,
    })
}

async fn remove_target(State(state): State<BrowserRouteState>, Path(id): Path<String>) -> Response {
    if state.registry.remove_target(&id).await {
        StatusCode::NO_CONTENT.into_response()
    } else {
        target_not_found()
    }
}

async fn allow_project(State(state): State<BrowserRouteState>, Path(id): Path<String>) -> Response {
    match state.registry.allow_project(&id).await {
        Some(_) => Json(AllowProjectResponse { allowed: true }).into_response(),
        None => target_not_found(),
    }
}

async fn add_assets(
    State(state): State<BrowserRouteState>,
    Path(id): Path<String>,
    Json(body): Json<AddTargetAssetsRequest>,
) -> Response {
    if body.paths.is_empty() {
        return validation_error("paths must not be empty");
    }
    if body.paths.len() > ARTIFACT_ASSETS_CAP {
        return validation_error(&format!("too many asset paths (max {ARTIFACT_ASSETS_CAP})"));
    }
    match state.registry.add_target_assets(&id, body.paths).await {
        None => target_not_found(),
        Some(Ok(resp)) => Json(resp).into_response(),
        Some(Err(e)) => read_error_response(e),
    }
}

async fn browser_command(
    State(state): State<BrowserRouteState>,
    Json(body): Json<BrowserCommandRequest>,
) -> Response {
    if let (Some(kind), Some(id)) = (body.scope_kind, body.scope_id.as_deref()) {
        if resolve_scope_root(&state, kind, id).await.is_none() {
            return unknown_scope(kind, id);
        }
    }
    let scope = body.scope_kind.map_or("worktree or project", scope_noun);
    match state.registry.broker().send(body).await {
        Ok(resp) => Json(resp).into_response(),
        Err(BrokerError::NoBrowserPane) => error_response(
            StatusCode::CONFLICT,
            "NO_BROWSER_PANE",
            &format!(
                "No window is showing a page for this {scope}. If you already ran \
                 \"vst browser open\", it is queued until someone views it."
            ),
        ),
        Err(BrokerError::UnknownTarget(id)) => error_response(
            StatusCode::NOT_FOUND,
            "TARGET_NOT_FOUND",
            &format!("No browser target {id}. Run vst browser open first."),
        ),
        Err(BrokerError::Timeout) => error_response(
            StatusCode::GATEWAY_TIMEOUT,
            "TIMEOUT",
            "Browser command timed out: check the page is visible in a vibe-station window, then retry",
        ),
        Err(BrokerError::NoBroadcaster) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            "Browser command broadcaster is unavailable",
        ),
    }
}

async fn browser_command_result(
    State(state): State<BrowserRouteState>,
    Json(body): Json<BrowserCommandResultRequest>,
) -> Response {
    let _ = state.registry.broker().complete_result(body);
    Json(BrowserCommandResultAck { ok: true }).into_response()
}

async fn save_screenshot(
    State(state): State<BrowserRouteState>,
    Json(body): Json<SaveScreenshotRequest>,
) -> Response {
    let decoded = match base64::engine::general_purpose::STANDARD.decode(body.png_base64.as_bytes())
    {
        Ok(bytes) => bytes,
        Err(_) => return validation_error("pngBase64 is not valid base64"),
    };
    if decoded.is_empty() {
        return validation_error("pngBase64 is empty");
    }
    if decoded.len() > MAX_SCREENSHOT_BYTES {
        return validation_error("screenshot exceeds 5 MiB");
    }
    if !decoded.starts_with(PNG_SIGNATURE) {
        return validation_error("pngBase64 is not a PNG image");
    }
    let Some(dir) =
        browser_shots_dir(&state.store, &state.paths, body.scope_kind, &body.scope_id).await
    else {
        return unknown_scope(body.scope_kind, &body.scope_id);
    };
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        tracing::warn!("[vst] browser screenshot dir create failed: {e}");
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL",
            "Could not create screenshot directory",
        );
    }
    let file_name = format!("{}.png", Uuid::new_v4());
    let dest = dir.join(file_name);
    if let Err(e) = tokio::fs::write(&dest, &decoded).await {
        tracing::warn!("[vst] browser screenshot write failed: {e}");
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL",
            "Could not save screenshot",
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600));
    }
    Json(SaveScreenshotResponse {
        path: dest.to_string_lossy().into_owned(),
    })
    .into_response()
}

// ─── PageFileReader adapter ──────────────────────────────────────────────────

/// Adapts `vst_artifacts::ArtifactsHandle::open_page_file` (the owner of the
/// 5 security gates) to `vst-browser`'s trait, reading the opened descriptor
/// into bytes for the listener.
pub struct DaemonPageFileReader {
    artifacts: vst_artifacts::ArtifactsHandle,
}

impl DaemonPageFileReader {
    pub fn new(artifacts: vst_artifacts::ArtifactsHandle) -> Self {
        Self { artifacts }
    }
}

fn map_artifact_page_error(err: vst_artifacts::PageReadError) -> PageReadError {
    match err {
        vst_artifacts::PageReadError::Denied => PageReadError::Denied,
        vst_artifacts::PageReadError::NotFound => PageReadError::NotFound,
        vst_artifacts::PageReadError::TooLarge { .. } => PageReadError::TooLarge,
    }
}

impl PageFileReader for DaemonPageFileReader {
    fn open_page_file<'a>(
        &'a self,
        scope: ScopeKey,
        grant: PageGrant,
        rel_path: String,
        allow_project: bool,
    ) -> BoxPageFuture<'a, Result<PageFile, PageReadError>> {
        Box::pin(async move {
            if vst_artifacts::page_mime(FsPath::new(&rel_path)).is_none() {
                return Err(PageReadError::Unsupported);
            }
            let artifact_grant = if let Some(artifact_id) = grant.artifact_id {
                vst_artifacts::PageGrant::Artifact { artifact_id }
            } else if grant.scope_root.is_some() {
                vst_artifacts::PageGrant::Repo {
                    doc: PathBuf::from(&grant.document_rel_path),
                }
            } else {
                return Err(PageReadError::Denied);
            };
            let page = self
                .artifacts
                .open_page_file(&scope, &artifact_grant, &rel_path, allow_project)
                .await
                .map_err(map_artifact_page_error)?;
            let bytes = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
                use std::io::Read;
                let mut file: &std::fs::File = &page.file;
                let mut buf = Vec::with_capacity(page.len.min(usize::MAX as u64) as usize);
                file.read_to_end(&mut buf)?;
                Ok(buf)
            })
            .await
            .map_err(|_| PageReadError::Denied)?
            .map_err(|_| PageReadError::Denied)?;
            Ok(PageFile {
                bytes,
                mime: page.mime,
                path: page.path,
            })
        })
    }

    fn add_page_assets<'a>(
        &'a self,
        scope: ScopeKey,
        grant: PageGrant,
        paths: Vec<String>,
    ) -> BoxPageFuture<'a, Result<AddTargetAssetsResponse, PageReadError>> {
        Box::pin(async move {
            let Some(artifact_id) = grant.artifact_id else {
                return Err(PageReadError::Denied);
            };
            match self
                .artifacts
                .add_assets_to_artifact(&scope, &artifact_id, paths)
                .await
            {
                Ok(r) => Ok(AddTargetAssetsResponse {
                    added: r.added as u64,
                    skipped_denied: r.skipped_denied as u64,
                }),
                Err(vst_artifacts::AddError::ArtifactNotFound) => Err(PageReadError::NotFound),
                Err(_) => Err(PageReadError::Denied),
            }
        })
    }
}
