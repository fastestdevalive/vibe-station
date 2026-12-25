#![forbid(unsafe_code)]
//! `vst-browser` — separate-origin HTTP listeners for in-app browser targets.
//!
//! Depends on `vst-types` only. File access is injected through
//! [`PageFileReader`] (implemented over `vst-artifacts` in `vst-daemon`, wired in its `server.rs`), and the
//! listener binding follows the daemon's `NetworkControl` watch receiver.
//!
//! - Report listener: `http://<host>:<port>/<token>/<path>` with
//!   `Referrer-Policy: same-origin`, `nosniff`, `no-store`, HTML `docId`
//!   stamping, bridge injection and a per-target blocked-asset counter.
//! - Dev proxy listener (`proxy.rs`): one reverse-proxy listener per loopback
//!   dev-server origin, cookie jar, WebSocket HMR tunnel and `/__vst_auth`
//!   cookie bootstrap.
//! - Lifecycle (`conn.rs`): removal closes live connections; idle targets are
//!   swept after [`IDLE_LIMIT`].
//! - Port tunnel support (`ports.rs`): whose a loopback port is, and whether
//!   the server there is another daemon.
//! - Running ports (`running.rs`): what listens on this machine, and which
//!   agent or folder started it.
//! - Command broker (`broker.rs`): WS/REST requestId correlation and focused
//!   browser pane tracking.

pub mod broker;
mod conn;
mod cookies;
mod csp;
mod http_util;
mod inject;
pub mod ports;
pub mod proxy;
pub mod report;
pub mod running;

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use tokio::sync::{watch, Mutex};
use uuid::Uuid;
use vst_types::artifacts::ScopeKey;
use vst_types::events::Broadcaster;
use vst_types::rest::browser::{AddTargetAssetsResponse, BrowserTargetInfo, BrowserTargetKind};

use crate::broker::CommandBroker as Broker;
pub use crate::broker::{BrokerError, CommandBroker};
use crate::conn::{Activity, ListenerHandle};
pub use crate::conn::{Clock, PortRange};
pub use crate::http_util::is_safe_rel_path;
use crate::inject::ParentOrigins;
use crate::proxy::{parse_dev_url, spawn_dev_listener, DevContext};
use crate::report::{
    file_state, spawn_report_listener, FileState, PathSet, ReportContext, UsedFiles,
};

/// Bound on one `tailscale serve` CLI invocation run on the blocking pool.
const TAILSCALE_CLI_TIMEOUT: Duration = Duration::from_secs(5);
/// A target with no activity and no open WebSocket for this long is removed.
pub const IDLE_LIMIT: Duration = Duration::from_secs(20 * 60);
const SWEEP_INTERVAL: Duration = Duration::from_secs(60);

type ActivityMap = Arc<StdMutex<HashMap<String, Arc<Activity>>>>;

/// Boxed future returned by [`PageFileReader`] methods.
pub type BoxPageFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Bytes of one page file served to a browser target.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PageFile {
    pub bytes: Vec<u8>,
    /// `Content-Type` of the file; the reader owns which types are served.
    pub mime: String,
    /// Canonical absolute path of the opened file (diagnostics only).
    pub path: PathBuf,
}

/// Why a page file could not be opened. The listener maps these to 403/404/413.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PageReadError {
    /// Failed a grant, denylist, dot-component, symlink or file-type gate.
    Denied,
    /// Missing file (or missing scope/artifact row).
    NotFound,
    /// Larger than the page-file cap.
    TooLarge,
    /// Not a file type a page may load.
    Unsupported,
}

/// What a page URL is allowed to read. `open_page_file` receives the requested
/// URL-relative path alongside this grant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PageGrant {
    /// URL-relative path of the document (no leading slash), mirroring the
    /// scope-root-relative path for in-repo reports or the file name for an
    /// artifact outside the root.
    pub document_rel_path: String,
    /// Absolute on-disk path of the document.
    pub document_path: PathBuf,
    /// Worktree/project root when the document lives inside the scope.
    pub scope_root: Option<PathBuf>,
    /// Artifact row id when the document is an artifact row outside the root.
    pub artifact_id: Option<String>,
}

