//! The daemon side of the MCP server: composition of the four services, the
//! combined status, and the `mcp:changed` broadcast.
//!
//! | Trait | Implementation |
//! |---|---|
//! | [`contracts::Auth`] | [`oauth::OAuthService`] |
//! | [`contracts::Apps`] | [`apps::AppsService`] |
//! | [`contracts::Service`] | [`service::McpService`] |
//! | [`contracts::Tools`] | [`tools::ToolHost`] |

pub mod address;
pub mod apps;
pub mod contracts;
#[doc(hidden)]
pub mod fakes;
pub mod internal_routes;
pub mod oauth;
mod runner;
pub mod service;
pub mod supervisor;
pub mod tools;
pub mod ui_routes;

use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;

use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::Instant;
use vst_routes::modes::ModeRoutes;
use vst_routes::projects::ProjectRoutes;
use vst_routes::sessions::SessionRoutes;
use vst_routes::worktrees::WorktreeRoutes;
use vst_store::StoreHandle;
use vst_types::rest::mcp::McpStatus;
use vst_types::{Broadcaster, ServerEvent};

use crate::server::AppState;
use contracts::{Apps, Auth, McpError, Service, Tools};

/// Minimum gap between two broadcasts that differ only in activity times.
const ACTIVITY_THROTTLE: Duration = Duration::from_secs(5);

/// Tells the status task that something in [`McpHandle::status`] changed.
#[derive(Clone, Debug)]
pub struct Notifier(Option<mpsc::UnboundedSender<()>>);

impl Notifier {
    pub fn channel() -> (Notifier, mpsc::UnboundedReceiver<()>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Notifier(Some(tx)), rx)
    }

    /// For tests that don't watch changes.
    pub fn noop() -> Notifier {
        Notifier(None)
    }

    pub fn changed(&self) {
        if let Some(tx) = &self.0 {
            // A closed receiver means nobody is left to tell.
            let _ = tx.send(());
        }
    }
}

/// `https://host[:port]` of the public address. The address service sends,
/// the OAuth service reads.
pub type Origin = watch::Receiver<Option<String>>;

/// Everything the MCP services take from the daemon.
#[derive(Clone)]
pub struct McpDeps {
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub vst_home: PathBuf,
    pub daemon_port: u16,
    pub boot_exe: PathBuf,
    /// `<vst_home>/config.json` (holds the daemon's own tokens).
    pub config_path: PathBuf,
    pub sessions: SessionRoutes,
    pub worktrees: WorktreeRoutes,
    pub projects: ProjectRoutes,
    pub modes: ModeRoutes,
    /// Only `local` addresses are allowed when authentication is off.
    pub no_auth: bool,
}

impl std::fmt::Debug for McpDeps {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpDeps").finish_non_exhaustive()
    }
}

impl McpDeps {
    /// Call after [`AppState::install_accounts`]: the route copies keep
    /// whatever accounts registry they have now.
    pub fn from_state(state: &AppState, boot_exe: PathBuf) -> Self {
        let vst_home = state.paths.vst_home().clone();
        Self {
            store: state.store.clone(),
            broadcaster: state.broadcaster.clone(),
            config_path: vst_home.join("config.json"),
            vst_home,
            daemon_port: state.port,
            boot_exe,
            sessions: state.session_routes.clone(),
            worktrees: state.worktree_routes.clone(),
            projects: state.project_routes.clone(),
            modes: state.mode_routes.clone(),
            no_auth: state.no_auth,
        }
    }
}

/// The MCP services plus the status built from them.
pub struct McpHandle {
    pub auth: Arc<dyn Auth>,
    pub apps: Arc<dyn Apps>,
    pub service: Arc<dyn Service>,
    pub tools: Arc<dyn Tools>,
    broadcaster: Broadcaster,
}

impl std::fmt::Debug for McpHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpHandle").finish_non_exhaustive()
    }
}

impl McpHandle {
    /// Build the real services. Needs a tokio runtime (spawns the status task);
    /// starts no child process until `service.start_on_boot` or `enable`.
    pub fn new(deps: McpDeps) -> Arc<Self> {
        let (notify, changes) = Notifier::channel();
        let (origin_tx, origin_rx) = watch::channel(None);
        let oauth = Arc::new(oauth::OAuthService::new(
            deps.store.clone(),
            origin_rx,
            notify.clone(),
        ));
        let apps = Arc::new(apps::AppsService::new(
            oauth.clone(),
            deps.store.clone(),
            notify.clone(),
        ));
        let service = Arc::new(service::McpService::new(&deps, origin_tx, notify));
        let tools = Arc::new(tools::ToolHost::new(&deps));
        Self::from_parts(oauth, apps, service, tools, deps.broadcaster, changes)
    }

