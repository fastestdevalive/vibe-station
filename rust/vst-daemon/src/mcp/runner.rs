//! The task that owns the MCP child processes while the server is on, and the
//! only writer of the live state.
//!
//! What restarts, and what clears each problem. "Retry" stops the children and
//! starts a new [`Runner`], so it clears everything.
//!
//! | Problem | Restarts by itself? | Cleared by |
//! |---|---|---|
//! | Port in use | No, nothing does | Retry, or another port |
//! | MCP server stops or won't start | Yes, with growing waits | The server listening again |
//! | Tailscale helper stops | Yes, with growing waits | The helper reporting its state |
//! | Helper reports an error | No, it keeps running | The helper reporting it works, or Retry |
//! | Needs sign-in, signed out | No, it keeps running | Signing in |
//! | Helper missing | No | Retry, after reinstalling |
//! | `cloudflared` missing or outdated | No | Retry, after installing it |
//! | Tunnel token rejected | No | Retry with a new token |
//! | Quick tunnel stops | Yes, with growing waits | A new address |
//! | Own-domain tunnel stops | Yes, with growing waits | Nothing to clear; the probe reports an outage |
//! | Address not answering | Nothing to restart | The next probe that succeeds |

use std::path::PathBuf;
use std::sync::Arc;
use std::time::SystemTime;

use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use vst_lifecycle::cloudflared::locate;
use vst_store::mcp::McpConfigRow;
use vst_types::mcp_internal::{
    ChildEvent, Secret, ServeStdinConfig, CHILD_ERROR_PORT_IN_USE, SERVE_MARKER_ARG,
    SERVE_SUBCOMMAND, TSNET_CLIENT_IP_HEADER,
};
use vst_types::rest::mcp::{McpAddressKind, McpProblemCode};
use vst_types::rest::mobile_auth::CloudflaredBinary;

use super::address::probe::Tracker;
use super::address::{cf_named, cf_quick, derive, local, tailscale, Facts, Fault};
use super::contracts::McpError;
use super::service::{lock, now_secs, problem, Command, Live, Shared};
use super::supervisor::{mint_secret, redact, Event, Output, Proc, Role, Spec, Timings};

/// Restarts in a row before the card says a child keeps stopping.
const CRASH_LIMIT: u32 = 3;

/// One supervised child.
#[derive(Default)]
struct Slot {
    proc: Option<Proc>,
    failures: u32,
    restart_at: Option<Instant>,
    /// Kill the child if it hasn't reported in by then.
    ready_by: Option<Instant>,
    fault: Option<Fault>,
    last_stderr: Option<String>,
}

impl Slot {
    fn serial(&self) -> Option<u64> {
        self.proc.as_ref().map(|p| p.serial)
    }

    /// Count an exit (or a failed start) and schedule the restart.
    fn failed(&mut self, ran_long: bool, timings: &Timings) {
        if ran_long {
            self.failures = 0;
        }
        self.failures += 1;
        self.restart_at = Some(Instant::now() + timings.backoff_for(self.failures));
    }
}

/// The task that owns the children while the server is on.
pub(super) struct Runner {
    shared: Arc<Shared>,
    config: McpConfigRow,
    events_tx: mpsc::UnboundedSender<Event>,
    events_rx: mpsc::UnboundedReceiver<Event>,
    probes_tx: mpsc::UnboundedSender<(u64, bool)>,
    probes_rx: mpsc::UnboundedReceiver<(u64, bool)>,
    serial: u64,
    server: Slot,
    tunnel: Slot,
    /// The port is taken: nothing restarts until Retry.
    halted: bool,
    listening: bool,
    origin: Option<String>,
    tracker: Tracker,
    next_free_port: Option<u16>,
    cloudflared: Option<CloudflaredBinary>,
    token: String,
    login_url: Option<String>,
    signing_in: bool,
    sign_in_waiters: Vec<oneshot::Sender<Result<String, McpError>>>,
    sign_in_by: Option<Instant>,
    since: Option<(McpProblemCode, i64)>,
}