/// The single file-access seam between `vst-browser` and the artifact gate.
pub trait PageFileReader: Send + Sync {
    /// Open `rel_path` for a browser page, applying the 5 security gates.
    /// `allow_project` widens an in-repo document's folder grant to the scope
    /// root for this target only.
    fn open_page_file<'a>(
        &'a self,
        scope: ScopeKey,
        grant: PageGrant,
        rel_path: String,
        allow_project: bool,
    ) -> BoxPageFuture<'a, Result<PageFile, PageReadError>>;

    /// Record additional asset paths for the target's artifact document.
    /// Default: unsupported → everything counts as skipped/denied.
    fn add_page_assets<'a>(
        &'a self,
        _scope: ScopeKey,
        _grant: PageGrant,
        paths: Vec<String>,
    ) -> BoxPageFuture<'a, Result<AddTargetAssetsResponse, PageReadError>> {
        let skipped = paths.len() as u64;
        Box::pin(async move {
            Ok(AddTargetAssetsResponse {
                added: 0,
                skipped_denied: skipped,
            })
        })
    }
}

/// Per-port HTTPS exposure seam (`tailscale serve`); implemented by
/// `vst-lifecycle` and injected from `vst-daemon/src/server.rs`.
pub trait TailscalePortPort: Send + Sync {
    fn expose(&self, port: u16) -> Result<(), String>;
    fn unexpose(&self, port: u16) -> Result<(), String>;
}

/// Why a target could not be created.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CreateTargetError {
    /// Malformed request fields (`path` missing, unsupported kind, bad host).
    InvalidTarget(String),
    /// The scope/root does not exist or is not readable.
    /// No listener port could be bound.
    PortConflict(String),
}

impl fmt::Display for CreateTargetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CreateTargetError::InvalidTarget(m) => write!(f, "invalid target: {m}"),
            CreateTargetError::PortConflict(m) => write!(f, "port conflict: {m}"),
        }
    }
}

impl std::error::Error for CreateTargetError {}

enum TargetKind {
    Report(Arc<ReportContext>),
    Dev(Arc<DevContext>),
}

struct Target {
    kind: TargetKind,
    listener: ListenerHandle,
}

impl Target {
    fn port(&self) -> u16 {
        self.listener.port()
    }

    fn info(&self) -> BrowserTargetInfo {
        match &self.kind {
            TargetKind::Report(ctx) => self.info_for(&ctx.client_host, ""),
            TargetKind::Dev(ctx) => self.info_for(&ctx.client_host, &ctx.initial_path),
        }
    }

    /// The wire info as seen from `client_host`; `path` is the dev page asked for.
    fn info_for(&self, client_host: &str, path: &str) -> BrowserTargetInfo {
        let port = self.listener.port();
        match &self.kind {
            TargetKind::Report(ctx) => BrowserTargetInfo {
                target_id: ctx.target_id.clone(),
                kind: BrowserTargetKind::Report,
                scope_kind: ctx.scope.scope_kind,
                scope_id: ctx.scope.scope_id.clone(),
                port,
                token: ctx.token.clone(),
                url: format!(
                    "{}://{}:{}{}/{}",
                    target_scheme(ctx.tailscale_exposed.load(Ordering::SeqCst), client_host),
                    client_host,
                    port,
                    ctx.path_prefix,
                    encode_url_path(&ctx.grant.document_rel_path),
                ),
                bootstrap_url: None,
                path_prefix: ctx.path_prefix.clone(),
                blocked_assets: ctx.blocked.len(),
                blocked_outside: ctx.outside.len(),
                content_stamp: None,
                queued: None,
                warning: None,
                blocked_asset_paths: ctx.blocked_paths_snapshot(),
                allow_project: ctx.allow_project.load(Ordering::SeqCst),
            },
            TargetKind::Dev(ctx) => {
                let base = format!(
                    "{}://{}:{port}",
                    target_scheme(ctx.tailscale_exposed.load(Ordering::SeqCst), client_host),
                    client_host
                );
                let bootstrap_url = format!(
                    "{base}/__vst_auth?token={}&next={}",
                    ctx.token,
                    encode_url_path(path)
                );
                BrowserTargetInfo {
                    target_id: ctx.target_id.clone(),
                    kind: BrowserTargetKind::Dev,
                    scope_kind: ctx.scope.scope_kind,
                    scope_id: ctx.scope.scope_id.clone(),
                    port,
                    token: ctx.token.clone(),
                    url: format!("{base}{path}"),
                    bootstrap_url: Some(bootstrap_url),
                    path_prefix: ctx.path_prefix.clone(),
                    blocked_assets: 0,
                    blocked_outside: 0,
                    content_stamp: None,
                    queued: None,
                    warning: None,
                    blocked_asset_paths: Vec::new(),
                    allow_project: ctx.allow_project.load(Ordering::SeqCst),
                }
            }
        }
    }

