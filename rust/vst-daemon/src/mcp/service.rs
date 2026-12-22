//! Config, address and the server's lifecycle.
//!
//! [`McpService`] validates and persists; while the server is on, one [`Runner`]
//! task (`runner.rs`) owns the children and writes the live state ([`Live`]).

use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use vst_store::mcp::McpConfigRow;
use vst_store::StoreHandle;
use vst_types::mcp_internal::MetaResponse;
use vst_types::rest::doctor_hints::hint_dto;
use vst_types::rest::mcp::{
    McpAddressKind, McpEnableBody, McpProblem, McpProblemCode, McpRetryBody, McpState, McpStatus,
};
use vst_types::rest::mobile_auth::CloudflaredBinary;

use super::address::probe::{HttpProbe, Probe};
use super::address::{cf_named, custom, local, tailscale, Fault};
use super::contracts::{McpError, Service};
use super::runner::Runner;
use super::supervisor::{kill_orphan, Markers, Timings};
use super::{McpDeps, Notifier};

/// Ports daemons search for a free one (`port.rs`).
const DAEMON_PORTS: std::ops::RangeInclusive<u16> = 7421..=7520;
/// How often `last_reached_at` is pushed to the UI.
const REACHED_STEP_SECS: i64 = 5;

/// What tests replace: the child programs, the probe and the delays.
pub struct Hooks {
    /// Instead of the daemon executable.
    pub server_program: Option<PathBuf>,
    /// Instead of the `VST_TSNET_BIN` / beside-the-executable lookup.
    pub tsnet_program: Option<PathBuf>,
    /// Instead of locating `cloudflared`.
    pub cloudflared: Option<CloudflaredBinary>,
    pub probe: Arc<dyn Probe>,
    pub timings: Timings,
}

impl Default for Hooks {
    fn default() -> Self {
        Self {
            server_program: None,
            tsnet_program: None,
            cloudflared: None,
            probe: Arc::new(HttpProbe),
            timings: Timings::default(),
        }
    }
}

/// The live half of the status.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Live {
    pub(super) state: McpState,
    pub(super) problem: Option<McpProblem>,
    pub(super) origin: Option<String>,
    pub(super) next_free_port: Option<u16>,
    pub(super) cloudflared: Option<CloudflaredBinary>,
}

pub(super) struct Shared {
    store: StoreHandle,
    pub(super) markers: Markers,
    pub(super) daemon_port: u16,
    pub(super) boot_exe: PathBuf,
    no_auth: bool,
    pub(super) origin_tx: watch::Sender<Option<String>>,
    notify: Notifier,
    pub(super) hooks: Hooks,
    /// Serialises read-modify-write of the config row.
    config_lock: tokio::sync::Mutex<()>,
    /// `None` until a runner (or a refusal to start one) has something to say.
    live: Mutex<Option<Live>>,
    pub(super) last_reached: Mutex<Option<i64>>,
    pub(super) secret: Mutex<Option<String>>,
    device_name: tokio::sync::OnceCell<String>,
}

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(super) fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

fn internal(e: impl std::fmt::Display) -> McpError {
    McpError::Internal(e.to_string())
}

impl Shared {
    async fn config(&self) -> Result<McpConfigRow, McpError> {
        self.store.mcp_config().await.map_err(internal)
    }

    async fn update_config(
        &self,
        change: impl FnOnce(&mut McpConfigRow),
    ) -> Result<McpConfigRow, McpError> {
        let _guard = self.config_lock.lock().await;
        let mut row = self.config().await?;
        let before = row.clone();
        change(&mut row);
        if row != before {
            self.store
                .set_mcp_config(row.clone())
                .await
                .map_err(internal)?;
        }
        Ok(row)
    }

    /// Config writes the runner can't report to anyone.
    pub(super) async fn record(&self, change: impl FnOnce(&mut McpConfigRow)) {
        if let Err(e) = self.update_config(change).await {
            tracing::warn!("[mcp] could not save the MCP settings: {e}");
        }
    }

    /// The saved name, else the one the OS host name gives today.
    async fn device_name(&self, saved: Option<String>) -> String {
        if let Some(name) = saved {
            return name;
        }
        self.device_name
            .get_or_init(|| async {
                let host = tokio::task::spawn_blocking(crate::doctor::resolve_hostname)
                    .await
                    .unwrap_or_default();
                tailscale::device_name(&host)
            })
            .await
            .clone()
    }