impl Runner {
    pub(super) fn new(shared: Arc<Shared>, config: McpConfigRow) -> Self {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let (probes_tx, probes_rx) = mpsc::unbounded_channel();
        Self {
            shared,
            config,
            events_tx,
            events_rx,
            probes_tx,
            probes_rx,
            serial: 0,
            server: Slot::default(),
            tunnel: Slot::default(),
            halted: false,
            listening: false,
            origin: None,
            tracker: Tracker::default(),
            next_free_port: None,
            cloudflared: None,
            token: String::new(),
            login_url: None,
            signing_in: false,
            sign_in_waiters: Vec::new(),
            sign_in_by: None,
            since: None,
        }
    }

    fn timings(&self) -> &Timings {
        &self.shared.hooks.timings
    }

    fn kind(&self) -> McpAddressKind {
        self.config.kind
    }

    pub(super) async fn run(mut self, mut commands: mpsc::UnboundedReceiver<Command>) {
        self.shared.set_origin(None);
        self.start_server().await;
        self.publish().await;
        let tick = self.timings().tick;
        let mut last_tick = (Instant::now(), SystemTime::now());
        loop {
            let wake = [
                self.server.restart_at,
                self.server.ready_by,
                self.tunnel.restart_at,
                self.tunnel.ready_by,
                self.sign_in_by,
                self.tracker.next,
            ]
            .into_iter()
            .flatten()
            .chain([last_tick.0 + tick])
            .min()
            .unwrap_or_else(|| Instant::now() + tick);
            tokio::select! {
                command = commands.recv() => match command {
                    Some(Command::SignIn(reply)) => self.sign_in(reply).await,
                    Some(Command::Stop) | None => break,
                },
                Some(event) = self.events_rx.recv() => self.event(event).await,
                Some((epoch, ok)) = self.probes_rx.recv() => {
                    if epoch == self.tracker.epoch {
                        let now = Instant::now();
                        self.tracker.record(ok, now, &self.shared.hooks.timings);
                    }
                }
                () = tokio::time::sleep_until(wake) => {
                    // The wall clock running ahead of ours means we slept.
                    if Instant::now() >= last_tick.0 + tick {
                        let slept = last_tick
                            .1
                            .elapsed()
                            .is_ok_and(|wall| wall > last_tick.0.elapsed() + tick * 6);
                        if slept && self.tracker.next.is_some() {
                            self.tracker.next = Some(Instant::now());
                        }
                        last_tick = (Instant::now(), SystemTime::now());
                    }
                    self.timers().await;
                }
            }
            self.publish().await;
        }
        self.stop().await;
    }

    async fn timers(&mut self) {
        let now = Instant::now();
        let due = |at: Option<Instant>| at.is_some_and(|at| at <= now);
        if due(self.server.restart_at) {
            self.server.restart_at = None;
            self.start_server().await;
        }
        if due(self.tunnel.restart_at) {
            self.tunnel.restart_at = None;
            self.start_tunnel().await;
        }
        for slot in [&mut self.server, &mut self.tunnel] {
            if due(slot.ready_by) {
                slot.ready_by = None;
                if let Some(proc) = slot.proc.as_mut() {
                    proc.kill();
                }
            }
        }
        if due(self.sign_in_by) {
            self.sign_in_by = None;
            self.sign_in_waiters.clear();
        }
        if due(self.tracker.next) {
            self.probe();
        }
    }

    fn probe(&mut self) {
        self.tracker.next = None;
        let Some(origin) = self.origin.clone() else {
            return;
        };
        let probe = self.shared.hooks.probe.clone();
        let instance = self.config.instance_id.clone();
        let results = self.probes_tx.clone();
        let epoch = self.tracker.epoch;
        tokio::spawn(async move {
            let ok = probe.probe(&origin, &instance).await;
            let _ = results.send((epoch, ok));
        });
    }