    fn tailscale_exposed(&self) -> bool {
        match &self.kind {
            TargetKind::Report(ctx) => ctx.tailscale_exposed.load(Ordering::SeqCst),
            TargetKind::Dev(ctx) => ctx.tailscale_exposed.load(Ordering::SeqCst),
        }
    }

    fn mark_tailscale_exposed(&self) {
        match &self.kind {
            TargetKind::Report(ctx) => ctx.tailscale_exposed.store(true, Ordering::SeqCst),
            TargetKind::Dev(ctx) => ctx.tailscale_exposed.store(true, Ordering::SeqCst),
        }
    }

    fn allow_project(&self) {
        match &self.kind {
            TargetKind::Report(ctx) => {
                ctx.allow_project.store(true, Ordering::SeqCst);
                ctx.clear_blocked();
            }
            TargetKind::Dev(ctx) => ctx.allow_project.store(true, Ordering::SeqCst),
        }
    }

    fn blocked_assets(&self) -> u64 {
        match &self.kind {
            TargetKind::Report(ctx) => ctx.blocked.len(),
            TargetKind::Dev(_) => 0,
        }
    }

    fn parent_origins(&self) -> &ParentOrigins {
        match &self.kind {
            TargetKind::Report(ctx) => &ctx.parent_origins,
            TargetKind::Dev(ctx) => &ctx.parent_origins,
        }
    }

    fn activity(&self) -> &Arc<Activity> {
        match &self.kind {
            TargetKind::Report(ctx) => &ctx.activity,
            TargetKind::Dev(ctx) => &ctx.activity,
        }
    }
}

/// A hash of the files a report used that have changed since they were served, so a page that only loads more
/// files keeps its stamp.
fn content_stamp(used: Vec<(PathBuf, FileState)>) -> String {
    let mut hash = DefaultHasher::new();
    for (path, served) in used {
        let now = file_state(&path);
        if now != served {
            path.hash(&mut hash);
            now.hash(&mut hash);
        }
    }
    format!("{:016x}", hash.finish())
}

struct RegistryInner {
    targets: HashMap<String, Arc<Target>>,
    /// Last successfully bound port per target identity (scope + document or
    /// dev origin), so reopening the same target preserves `localStorage`.
    port_hints: HashMap<String, u16>,
}

/// Owns every live listener. Dropping the registry stops all listeners.
pub struct BrowserRegistry {
    network: watch::Receiver<bool>,
    page_files: Arc<dyn PageFileReader>,
    broker: Arc<Broker>,
    tailscale: Option<Arc<dyn TailscalePortPort>>,
    daemon_port: Option<u16>,
    port_range: Option<PortRange>,
    inner: Mutex<RegistryInner>,
    /// Same keys as `inner.targets`, reachable from the sync focus hook.
    activity: ActivityMap,
    clock: Clock,
}

impl BrowserRegistry {
    pub fn new(network: watch::Receiver<bool>, page_files: Arc<dyn PageFileReader>) -> Self {
        Self {
            network,
            page_files,
            broker: Arc::new(CommandBroker::new()),
            tailscale: None,
            daemon_port: None,
            port_range: None,
            inner: Mutex::new(RegistryInner {
                targets: HashMap::new(),
                port_hints: HashMap::new(),
            }),
            activity: ActivityMap::default(),
            clock: Arc::new(Instant::now),
        }
    }

    /// Replace the idle clock (tests).
    #[must_use]
    pub fn with_clock(mut self, clock: Clock) -> Self {
        self.clock = clock;
        self
    }

    /// Wire the daemon's event broadcaster so commands reach WS clients.
    #[must_use]
    pub fn with_broadcaster(self, broadcaster: Broadcaster) -> Self {
        self.broker.set_broadcaster(broadcaster);
        self
    }

    /// The daemon's own listening port; dev proxy targets may never point at it.
    #[must_use]
    pub fn with_daemon_port(mut self, port: u16) -> Self {
        self.daemon_port = Some(port);
        self
    }

    /// Keep every listener port inside `range` (`None`: ephemeral ports).
    #[must_use]
    pub fn with_port_range(mut self, range: Option<PortRange>) -> Self {
        self.port_range = range;
        self
    }