    /// Compose given services (tests pass fakes).
    pub fn from_parts(
        auth: Arc<dyn Auth>,
        apps: Arc<dyn Apps>,
        service: Arc<dyn Service>,
        tools: Arc<dyn Tools>,
        broadcaster: Broadcaster,
        changes: mpsc::UnboundedReceiver<()>,
    ) -> Arc<Self> {
        // Subscribe before returning so no event is missed.
        let events = broadcaster.subscribe();
        let handle = Arc::new(Self {
            auth,
            apps,
            service,
            tools,
            broadcaster,
        });
        tokio::spawn(status_task(Arc::downgrade(&handle), changes, events));
        handle
    }

    /// The full snapshot: address and apps (with their waiting agents).
    pub async fn status(&self) -> McpStatus {
        let mut status = self.service.address().await;
        let mut apps = self.apps.list().await;
        for app in &mut apps {
            app.waiting_agents = self.tools.waiting_agents(&app.client_id).await;
        }
        status.address_changed = apps.iter().any(|a| a.has_old_address);
        status.apps = apps;
        status
    }

    /// Turn MCP off and drop the connect code and waiting sign-ins.
    pub async fn disable(&self) -> Result<(), McpError> {
        let result = self.service.disable().await;
        // Even when turning off failed part way, nothing may stay open.
        self.apps.cancel_sign_ins().await;
        result
    }
}

/// Equal apart from the fields that move every time an app is used.
fn same_except_activity(a: &McpStatus, b: &McpStatus) -> bool {
    let strip = |s: &McpStatus| {
        let mut s = s.clone();
        s.last_reached_at = None;
        for app in &mut s.apps {
            app.last_used_at = 0;
            app.expires_at = 0;
        }
        s
    };
    strip(a) == strip(b)
}

/// Rebuild the status when something may have changed it, and broadcast it when
/// it differs from the last broadcast.
async fn status_task(
    handle: Weak<McpHandle>,
    mut changes: mpsc::UnboundedReceiver<()>,
    mut events: broadcast::Receiver<ServerEvent>,
) {
    let mut last: Option<McpStatus> = None;
    let mut last_sent = Instant::now();
    let mut flush_at: Option<Instant> = None;
    let mut changes_open = true;
    // Found no connected app and nothing has changed since: agent events can't
    // matter, so don't ask again for each one.
    let mut no_apps = false;
    loop {
        // True when only an agent's state may have changed.
        let agents_only = tokio::select! {
            msg = changes.recv(), if changes_open => {
                if msg.is_none() {
                    changes_open = false;
                    continue;
                }
                false
            }
            event = events.recv() => match event {
                Ok(ServerEvent::SessionPermissions(_) | ServerEvent::SessionState { .. })
                | Err(RecvError::Lagged(_)) => true,
                Ok(_) => continue,
                Err(RecvError::Closed) => return,
            },
            () = tokio::time::sleep_until(flush_at.unwrap_or(last_sent)), if flush_at.is_some() => false,
        };
        let Some(handle) = handle.upgrade() else {
            return;
        };
        // Agent states only matter through the connected apps.
        if agents_only {
            if no_apps {
                continue;
            }
            let has_apps = match &last {
                Some(status) => !status.apps.is_empty(),
                None => !handle.apps.list().await.is_empty(),
            };
            if !has_apps {
                no_apps = true;
                continue;
            }
        } else {
            no_apps = false;
        }
        // One rebuild covers everything queued so far.
        while changes.try_recv().is_ok() {}
        while matches!(events.try_recv(), Ok(_) | Err(TryRecvError::Lagged(_))) {}

        let status = handle.status().await;
        if let Some(previous) = &last {
            if previous == &status {
                flush_at = None;
                continue;
            }
            if same_except_activity(previous, &status) && last_sent.elapsed() < ACTIVITY_THROTTLE {
                flush_at = Some(last_sent + ACTIVITY_THROTTLE);
                continue;
            }
        }
        handle.broadcaster.send(ServerEvent::McpChanged {
            status: Box::new(status.clone()),
        });
        last = Some(status);
        last_sent = Instant::now();
        flush_at = None;
    }
}