    /// Spawn into the server or tunnel slot and record the PID.
    async fn spawn(&mut self, role: Role, spec: Spec) -> std::io::Result<()> {
        self.serial += 1;
        let proc = Proc::spawn(spec, role, self.serial, self.events_tx.clone())?;
        let pid = Some(i64::from(proc.pid));
        let kind = self.kind();
        self.shared
            .record(|c| match (role, kind) {
                (Role::Server, _) => c.server_pid = pid,
                (Role::Tunnel, McpAddressKind::Tailscale) => c.helper_pid = pid,
                (Role::Tunnel, _) => c.tunnel_pid = pid,
            })
            .await;
        match role {
            Role::Server => self.server.proc = Some(proc),
            Role::Tunnel => self.tunnel.proc = Some(proc),
        }
        Ok(())
    }

    async fn start_server(&mut self) {
        let secret = match mint_secret() {
            Ok(secret) => secret,
            Err(e) => return self.server_start_failed(&e),
        };
        let client_ip_header = match self.kind() {
            McpAddressKind::CloudflareNamed | McpAddressKind::CloudflareQuick => {
                Some("cf-connecting-ip".to_string())
            }
            McpAddressKind::Tailscale => Some(TSNET_CLIENT_IP_HEADER.to_string()),
            McpAddressKind::Custom | McpAddressKind::Local => None,
        };
        let stdin = serde_json::to_string(&ServeStdinConfig {
            daemon_url: format!("http://127.0.0.1:{}", self.shared.daemon_port),
            secret: Secret::new(secret.clone()),
            port: self.config.port,
            client_ip_header,
        });
        let stdin = match stdin {
            Ok(line) => line,
            Err(e) => return self.server_start_failed(&std::io::Error::other(e)),
        };
        // Accepted from before the child can use it.
        *lock(&self.shared.secret) = Some(secret);
        let program = self
            .shared
            .hooks
            .server_program
            .clone()
            .unwrap_or_else(|| self.shared.boot_exe.clone());
        let spec = Spec {
            program,
            args: vec![
                SERVE_SUBCOMMAND.into(),
                SERVE_MARKER_ARG.into(),
                self.shared.markers.dir.clone().into(),
            ],
            env: Vec::new(),
        };
        self.server.last_stderr = None;
        match self.spawn(Role::Server, spec).await {
            Ok(()) => {
                self.server.ready_by = Some(Instant::now() + self.timings().listen_timeout);
                if let Some(proc) = self.server.proc.as_mut() {
                    proc.send_line(&stdin).await;
                }
            }
            Err(e) => self.server_start_failed(&e),
        }
    }

    fn server_start_failed(&mut self, error: &std::io::Error) {
        tracing::warn!("[mcp] could not start the MCP server: {error}");
        *lock(&self.shared.secret) = None;
        self.server.fault = Some(Fault::new(
            McpProblemCode::Internal,
            format!("The MCP server couldn't start: {error}"),
        ));
        self.server.failed(false, &self.shared.hooks.timings);
    }

    fn uses_tunnel(&self) -> bool {
        matches!(
            self.kind(),
            McpAddressKind::Tailscale
                | McpAddressKind::CloudflareNamed
                | McpAddressKind::CloudflareQuick
        )
    }

    async fn start_tunnel(&mut self) {
        if self.halted {
            return;
        }
        // A failed start is being retried.
        if self
            .tunnel
            .fault
            .as_ref()
            .is_some_and(|f| f.code == McpProblemCode::Internal)
        {
            self.tunnel.fault = None;
        }
        match self.kind() {
            McpAddressKind::Tailscale => self.start_helper().await,
            McpAddressKind::CloudflareNamed | McpAddressKind::CloudflareQuick => {
                self.start_cloudflared().await;
            }
            McpAddressKind::Custom | McpAddressKind::Local => {}
        }
    }