    /// Per-port Tailscale serve exposure seam (non-fatal warnings on error).
    #[must_use]
    pub fn with_tailscale_port(mut self, tailscale: Arc<dyn TailscalePortPort>) -> Self {
        self.tailscale = Some(tailscale);
        self
    }

    pub fn broker(&self) -> Arc<CommandBroker> {
        self.broker.clone()
    }

    /// The `BrowserFocusHook` closure for `DispatchContext`.
    pub fn focus_hook(
        &self,
    ) -> Arc<dyn Fn(Option<String>, vst_types::ws::BrowserFocusUpdate) + Send + Sync> {
        let broker = self.broker.clone();
        let activity = self.activity.clone();
        Arc::new(move |conn, update| apply_focus(&broker, &activity, conn, update))
    }

    pub fn update_browser_focus(
        &self,
        conn_id: Option<String>,
        update: vst_types::ws::BrowserFocusUpdate,
    ) {
        apply_focus(&self.broker, &self.activity, conn_id, update);
    }

    /// Remove targets idle for [`IDLE_LIMIT`].
    pub async fn sweep_idle(&self) {
        let idle: Vec<String> = {
            let inner = self.inner.lock().await;
            inner
                .targets
                .iter()
                .filter(|(_, t)| t.activity().idle_for(IDLE_LIMIT))
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in idle {
            self.remove_if(&id, |t| t.activity().idle_for(IDLE_LIMIT))
                .await;
        }
    }

    /// Run [`Self::sweep_idle`] every minute for as long as the registry lives.
    pub fn spawn_sweeper(self: &Arc<Self>) {
        let registry = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(SWEEP_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let Some(registry) = registry.upgrade() else {
                    break;
                };
                registry.sweep_idle().await;
            }
        });
    }

    /// Allow one validated UI origin to control and read a target's pages.
    pub async fn add_parent_origin(&self, id: &str, origin: &str) {
        if let Some(target) = self.inner.lock().await.targets.get(id) {
            target.parent_origins().add(origin);
        }
    }

    fn track(&self, target_id: &str) -> Arc<Activity> {
        let activity = Activity::new(self.clock.clone());
        self.activity
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(target_id.to_string(), activity.clone());
        activity
    }

    fn untrack(&self, target_id: &str) {
        self.activity
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(target_id);
    }

    /// Expose a listener port over `tailscale serve` only when network access is
    /// on and the viewer reached us through a Tailnet (`*.ts.net`) host. The CLI
    /// runs on the blocking pool with a bounded timeout so it never stalls Tokio
    /// worker threads. Returns whether the port was actually exposed.
    async fn expose_tailscale(&self, host: &str, port: u16) -> bool {
        if !*self.network.borrow() || !host.ends_with(".ts.net") {
            return false;
        }
        let Some(ts) = self.tailscale.clone() else {
            return false;
        };
        let result = tokio::time::timeout(
            TAILSCALE_CLI_TIMEOUT,
            tokio::task::spawn_blocking(move || ts.expose(port)),
        )
        .await;
        match result {
            Ok(Ok(Ok(()))) => true,
            Ok(Ok(Err(e))) => {
                tracing::warn!("[vst-browser] tailscale expose port {port} failed: {e}");
                false
            }
            Ok(Err(e)) => {
                tracing::warn!("[vst-browser] tailscale expose port {port} task failed: {e}");
                false
            }
            Err(_) => {
                tracing::warn!("[vst-browser] tailscale expose port {port} timed out");
                false
            }
        }
    }

    async fn unexpose_tailscale(&self, port: u16) {
        let Some(ts) = self.tailscale.clone() else {
            return;
        };
        let result = tokio::time::timeout(
            TAILSCALE_CLI_TIMEOUT,
            tokio::task::spawn_blocking(move || ts.unexpose(port)),
        )
        .await;
        match result {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(e))) => {
                tracing::warn!("[vst-browser] tailscale unexpose port {port} failed: {e}");
            }
            Ok(Err(e)) => {
                tracing::warn!("[vst-browser] tailscale unexpose port {port} task failed: {e}");
            }
            Err(_) => {
                tracing::warn!("[vst-browser] tailscale unexpose port {port} timed out");
            }
        }
    }

    /// Create (or recreate) the listener for an HTML report target.
    pub async fn create_report_target(
        &self,
        scope: ScopeKey,
        grant: PageGrant,
        client_host: Option<&str>,
    ) -> Result<BrowserTargetInfo, CreateTargetError> {
        if !is_safe_rel_path(&grant.document_rel_path) {
            return Err(CreateTargetError::InvalidTarget(
                "document path must be a safe relative path".into(),
            ));
        }
        let host = sanitize_client_host(client_host)?;
        let hint_key = hint_key(&scope, &grant);
        let token = Uuid::new_v4().simple().to_string();
        let target_id = Uuid::new_v4().to_string();
        let path_prefix = format!("/{token}");

        let mut inner = self.inner.lock().await;
        let preferred = inner.port_hints.get(&hint_key).copied();
        let ctx = Arc::new(ReportContext {
            parent_origins: ParentOrigins::new(self.daemon_port, &host),
            activity: self.track(&target_id),
            target_id: target_id.clone(),
            token,
            scope,
            grant,
            client_host: host.clone(),
            path_prefix,
            allow_project: AtomicBool::new(false),
            blocked: PathSet::default(),
            outside: PathSet::default(),
            used: UsedFiles::default(),
            blocked_paths: std::sync::Mutex::new(Vec::new()),
            tailscale_exposed: AtomicBool::new(false),
            page_files: self.page_files.clone(),
        });
        let listener = spawn_report_listener(
            ctx.clone(),
            self.network.clone(),
            preferred,
            self.port_range,
        )
        .await
        .map_err(|e| {
            self.untrack(&target_id);
            CreateTargetError::PortConflict(e.to_string())
        })?;
        let port = listener.port();
        let target = Arc::new(Target {
            kind: TargetKind::Report(ctx),
            listener,
        });
        inner.port_hints.insert(hint_key, port);
        inner.targets.insert(target_id.clone(), target.clone());
        drop(inner);
        self.broker.register_target(&target_id);
        if self.expose_tailscale(&host, port).await {
            target.mark_tailscale_exposed();
        }
        Ok(target.info())
    }

    /// The loopback reverse-proxy listener for a dev URL: one per scope and dev
    /// origin, so the app keeps its browser origin and cookie jar.
    pub async fn create_dev_target(
        &self,
        scope: ScopeKey,
        url: &str,
        client_host: Option<&str>,
    ) -> Result<BrowserTargetInfo, CreateTargetError> {
        let parsed = parse_dev_url(url)?;
        if self.daemon_port == Some(parsed.port) {
            return Err(CreateTargetError::InvalidTarget(
                "dev URL targets the daemon's own port".into(),
            ));
        }
        let host = sanitize_client_host(client_host)?;
        let hint_key = format!(
            "{}:{}:{}",
            scope.scope_kind.as_str(),
            scope.scope_id,
            parsed.hint_key
        );

        // Held from the lookup to the insert: parallel creates get one target.
        let mut inner = self.inner.lock().await;
        if inner.targets.values().any(|t| t.port() == parsed.port) {
            return Err(CreateTargetError::InvalidTarget(
                "dev URL targets another browser listener port".into(),
            ));
        }
        let existing = inner
            .targets
            .values()
            .find(|t| {
                matches!(&t.kind, TargetKind::Dev(ctx)
                    if ctx.scope == scope && ctx.upstream_origin == parsed.origin)
            })
            .cloned();
        let target = if let Some(target) = existing {
            target.activity().touch();
            target
                .parent_origins()
                .add_daemon_origins(self.daemon_port, &host);
            drop(inner);
            target
        } else {
            let token = Uuid::new_v4().simple().to_string();
            let target_id = Uuid::new_v4().to_string();
            let ctx = Arc::new(DevContext::new(
                target_id.clone(),
                token,
                scope,
                host.clone(),
                &parsed,
                ParentOrigins::new(self.daemon_port, &host),
                self.track(&target_id),
            ));
            let preferred = inner.port_hints.get(&hint_key).copied();
            let listener = spawn_dev_listener(
                ctx.clone(),
                self.network.clone(),
                preferred,
                self.port_range,
            )
            .await
            .map_err(|e| {
                self.untrack(&target_id);
                CreateTargetError::PortConflict(e.to_string())
            })?;
            inner.port_hints.insert(hint_key, listener.port());
            let target = Arc::new(Target {
                kind: TargetKind::Dev(ctx),
                listener,
            });
            inner.targets.insert(target_id.clone(), target.clone());
            drop(inner);
            self.broker.register_target(&target_id);
            target
        };
        if !target.tailscale_exposed() && self.expose_tailscale(&host, target.port()).await {
            target.mark_tailscale_exposed();
        }
        Ok(target.info_for(&host, &parsed.initial_path))
    }

    pub async fn list_targets(&self) -> Vec<BrowserTargetInfo> {
        let inner = self.inner.lock().await;
        let mut targets: Vec<_> = inner.targets.values().map(|t| t.info()).collect();
        targets.sort_by(|a, b| a.target_id.cmp(&b.target_id));
        targets
    }

    /// One target, with its report's `content_stamp`.
    pub async fn get_target(&self, id: &str) -> Option<BrowserTargetInfo> {
        let target = self.inner.lock().await.targets.get(id).cloned()?;
        let mut info = target.info();
        if let TargetKind::Report(ctx) = &target.kind {
            let used = ctx.used.snapshot();
            info.content_stamp = tokio::task::spawn_blocking(move || content_stamp(used))
                .await
                .ok();
        }
        Some(info)
    }

    pub async fn remove_target(&self, id: &str) -> bool {
        self.remove_if(id, |_| true).await
    }

    async fn remove_if(&self, id: &str, wanted: impl Fn(&Target) -> bool) -> bool {
        let target = {
            let mut inner = self.inner.lock().await;
            match inner.targets.get(id) {
                Some(t) if wanted(t) => inner.targets.remove(id),
                _ => None,
            }
        };
        match target {
            Some(t) => {
                let port = t.port();
                let exposed = t.tailscale_exposed();
                t.listener.stop().await;
                self.broker.unregister_target(id);
                self.untrack(id);
                if exposed {
                    self.unexpose_tailscale(port).await;
                }
                true
            }
            None => false,
        }
    }

    pub async fn allow_project(&self, id: &str) -> Option<BrowserTargetInfo> {
        let target = {
            let inner = self.inner.lock().await;
            inner.targets.get(id).cloned()
        }?;
        target.allow_project();
        Some(target.info())
    }

    pub async fn add_target_assets(
        &self,
        id: &str,
        paths: Vec<String>,
    ) -> Option<Result<AddTargetAssetsResponse, PageReadError>> {
        let target = {
            let inner = self.inner.lock().await;
            inner.targets.get(id).cloned()
        }?;
        match &target.kind {
            TargetKind::Report(ctx) => {
                let result = ctx
                    .page_files
                    .add_page_assets(ctx.scope.clone(), ctx.grant.clone(), paths)
                    .await;
                if result.is_ok() {
                    ctx.clear_blocked();
                }
                Some(result)
            }
            TargetKind::Dev(_) => None,
        }
    }

    pub async fn blocked_assets(&self, id: &str) -> Option<u64> {
        let inner = self.inner.lock().await;
        inner.targets.get(id).map(|t| t.blocked_assets())
    }
}

