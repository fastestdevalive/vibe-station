//! ACP `terminal/*` handler — the "host-managed terminal" half of the daemon's
//! ACP Client surface. Ports `daemon/src/services/acp/acpTerminalManager.ts`.
//!
//! When the wrapped CLI backgrounds a shell command (a dev server, `sleep 60
//! &`, …), the adapter routes it through here instead of spawning a bare OS
//! child the CLI process owns. The daemon then holds the real child handle, so
//! the work survives past any single turn.
//!
//! Spawns via `vst-proc`'s `spawn_child`/`PtyHandle` (the shared subprocess
//! abstraction the arch predicted — `vst-agents`' ACP child processes and tmux
//! PTYs share one spawn contract), NOT a hand-rolled `tokio::process::Command`.
//!
//! Zero CLI-specific logic (docs/PLUGINS.md) — identical for every plugin.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::broadcast::{self, error::RecvError, error::TryRecvError};
use tokio::sync::watch;
use vst_proc::{spawn_child_subscribed, PtyHandle, SpawnChildOptions};

/// Parameters for `terminal/create` (agent → client request).
#[derive(Debug, Clone)]
pub struct TerminalCreateParams {
    /// Program to exec.
    pub command: String,
    /// argv for the program (excluding argv[0]).
    pub args: Vec<String>,
    /// Working directory; `None` → inherit the daemon's cwd.
    pub cwd: Option<PathBuf>,
    /// Extra env vars, overlaid on the manager's base env and the daemon's
    /// inherited environment.
    pub env: HashMap<String, String>,
    /// Cap on buffered output kept in memory for `output`.
    pub output_byte_limit: Option<usize>,
}

/// Exit status of a tracked terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalExitStatus {
    /// True once the child has exited (terminal).
    pub exited: bool,
    /// The child's exit code, if it could be collected.
    pub code: Option<u32>,
}

/// Buffered output for `terminal/output`.
#[derive(Debug, Clone, Default)]
pub struct TerminalOutput {
    pub output: String,
    pub truncated: bool,
    /// Set once the child has exited and all of its output is buffered.
    pub exit_status: Option<TerminalExitStatus>,
}

/// Failure modes for the ACP terminal manager.
#[derive(Debug, thiserror::Error)]
pub enum AcpTerminalError {
    #[error("unknown terminalId: {0}")]
    UnknownTerminal(String),
    #[error("failed to spawn terminal process: {0}")]
    Spawn(String),
}

const DEFAULT_OUTPUT_BYTE_LIMIT: usize = 1_000_000;

/// Buffered output state for one tracked terminal.
#[derive(Debug)]
struct OutputState {
    chunks: Vec<String>,
    bytes: usize,
    truncated: bool,
    limit: usize,
}

impl OutputState {
    fn new(limit: usize) -> Self {
        Self {
            chunks: Vec::new(),
            bytes: 0,
            truncated: false,
            limit,
        }
    }

    fn push(&mut self, chunk: &str) {
        self.bytes += chunk.len();
        self.chunks.push(chunk.to_string());
        if self.bytes > self.limit {
            self.truncated = true;
            // Keep only the tail within the limit.
            let mut kept: Vec<String> = Vec::new();
            let mut total = 0usize;
            for c in self.chunks.iter().rev() {
                total += c.len();
                kept.push(c.clone());
                if total >= self.limit {
                    break;
                }
            }
            kept.reverse();
            self.chunks = kept;
            self.bytes = total;
        }
    }

    fn render(&self) -> TerminalOutput {
        TerminalOutput {
            output: self.chunks.concat(),
            truncated: self.truncated,
            exit_status: None,
        }
    }
}

#[derive(Debug)]
struct Tracked {
    handle: PtyHandle,
    output: Arc<Mutex<OutputState>>,
    /// True once the drain task has buffered the child's last chunk.
    drained: watch::Receiver<bool>,
    /// `terminal/wait_for_exit` calls in flight: the agent is blocked on this
    /// command, so it belongs to the running turn (see [`TerminalManager::kill_awaited`]).
    waiters: AtomicUsize,
    /// The agent said this command now runs in the background, so a pending
    /// wait on it does not tie it to the running turn.
    backgrounded: AtomicBool,
    /// What the agent asked to run, to find the terminal of a backgrounded
    /// task that names no terminal ([`TerminalManager::mark_backgrounded_matching`]).
    command: String,
    args: Vec<String>,
    cwd: PathBuf,
}

/// How a terminal was started: the `terminal/create` command and args as the
/// agent sent them, and the working directory it ran in.
#[derive(Debug, Clone, Copy)]
pub struct TerminalLaunch<'a> {
    pub command: &'a str,
    pub args: &'a [String],
    pub cwd: &'a Path,
}

/// Counts one in-flight `wait_for_exit` for as long as it lives, so a wait that
/// is dropped (connection gone) stops counting too.
struct WaitGuard(Arc<Tracked>);

impl WaitGuard {
    fn new(tracked: Arc<Tracked>) -> Self {
        tracked.waiters.fetch_add(1, Ordering::SeqCst);
        Self(tracked)
    }
}