    async fn start_helper(&mut self) {
        let program = match &self.shared.hooks.tsnet_program {
            Some(path) => Some(path.clone()).filter(|p| p.is_file()),
            None => tailscale::find_binary(),
        };
        let Some(program) = program else {
            self.tunnel.fault = Some(tailscale::missing_fault());
            return;
        };
        let state_dir = self.shared.markers.tsnet_state_dir();
        if let Err(e) = cf_named::ensure_private_dir(&self.shared.markers.dir)
            .and_then(|()| cf_named::ensure_private_dir(&state_dir))
        {
            return self.tunnel_start_failed("the Tailscale helper", &e);
        }
        let device_name = match self.shared.keep_device_name().await {
            Ok(name) => name,
            Err(e) => {
                return self.tunnel_start_failed(
                    "the Tailscale helper",
                    &std::io::Error::other(e.to_string()),
                )
            }
        };
        let start = tailscale::start_command(&device_name, self.config.port);
        let spec = Spec {
            program,
            args: vec!["--state-dir".into(), state_dir.into()],
            env: Vec::new(),
        };
        match self.spawn(Role::Tunnel, spec).await {
            Ok(()) => {
                if let Some(proc) = self.tunnel.proc.as_mut() {
                    proc.send_line(&start).await;
                }
            }
            Err(e) => self.tunnel_start_failed("the Tailscale helper", &e),
        }
    }

    async fn start_cloudflared(&mut self) {
        let binary = match &self.shared.hooks.cloudflared {
            Some(binary) => binary.clone(),
            None => locate::resolve().await,
        };
        self.cloudflared = Some(binary.clone());
        let named = self.kind() == McpAddressKind::CloudflareNamed;
        let program = match binary {
            CloudflaredBinary::Installed { path, version } => {
                if named && cf_named::outdated(&version) {
                    self.tunnel.fault = Some(Fault::new(
                        McpProblemCode::CloudflaredOutdated,
                        "Update cloudflared.",
                    ));
                    return;
                }
                PathBuf::from(path)
            }
            CloudflaredBinary::NotInstalled => {
                self.tunnel.fault = Some(Fault::new(
                    McpProblemCode::CloudflaredMissing,
                    "cloudflared isn't installed.",
                ));
                return;
            }
            CloudflaredBinary::Unusable { path, error } => {
                self.tunnel.fault = Some(Fault::new(
                    McpProblemCode::CloudflaredMissing,
                    format!("cloudflared at {path} can't run: {error}"),
                ));
                return;
            }
        };
        let dir = self.shared.markers.dir.clone();
        let config = match cf_named::write_empty_config(&dir) {
            Ok(path) => path,
            Err(e) => return self.tunnel_start_failed("cloudflared", &e),
        };
        let pidfile = self.shared.markers.tunnel_pidfile();
        let (args, env) = if named {
            let Some(token) = cf_named::read_token(&dir) else {
                self.tunnel.fault = Some(cf_named::rejected_fault());
                return;
            };
            self.token = token;
            (
                cf_named::args(&config, &pidfile),
                vec![(
                    cf_named::TOKEN_FILE_ENV,
                    cf_named::token_path(&dir).into_os_string(),
                )],
            )
        } else {
            (
                cf_quick::args(&config, &pidfile, self.config.port),
                Vec::new(),
            )
        };
        let spec = Spec { program, args, env };
        match self.spawn(Role::Tunnel, spec).await {
            Ok(()) if !named => {
                self.tunnel.ready_by = Some(Instant::now() + self.timings().quick_url_timeout);
            }
            Ok(()) => {}
            Err(e) => self.tunnel_start_failed("cloudflared", &e),
        }
    }