    /// Fix the name at first use: the host name may change, the address mustn't.
    pub(super) async fn keep_device_name(&self) -> Result<String, McpError> {
        let name = self.device_name(self.config().await?.device_name).await;
        let row = self
            .update_config(|c| {
                c.device_name.get_or_insert(name);
            })
            .await?;
        row.device_name
            .ok_or_else(|| McpError::Internal("no device name".to_string()))
    }

    pub(super) fn set_live(&self, next: Option<Live>) {
        let mut live = lock(&self.live);
        if *live != next {
            *live = next;
            drop(live);
            self.notify.changed();
        }
    }

    pub(super) fn set_origin(&self, origin: Option<String>) {
        self.origin_tx.send_if_modified(|current| {
            let changed = *current != origin;
            if changed {
                *current = origin;
            }
            changed
        });
    }

    /// Stop children left by an earlier run and forget their PIDs.
    async fn kill_orphans(&self) -> Result<(), McpError> {
        let row = self.config().await?;
        let grace = self.hooks.timings.stop_grace;
        let kill = |pid: Option<i64>, marker: String| async move {
            if let Some(pid) = pid {
                kill_orphan(pid, &marker, grace).await;
            }
        };
        tokio::join!(
            kill(row.server_pid, self.markers.server()),
            kill(row.helper_pid, self.markers.helper()),
            kill(row.tunnel_pid, self.markers.tunnel()),
        );
        self.update_config(|c| {
            c.server_pid = None;
            c.helper_pid = None;
            c.tunnel_pid = None;
        })
        .await?;
        Ok(())
    }

    fn check_port(&self, port: u16) -> Result<(), McpError> {
        let phone = std::env::var("VST_TUNNEL_PORT")
            .ok()
            .and_then(|p| p.trim().parse::<u16>().ok());
        let why = if port < 1024 {
            "Ports below 1024 aren't allowed."
        } else if DAEMON_PORTS.contains(&port) || port == self.daemon_port {
            "That port is reserved for vibe-station itself."
        } else if phone == Some(port) {
            "That port is used by phone access."
        } else {
            return Ok(());
        };
        Err(McpError::Invalid(why.to_string()))
    }

    pub(super) fn next_free_port(&self, taken: u16) -> Option<u16> {
        (taken.saturating_add(1)..=u16::MAX)
            .take(200)
            .filter(|p| self.check_port(*p).is_ok())
            .find(|p| TcpListener::bind(("127.0.0.1", *p)).is_ok())
    }

    fn check_no_auth(&self, kind: McpAddressKind) -> Result<(), McpError> {
        if self.no_auth && kind != McpAddressKind::Local {
            return Err(McpError::Invalid(
                "Only \"This computer only\" is available while sign-in is off.".to_string(),
            ));
        }
        Ok(())
    }

    fn save_token(&self, token: &str) -> Result<(), McpError> {
        cf_named::write_token(&self.markers.dir, token)
            .map_err(|e| internal(format!("Couldn't save the tunnel token: {e}")))
    }
}

fn check_token(token: Option<String>) -> Result<Option<String>, McpError> {
    let token = token
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    if token
        .as_ref()
        .is_some_and(|t| t.chars().any(char::is_whitespace))
    {
        return Err(McpError::Invalid(
            "Paste only the tunnel token, not the whole command.".to_string(),
        ));
    }
    Ok(token)
}

pub(super) enum Command {
    SignIn(oneshot::Sender<Result<String, McpError>>),
    Stop,
}

struct Run {
    commands: mpsc::UnboundedSender<Command>,
    task: JoinHandle<()>,
}

pub struct McpService {
    shared: Arc<Shared>,
    /// The running server; also serialises enable, disable, retry and shutdown.
    run: tokio::sync::Mutex<Option<Run>>,
    shutting_down: AtomicBool,
}

impl McpService {
    pub fn new(deps: &McpDeps, origin_tx: watch::Sender<Option<String>>, notify: Notifier) -> Self {
        Self::with_hooks(deps, origin_tx, notify, Hooks::default())
    }

    pub fn with_hooks(
        deps: &McpDeps,
        origin_tx: watch::Sender<Option<String>>,
        notify: Notifier,
        hooks: Hooks,
    ) -> Self {
        Self {
            shared: Arc::new(Shared {
                store: deps.store.clone(),
                markers: Markers::new(&deps.vst_home),
                daemon_port: deps.daemon_port,
                boot_exe: deps.boot_exe.clone(),
                no_auth: deps.no_auth,
                origin_tx,
                notify,
                hooks,
                config_lock: tokio::sync::Mutex::new(()),
                live: Mutex::new(None),
                last_reached: Mutex::new(None),
                secret: Mutex::new(None),
                device_name: tokio::sync::OnceCell::new(),
            }),
            run: tokio::sync::Mutex::new(None),
            shutting_down: AtomicBool::new(false),
        }
    }