impl Drop for WaitGuard {
    fn drop(&mut self) {
        self.0.waiters.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Manages host-owned background terminals created by the wrapped CLI.
#[derive(Default, Clone)]
pub struct TerminalManager {
    terminals: Arc<Mutex<HashMap<String, Arc<Tracked>>>>,
    /// The env of the agent that asks for terminals (session, account vars).
    base_env: Arc<HashMap<String, String>>,
}

// Manual: `base_env` can hold API keys, and a child may echo them into its
// output, so neither is ever printed.
impl std::fmt::Debug for TerminalManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let terminals = self.terminals.lock().map(|m| m.len()).unwrap_or(0);
        f.debug_struct("TerminalManager")
            .field("terminals", &terminals)
            .finish_non_exhaustive()
    }
}

impl TerminalManager {
    /// A manager whose terminals see `env`, with each request's own env on top.
    pub fn with_base_env(env: impl IntoIterator<Item = (String, String)>) -> Self {
        Self {
            terminals: Arc::default(),
            base_env: Arc::new(env.into_iter().collect()),
        }
    }

    /// True while at least one tracked child is still running (Decision 4's
    /// idle-TTL veto).
    pub fn has_live_terminals(&self) -> bool {
        let map = self.terminals.lock().unwrap();
        map.values().any(|t| !t.handle.is_exited())
    }

    /// Create a background terminal and return its id. The child is spawned
    /// detached (via `vst-proc`'s `spawn_child`) and buffered until released.
    pub fn create(
        &self,
        params: TerminalCreateParams,
        session_id: &str,
        project_id: &str,
        worktree_id: Option<&str>,
    ) -> Result<String, AcpTerminalError> {
        let terminal_id = terminal_id();
        let cwd = params
            .cwd
            .clone()
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/")));
        let (command, args) = resolve_exec(&params.command, &params.args, &cwd);
        let mut env = (*self.base_env).clone();
        env.extend(params.env.clone());
        let (handle, chunks) = spawn_child_subscribed(SpawnChildOptions {
            command,
            args,
            cwd: cwd.clone(),
            env,
            cols: 80,
            rows: 24,
            session_id: session_id.to_string(),
            project_id: project_id.to_string(),
            worktree_id: worktree_id.map(str::to_string),
        })
        .map_err(|e| AcpTerminalError::Spawn(e.to_string()))?;
        let limit = params
            .output_byte_limit
            .unwrap_or(DEFAULT_OUTPUT_BYTE_LIMIT);
        let output = Arc::new(Mutex::new(OutputState::new(limit)));

        let drained = spawn_drain(&handle, chunks, Arc::clone(&output));

        let tracked = Arc::new(Tracked {
            handle,
            output,
            drained,
            waiters: AtomicUsize::new(0),
            backgrounded: AtomicBool::new(false),
            command: params.command,
            args: params.args,
            cwd,
        });
        self.terminals
            .lock()
            .unwrap()
            .insert(terminal_id.clone(), tracked);
        Ok(terminal_id)
    }

    /// Buffered output for a terminal (or `UnknownTerminal` error).
    pub fn output(&self, terminal_id: &str) -> Result<TerminalOutput, AcpTerminalError> {
        let tracked = self.require(terminal_id)?;
        // Read before rendering: a drained buffer no longer changes.
        let drained = *tracked.drained.borrow();
        let mut out = tracked.output.lock().unwrap().render();
        if drained {
            out.exit_status = tracked
                .handle
                .try_exit_code()
                .map(|code| TerminalExitStatus {
                    exited: true,
                    code: Some(code),
                });
        }
        Ok(out)
    }

    /// Resolve once the tracked child has exited and `output` holds everything
    /// it wrote.
    pub async fn wait_for_exit(
        &self,
        terminal_id: &str,
    ) -> Result<TerminalExitStatus, AcpTerminalError> {
        let tracked = WaitGuard::new(self.require(terminal_id)?);
        let mut drained = tracked.0.drained.clone();
        // A closed channel means the drain task is gone; nothing more will come.
        let _ = drained.wait_for(|done| *done).await;
        let code = tracked.0.handle.wait_exit_code().await;
        Ok(TerminalExitStatus { exited: true, code })
    }

    /// Record that the agent moved a terminal to the background, which exempts
    /// it from [`TerminalManager::kill_awaited`] for good. Returns `false` for
    /// an unknown id.
    pub fn mark_backgrounded(&self, terminal_id: &str) -> bool {
        let Ok(tracked) = self.require(terminal_id) else {
            return false;
        };
        tracked.backgrounded.store(true, Ordering::SeqCst);
        true
    }