    fn tunnel_start_failed(&mut self, what: &str, error: &std::io::Error) {
        tracing::warn!("[mcp] could not start {what}: {error}");
        self.tunnel.failed(false, &self.shared.hooks.timings);
        self.tunnel.fault = Some(Fault::new(
            McpProblemCode::Internal,
            format!("Couldn't start {what}: {error}"),
        ));
    }

    async fn event(&mut self, event: Event) {
        let current = match event.role {
            Role::Server => self.server.serial(),
            Role::Tunnel => self.tunnel.serial(),
        };
        if current != Some(event.serial) {
            return;
        }
        match (event.role, event.output) {
            (Role::Server, Output::Stdout(line)) => self.server_line(&line).await,
            (Role::Server, Output::Stderr(line)) => {
                let secret = lock(&self.shared.secret).clone().unwrap_or_default();
                let line = redact(&line, &[&secret]);
                tracing::info!("[mcp-serve] {line}");
                self.server.last_stderr = Some(line.chars().take(300).collect());
            }
            (Role::Server, Output::Exited) => self.server_exited().await,
            (Role::Tunnel, Output::Stdout(line)) => match self.kind() {
                McpAddressKind::Tailscale => self.helper_line(&line),
                _ => self.cloudflared_line(&line).await,
            },
            (Role::Tunnel, Output::Stderr(line)) => {
                tracing::debug!("[mcp-tunnel] {}", redact(&line, &[&self.token]));
                if self.kind() != McpAddressKind::Tailscale {
                    self.cloudflared_line(&line).await;
                }
            }
            (Role::Tunnel, Output::Exited) => self.tunnel_exited().await,
        }
    }

    async fn server_line(&mut self, line: &str) {
        // Anything that isn't a `ChildEvent` is noise.
        match serde_json::from_str::<ChildEvent>(line) {
            Ok(ChildEvent::Listening) => {
                self.listening = true;
                self.server.ready_by = None;
                self.server.fault = None;
                match self.kind() {
                    McpAddressKind::Local => self.origin = Some(local::origin(self.config.port)),
                    McpAddressKind::Custom => self.origin.clone_from(&self.config.custom_url),
                    McpAddressKind::CloudflareNamed => {
                        self.origin = self.config.hostname.as_deref().map(cf_named::origin);
                    }
                    McpAddressKind::Tailscale | McpAddressKind::CloudflareQuick => {}
                }
                // Published before the tunnel starts and the first probe.
                self.publish().await;
                if self.uses_tunnel()
                    && self.tunnel.proc.is_none()
                    && self.tunnel.restart_at.is_none()
                    && self.tunnel.fault.is_none()
                {
                    self.start_tunnel().await;
                }
            }
            Ok(ChildEvent::Error { code }) if code == CHILD_ERROR_PORT_IN_USE => {
                self.halted = true;
                self.next_free_port = self.shared.next_free_port(self.config.port);
                self.server.fault = Some(Fault::new(
                    McpProblemCode::PortInUse,
                    format!("Port {} is in use.", self.config.port),
                ));
                self.server.ready_by = None;
                if let Some(proc) = self.server.proc.as_mut() {
                    proc.kill();
                }
                if let Some(proc) = self.tunnel.proc.as_mut() {
                    proc.kill();
                }
            }
            Ok(ChildEvent::Error { .. }) => {
                self.server.fault = Some(Fault::new(
                    McpProblemCode::Internal,
                    "The MCP server couldn't start.",
                ));
            }
            Err(_) => {}
        }
    }

    async fn server_exited(&mut self) {
        let Some(proc) = self.server.proc.take() else {
            return;
        };
        self.shared.record(|c| c.server_pid = None).await;
        *lock(&self.shared.secret) = None;
        self.listening = false;
        self.server.ready_by = None;
        if self.halted {
            return;
        }
        let ran_long = proc.started.elapsed() >= self.timings().stable_after;
        self.server.failed(ran_long, &self.shared.hooks.timings);
        tracing::warn!("[mcp] the MCP server stopped; restarting");
        let cause = self.server.last_stderr.clone();
        match &mut self.server.fault {
            Some(fault) => {
                if let Some(cause) = cause {
                    fault.message = cause;
                }
            }
            None if self.server.failures >= CRASH_LIMIT => {
                self.server.fault = Some(Fault::new(
                    McpProblemCode::Internal,
                    cause.unwrap_or_else(|| "The MCP server keeps stopping.".to_string()),
                ));
            }
            None => {}
        }
    }