    fn check_running(&self) -> Result<(), McpError> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(McpError::Conflict("vibe-station is shutting down.".into()));
        }
        Ok(())
    }

    /// Start a runner for the saved config.
    fn start(&self, config: McpConfigRow) -> Run {
        self.shared.set_live(Some(Live {
            state: McpState::Starting,
            ..Live::default()
        }));
        let (commands, inbox) = mpsc::unbounded_channel();
        let runner = Runner::new(self.shared.clone(), config);
        Run {
            commands,
            task: tokio::spawn(runner.run(inbox)),
        }
    }

    /// Stop the runner and its children.
    async fn stop(&self, run: &mut Option<Run>) {
        if let Some(run) = run.take() {
            let _ = run.commands.send(Command::Stop);
            if let Err(e) = run.task.await {
                tracing::warn!("[mcp] the supervisor task failed: {e}");
            }
        }
        *lock(&self.shared.secret) = None;
    }
}

#[async_trait]
impl Service for McpService {
    async fn address(&self) -> McpStatus {
        let shared = &self.shared;
        let config = match shared.config().await {
            Ok(config) => config,
            Err(e) => {
                tracing::warn!("[mcp] could not read the MCP settings: {e}");
                return McpStatus::default();
            }
        };
        let mut status = McpStatus {
            kind: config.kind,
            port: config.port,
            local_url: local::origin(config.port),
            hostname: config.hostname,
            custom_url: config.custom_url,
            token_saved: cf_named::read_token(&shared.markers.dir).is_some(),
            device_name: shared.device_name(config.device_name).await,
            last_reached_at: *lock(&shared.last_reached),
            ..McpStatus::default()
        };
        if !config.enabled {
            return status;
        }
        let live = lock(&shared.live).clone().unwrap_or_else(|| Live {
            state: McpState::Starting,
            ..Live::default()
        });
        status.state = live.state;
        status.problem = live.problem;
        status.public_url = live.origin.map(|o| format!("{o}/mcp"));
        status.next_free_port = live.next_free_port;
        if let Some(binary) = live.cloudflared {
            if !matches!(binary, CloudflaredBinary::Installed { .. })
                || status
                    .problem
                    .as_ref()
                    .is_some_and(|p| p.code == McpProblemCode::CloudflaredOutdated)
            {
                status.install_hint = hint_dto("cloudflared").map(|mut hint| {
                    // The shared text is about phone access.
                    hint.why = "This address option needs cloudflared.".to_string();
                    hint
                });
                status.host_os = Some(std::env::consts::OS.to_string());
            }
            status.cloudflared = Some(binary);
        }
        status
    }

    async fn enable(&self, body: McpEnableBody) -> Result<(), McpError> {
        let shared = &self.shared;
        let mut run = self.run.lock().await;
        self.check_running()?;
        let config = shared.config().await?;
        if config.enabled {
            return Err(McpError::Conflict("MCP server is already on.".to_string()));
        }
        let kind = body.kind;
        shared.check_no_auth(kind)?;
        let port = body.port.unwrap_or(config.port);
        shared.check_port(port)?;
        let mut hostname = config.hostname;
        let mut custom_url = config.custom_url;
        let mut token = None;
        match kind {
            McpAddressKind::CloudflareNamed => {
                if let Some(name) = body.hostname {
                    hostname = Some(cf_named::clean_hostname(&name));
                }
                if !hostname.as_deref().is_some_and(cf_named::valid_hostname) {
                    return Err(McpError::Invalid(
                        "Enter a host name such as mcp.example.com.".to_string(),
                    ));
                }
                token = check_token(body.tunnel_token)?;
                if token.is_none() && cf_named::read_token(&shared.markers.dir).is_none() {
                    return Err(McpError::Invalid("Enter the tunnel token.".to_string()));
                }
            }
            McpAddressKind::Custom => {
                if let Some(url) = body.custom_url {
                    custom_url = Some(url);
                }
                custom_url = custom_url.as_deref().and_then(custom::origin);
                if custom_url.is_none() {
                    return Err(McpError::Invalid(
                        "Enter an address such as https://mcp.example.com.".to_string(),
                    ));
                }
            }
            McpAddressKind::Tailscale | McpAddressKind::CloudflareQuick | McpAddressKind::Local => {
            }
        }
        if let Some(token) = token {
            shared.save_token(&token)?;
        }
        shared.kill_orphans().await?;
        let config = shared
            .update_config(|c| {
                c.enabled = true;
                c.kind = kind;
                c.port = port;
                c.hostname = hostname;
                c.custom_url = custom_url;
                c.public_url = None;
            })
            .await?;
        *run = Some(self.start(config));
        Ok(())
    }