    /// [`TerminalManager::mark_backgrounded`] for a task the agent names by its
    /// command rather than by terminal id: marks the live, not yet backgrounded
    /// terminal whose launch `matches`, only when exactly one does. With two
    /// alike, either could be the one still in the foreground, so neither is
    /// marked and Stop kills both. Returns whether one was marked.
    pub fn mark_backgrounded_matching(&self, matches: impl Fn(TerminalLaunch<'_>) -> bool) -> bool {
        let map = self.terminals.lock().unwrap();
        let mut candidates = map.values().filter(|t| {
            !t.backgrounded.load(Ordering::SeqCst)
                && !t.handle.is_exited()
                && matches(TerminalLaunch {
                    command: &t.command,
                    args: &t.args,
                    cwd: &t.cwd,
                })
        });
        match (candidates.next(), candidates.next()) {
            (Some(only), None) => {
                only.backgrounded.store(true, Ordering::SeqCst);
                true
            }
            _ => false,
        }
    }

    /// Stop every live terminal the agent is currently waiting on, and return
    /// how many were stopped. Called when a turn is cancelled: agents (grok
    /// 1.0.112) send `session/cancel`'s effect to their own turn but neither
    /// `terminal/kill` nor `terminal/release`, so a foreground command would run
    /// on after Stop. Left running: a terminal nobody waits on, and one the
    /// agent announced as backgrounded ([`TerminalManager::mark_backgrounded`];
    /// grok waits on those too, to notice when they finish). Not released: the
    /// pending wait then answers with the killed child's status.
    pub fn kill_awaited(&self) -> usize {
        let awaited: Vec<Arc<Tracked>> = self
            .terminals
            .lock()
            .unwrap()
            .values()
            .filter(|t| {
                t.waiters.load(Ordering::SeqCst) > 0
                    && !t.backgrounded.load(Ordering::SeqCst)
                    && !t.handle.is_exited()
            })
            .cloned()
            .collect();
        for tracked in &awaited {
            tracked.handle.kill();
        }
        awaited.len()
    }

    /// Force-stop a live child (no-op if already exited).
    pub fn kill(&self, terminal_id: &str) {
        if let Ok(tracked) = self.require(terminal_id) {
            tracked.handle.kill();
        }
    }

    /// Remove a terminal from tracking; force-stops it if still running.
    pub fn release(&self, terminal_id: &str) {
        let removed = self.terminals.lock().unwrap().remove(terminal_id);
        if let Some(tracked) = removed {
            if !tracked.handle.is_exited() {
                tracked.handle.kill();
            }
        }
    }

    /// Teardown — hard-kill every tracked terminal (connection dispose).
    pub fn kill_all(&self) {
        let ids: Vec<String> = self.terminals.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.release(&id);
        }
    }

    fn require(&self, terminal_id: &str) -> Result<Arc<Tracked>, AcpTerminalError> {
        self.terminals
            .lock()
            .unwrap()
            .get(terminal_id)
            .cloned()
            .ok_or_else(|| AcpTerminalError::UnknownTerminal(terminal_id.to_string()))
    }
}

/// Buffer `chunks` into `output` until the child's output ends. The returned
/// flag turns true once the last chunk is in.
fn spawn_drain(
    handle: &PtyHandle,
    mut chunks: broadcast::Receiver<String>,
    output: Arc<Mutex<OutputState>>,
) -> watch::Receiver<bool> {
    let (done_tx, done_rx) = watch::channel(false);
    // Subscribe, then check: `close` may already have fired.
    let mut close = handle.on_close();
    let closed = handle.is_exited();
    // The task must not own a handle: the last one dropped kills the child.
    tokio::spawn(async move {
        if !closed {
            loop {
                tokio::select! {
                    chunk = chunks.recv() => match chunk {
                        Ok(chunk) => output.lock().unwrap().push(&chunk),
                        Err(RecvError::Lagged(_)) => output.lock().unwrap().truncated = true,
                        Err(RecvError::Closed) => break,
                    },
                    _ = close.recv() => break,
                }
            }
        }
        // Every chunk is sent before `close`, so what is left is all queued.
        loop {
            match chunks.try_recv() {
                Ok(chunk) => output.lock().unwrap().push(&chunk),
                Err(TryRecvError::Lagged(_)) => output.lock().unwrap().truncated = true,
                Err(TryRecvError::Empty | TryRecvError::Closed) => break,
            }
        }
        done_tx.send_replace(true);
    });
    done_rx
}

/// What to exec for a `terminal/create` request.
///
/// Some agents send a whole shell line as `command` with no `args`
/// (`/bin/bash -lc 'echo hi'`). Such a line runs under `/bin/sh -c`; anything
/// that can be executed as given (program + args, a bare program name, a file
/// whose path holds spaces) passes through unchanged. A relative `command` is
/// looked up against `cwd`.
pub fn resolve_exec(command: &str, args: &[String], cwd: &Path) -> (String, Vec<String>) {
    let is_shell_line = args.is_empty()
        && !cwd.join(command).is_file()
        && command.contains(|c: char| c.is_whitespace() || ";|&<>$()`".contains(c));
    if is_shell_line {
        (
            "/bin/sh".to_string(),
            vec!["-c".to_string(), command.to_string()],
        )
    } else {
        (command.to_string(), args.to_vec())
    }
}

/// A monotonically-increasing, roughly-unique terminal id (`term-<n>-<ts>`).
fn terminal_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("term-{n}-{ts}")
}