    fn helper_line(&mut self, line: &str) {
        let Some(event) = tailscale::parse_line(line) else {
            return;
        };
        match event {
            tailscale::HelperEvent::State { state } if state == "starting" => {
                self.origin = None;
                self.tunnel.fault = None;
            }
            tailscale::HelperEvent::State { .. } => {}
            tailscale::HelperEvent::NeedsLogin { url, expired } => {
                self.origin = None;
                self.tunnel.fault = Some(tailscale::login_fault(expired, self.signing_in));
                if !self.sign_in_waiters.is_empty() {
                    self.signing_in = true;
                    self.tunnel.fault = Some(tailscale::login_fault(expired, true));
                    for waiter in self.sign_in_waiters.drain(..) {
                        let _ = waiter.send(Ok(url.clone()));
                    }
                    self.sign_in_by = None;
                }
                self.login_url = Some(url);
            }
            tailscale::HelperEvent::Running { dns_name } => {
                let Some(origin) = tailscale::origin(&dns_name) else {
                    return;
                };
                self.origin = Some(origin);
                self.tunnel.fault = None;
                self.signing_in = false;
                self.login_url = None;
            }
            tailscale::HelperEvent::Error {
                code,
                message,
                admin_url,
            } => {
                self.origin = None;
                self.signing_in = false;
                self.tunnel.fault = Some(tailscale::error_fault(&code, message, admin_url));
            }
        }
    }

    async fn cloudflared_line(&mut self, line: &str) {
        match self.kind() {
            McpAddressKind::CloudflareQuick => {
                if let Some(url) = cf_quick::scrape_url(line) {
                    self.origin = Some(url);
                    self.tunnel.ready_by = None;
                    self.tunnel.fault = None;
                }
            }
            McpAddressKind::CloudflareNamed if cf_named::token_rejected(line) => {
                self.tunnel.fault = Some(cf_named::rejected_fault());
                // Stop it, and don't restart: it would retry forever.
                if let Some(proc) = self.tunnel.proc.take() {
                    proc.stop(Instant::now() + self.timings().stop_grace).await;
                    self.shared.record(|c| c.tunnel_pid = None).await;
                }
            }
            _ => {}
        }
    }

    async fn tunnel_exited(&mut self) {
        let Some(proc) = self.tunnel.proc.take() else {
            return;
        };
        let kind = self.kind();
        self.shared
            .record(|c| {
                if kind == McpAddressKind::Tailscale {
                    c.helper_pid = None;
                } else {
                    c.tunnel_pid = None;
                }
            })
            .await;
        self.tunnel.ready_by = None;
        if kind != McpAddressKind::CloudflareNamed {
            self.origin = None;
        }
        // The sign-in page belonged to the process that just exited.
        self.login_url = None;
        if self.halted {
            return;
        }
        let ran_long = proc.started.elapsed() >= self.timings().stable_after;
        self.tunnel.failed(ran_long, &self.shared.hooks.timings);
        tracing::warn!("[mcp] the tunnel process stopped");
        match kind {
            McpAddressKind::CloudflareQuick
                if self.tunnel.failures >= cf_quick::TRIES_BEFORE_DOWN =>
            {
                self.tunnel.fault = Some(cf_quick::stopped_fault());
            }
            McpAddressKind::Tailscale
                if self.tunnel.failures >= CRASH_LIMIT && self.tunnel.fault.is_none() =>
            {
                self.tunnel.fault = Some(Fault::new(
                    McpProblemCode::Internal,
                    "The Tailscale helper keeps stopping.",
                ));
            }
            _ => {}
        }
    }