    async fn disable(&self) -> Result<(), McpError> {
        let shared = &self.shared;
        let mut run = self.run.lock().await;
        self.stop(&mut run).await;
        shared.kill_orphans().await?;
        shared
            .update_config(|c| {
                c.enabled = false;
                c.public_url = None;
            })
            .await?;
        shared.set_origin(None);
        shared.set_live(None);
        *lock(&shared.last_reached) = None;
        shared.notify.changed();
        Ok(())
    }

    async fn retry(&self, body: McpRetryBody) -> Result<(), McpError> {
        let shared = &self.shared;
        let mut run = self.run.lock().await;
        self.check_running()?;
        let config = shared.config().await?;
        if !config.enabled {
            return Err(McpError::Conflict("MCP server is off.".to_string()));
        }
        shared.check_no_auth(config.kind)?;
        let port = body.port.unwrap_or(config.port);
        shared.check_port(port)?;
        if let Some(token) = check_token(body.tunnel_token)? {
            shared.save_token(&token)?;
        }
        self.stop(&mut run).await;
        shared.kill_orphans().await?;
        let config = shared.update_config(|c| c.port = port).await?;
        *run = Some(self.start(config));
        Ok(())
    }

    async fn sign_in(&self) -> Result<String, McpError> {
        let none = || McpError::Conflict("There is no sign-in page right now.".to_string());
        let (reply, answer) = oneshot::channel();
        {
            let run = self.run.lock().await;
            let run = run.as_ref().ok_or_else(none)?;
            run.commands
                .send(Command::SignIn(reply))
                .map_err(|_| none())?;
        }
        // The runner drops the reply if it stops while waiting for a URL.
        answer.await.unwrap_or_else(|_| Err(none()))
    }

    async fn start_on_boot(&self) {
        let shared = &self.shared;
        let mut run = self.run.lock().await;
        if self.check_running().is_err() || run.is_some() {
            return;
        }
        let started = async {
            shared.kill_orphans().await?;
            shared.config().await
        }
        .await;
        let config = match started {
            Ok(config) => config,
            Err(e) => {
                tracing::warn!("[mcp] could not restore the MCP server: {e}");
                return;
            }
        };
        if !config.enabled {
            return;
        }
        if let Err(e) = shared.check_no_auth(config.kind) {
            let fault = Fault::new(McpProblemCode::Internal, e.to_string());
            shared.set_live(Some(Live {
                state: McpState::Error,
                problem: Some(problem(fault, now_secs())),
                ..Live::default()
            }));
            return;
        }
        *run = Some(self.start(config));
    }

    async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let mut run = self.run.lock().await;
        self.stop(&mut run).await;
    }

    fn secret_matches(&self, candidate: &str) -> bool {
        lock(&self.shared.secret)
            .as_ref()
            .is_some_and(|secret| secret.as_bytes().ct_eq(candidate.as_bytes()).into())
    }

    async fn meta(&self) -> MetaResponse {
        let public_origin = self.shared.origin_tx.borrow().clone();
        match self.shared.config().await {
            Ok(config) => MetaResponse {
                public_origin,
                instance_id: config.instance_id,
            },
            Err(e) => {
                tracing::warn!("[mcp] could not read the MCP settings: {e}");
                MetaResponse::default()
            }
        }
    }

    async fn note_authenticated(&self) {
        let now = now_secs();
        let moved = {
            let mut last = lock(&self.shared.last_reached);
            let moved = last.map_or(true, |at| now - at >= REACHED_STEP_SECS);
            if moved {
                *last = Some(now);
            }
            moved
        };
        if moved {
            self.shared.notify.changed();
        }
    }
}

pub(super) fn problem(fault: Fault, since: i64) -> McpProblem {
    McpProblem {
        code: fault.code,
        message: fault.message,
        since,
        admin_url: fault.admin_url,
    }
}