/// Apply one pane focus message: it keeps the target alive, and unless it is a
/// keepalive it also updates which pane is focused.
fn apply_focus(
    broker: &Broker,
    activity: &ActivityMap,
    conn: Option<String>,
    update: vst_types::ws::BrowserFocusUpdate,
) {
    let target = activity
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&update.target_id)
        .cloned();
    if let Some(target) = target {
        target.touch();
    }
    broker.update_focus(conn, update);
}

/// Tailscale-exposed listeners are HTTPS under `https://*.ts.net`.
pub(crate) fn target_scheme(tailscale_exposed: bool, client_host: &str) -> &'static str {
    if tailscale_exposed && client_host.ends_with(".ts.net") {
        "https"
    } else {
        "http"
    }
}

fn hint_key(scope: &ScopeKey, grant: &PageGrant) -> String {
    format!(
        "{}:{}:{}:{}",
        scope.scope_kind.as_str(),
        scope.scope_id,
        grant.artifact_id.as_deref().unwrap_or(""),
        grant.document_rel_path
    )
}

fn sanitize_client_host(client_host: Option<&str>) -> Result<String, CreateTargetError> {
    let host = client_host.unwrap_or("127.0.0.1").trim();
    if host.is_empty() {
        return Ok("127.0.0.1".to_string());
    }
    let ok = host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'));
    if !ok {
        return Err(CreateTargetError::InvalidTarget(
            "clientHost contains invalid characters".into(),
        ));
    }
    Ok(host.to_ascii_lowercase())
}

pub(crate) fn encode_url_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for &b in path.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b'/');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