    async fn sign_in(&mut self, reply: oneshot::Sender<Result<String, McpError>>) {
        let expired = match self.tunnel.fault.as_ref().map(|f| f.code) {
            Some(McpProblemCode::SignedOut) => true,
            Some(McpProblemCode::NeedsSignIn | McpProblemCode::SigningIn) => false,
            _ => {
                let _ = reply.send(Err(McpError::Conflict(
                    "There is no sign-in page right now.".to_string(),
                )));
                return;
            }
        };
        if let Some(url) = self.login_url.clone() {
            self.signing_in = true;
            self.tunnel.fault = Some(tailscale::login_fault(expired, true));
            let _ = reply.send(Ok(url));
        } else if let Some(proc) = self.tunnel.proc.as_mut() {
            proc.send_line(tailscale::LOGIN_COMMAND).await;
            self.sign_in_waiters.push(reply);
            self.sign_in_by = Some(Instant::now() + self.timings().sign_in_wait);
        }
    }

    /// Bring the origin watch, the probe and the shared state up to date.
    async fn publish(&mut self) {
        let previous = self.shared.origin_tx.borrow().clone();
        if previous != self.origin {
            self.tracker.stop();
            self.shared.set_origin(self.origin.clone());
            if let Some(origin) = &self.origin {
                self.remember_address(format!("{origin}/mcp")).await;
            }
        }
        let probing = self.listening
            && self.origin.is_some()
            && self.kind() != McpAddressKind::Local
            && self.server.fault.is_none()
            && self.tunnel.fault.is_none();
        if !probing && self.tracker.is_active() {
            self.tracker.stop();
        } else if probing && !self.tracker.is_active() {
            let kind = self.kind();
            self.tracker
                .start(kind, Instant::now(), &self.shared.hooks.timings);
        }
        let (state, fault) = derive(&Facts {
            kind: self.kind(),
            server_listening: self.listening,
            server_fault: self.server.fault.as_ref(),
            tunnel_fault: self.tunnel.fault.as_ref(),
            origin: self.origin.as_deref(),
            health: self.tracker.health,
        });
        let since = fault.as_ref().map(|f| match self.since {
            Some((code, at)) if code == f.code => (code, at),
            _ => (f.code, now_secs()),
        });
        self.since = since;
        self.shared.set_live(Some(Live {
            state,
            problem: fault.zip(since).map(|(f, (_, at))| problem(f, at)),
            origin: self.origin.clone(),
            next_free_port: self.next_free_port,
            cloudflared: self.cloudflared.clone(),
        }));
    }

    async fn remember_address(&mut self, url: String) {
        let mut moved = false;
        self.shared
            .record(|c| {
                moved = c.public_url.as_ref() != Some(&url);
                c.public_url = Some(url);
            })
            .await;
        // "Reached" was about the address before this one.
        if moved {
            *lock(&self.shared.last_reached) = None;
        }
    }

    /// Stop every child at once, SIGKILL after the grace time.
    async fn stop(mut self) {
        if self.kind() == McpAddressKind::Tailscale {
            if let Some(proc) = self.tunnel.proc.as_mut() {
                proc.send_line(tailscale::STOP_COMMAND).await;
            }
        }
        let deadline = Instant::now() + self.shared.hooks.timings.stop_grace;
        let stop = |proc: Option<Proc>| async move {
            if let Some(proc) = proc {
                proc.stop(deadline).await;
            }
        };
        tokio::join!(stop(self.server.proc.take()), stop(self.tunnel.proc.take()));
        self.shared
            .record(|c| {
                c.server_pid = None;
                c.helper_pid = None;
                c.tunnel_pid = None;
            })
            .await;
        *lock(&self.shared.secret) = None;
    }
}
