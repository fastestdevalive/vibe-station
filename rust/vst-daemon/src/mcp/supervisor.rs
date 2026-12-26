//! Child processes of the MCP server (public server, `vst-tsnet`,
//! `cloudflared`): spawning, stopping, orphan cleanup and the per-spawn secret.
//!
//! Only processes started here are ever signalled, always by PID. A PID recorded
//! by an earlier daemon run is signalled only when the process still carries
//! this install's marker argument, so the phone tunnel, `tailscale serve` and
//! the user's own `cloudflared` are never touched.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use base64::Engine;
use ring::rand::SecureRandom;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use vst_types::mcp_internal::SERVE_MARKER_ARG;

/// How long output readers may lag behind a dead child (a grandchild can keep
/// the pipes open).
const DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// Every delay of the supervisor and the reachability probe.
#[derive(Clone, Debug)]
pub struct Timings {
    /// Restart delays; the last one repeats.
    pub backoff: Vec<Duration>,
    /// A child that ran this long starts over at the first delay.
    pub stable_after: Duration,
    /// Time all children get to exit before SIGKILL.
    pub stop_grace: Duration,
    /// How long the public server has to report `listening`.
    pub listen_timeout: Duration,
    pub probe_start_interval: Duration,
    pub probe_on_interval: Duration,
    /// Wake-from-sleep detection interval.
    pub tick: Duration,
    pub tailscale_deadline: Duration,
    pub quick_deadline: Duration,
    /// How long a quick tunnel has to print its address.
    pub quick_url_timeout: Duration,
    pub sign_in_wait: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        let secs = Duration::from_secs;
        Self {
            backoff: [1, 2, 4, 8, 30, 60].map(secs).to_vec(),
            stable_after: secs(60),
            stop_grace: secs(3),
            listen_timeout: secs(20),
            probe_start_interval: secs(5),
            probe_on_interval: secs(60),
            tick: secs(5),
            tailscale_deadline: secs(600),
            quick_deadline: secs(120),
            quick_url_timeout: secs(30),
            sign_in_wait: secs(10),
        }
    }
}

impl Timings {
    /// Delay before the restart that follows the `failures`th failure (1-based).
    pub fn backoff_for(&self, failures: u32) -> Duration {
        let index = (failures.max(1) - 1) as usize;
        self.backoff
            .get(index)
            .or_else(|| self.backoff.last())
            .copied()
            .unwrap_or(Duration::from_secs(60))
    }
}

/// Which child an [`Event`] is from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    /// `vst mcp-serve`.
    Server,
    /// `vst-tsnet` or `cloudflared`.
    Tunnel,
}

#[derive(Debug)]
pub enum Output {
    Stdout(String),
    Stderr(String),
    Exited,
}

#[derive(Debug)]
pub struct Event {
    pub role: Role,
    /// Which spawn this is from, so output of a replaced child is ignored.
    pub serial: u64,
    pub output: Output,
}

/// A program to run with a cleared environment (`HOME`, `PATH` and `env` only).
#[derive(Debug)]
pub struct Spec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub env: Vec<(&'static str, OsString)>,
}

/// A running child. Dropping it kills the process.
#[derive(Debug)]
pub struct Proc {
    pub pid: u32,
    pub serial: u64,
    pub started: Instant,
    stdin: Option<ChildStdin>,
    kill: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

impl Proc {
    pub fn spawn(
        spec: Spec,
        role: Role,
        serial: u64,
        events: mpsc::UnboundedSender<Event>,
    ) -> io::Result<Proc> {
        let mut command = Command::new(&spec.program);
        command.args(&spec.args).env_clear();
        for key in ["HOME", "PATH"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .envs(spec.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn()?;
        let pid = child
            .id()
            .ok_or_else(|| io::Error::other("the process exited immediately"))?;
        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .map(|s| read_lines(s, role, serial, events.clone(), Output::Stdout));
        let stderr = child
            .stderr
            .take()
            .map(|s| read_lines(s, role, serial, events.clone(), Output::Stderr));
        let (kill, killed) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let exited = tokio::select! {
                _ = child.wait() => true,
                // Sent, or the `Proc` was dropped.
                _ = killed => false,
            };
            if !exited {
                let _ = child.kill().await;
            }
            for mut reader in [stdout, stderr].into_iter().flatten() {
                if tokio::time::timeout(DRAIN_TIMEOUT, &mut reader)
                    .await
                    .is_err()
                {
                    reader.abort();
                }
            }
            let _ = events.send(Event {
                role,
                serial,
                output: Output::Exited,
            });
        });
        Ok(Proc {
            pid,
            serial,
            started: Instant::now(),
            stdin,
            kill: Some(kill),
            task,
        })
    }

    /// Write one line to stdin. A closed pipe shows up as the child exiting.
    pub async fn send_line(&mut self, line: &str) {
        if let Some(stdin) = self.stdin.as_mut() {
            let written = async {
                stdin.write_all(line.as_bytes()).await?;
                stdin.write_all(b"\n").await?;
                stdin.flush().await
            };
            if let Err(e) = written.await {
                tracing::debug!("[mcp] could not write to child {}: {e}", self.pid);
            }
        }
    }

    /// SIGKILL now; [`Output::Exited`] follows.
    pub fn kill(&mut self) {
        if let Some(kill) = self.kill.take() {
            let _ = kill.send(());
        }
    }

    /// Close stdin and SIGTERM, then SIGKILL at `deadline`.
    pub async fn stop(mut self, deadline: Instant) {
        self.stdin = None;
        if !self.task.is_finished() {
            signal(self.pid, "TERM").await;
        }
        if tokio::time::timeout_at(deadline, &mut self.task)
            .await
            .is_err()
        {
            self.kill();
            let _ = (&mut self.task).await;
        }
    }
}

fn read_lines(
    stream: impl AsyncRead + Unpin + Send + 'static,
    role: Role,
    serial: u64,
    events: mpsc::UnboundedSender<Event>,
    wrap: fn(String) -> Output,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stream).split(b'\n');
        while let Ok(Some(line)) = lines.next_segment().await {
            let line = String::from_utf8_lossy(&line).trim_end().to_string();
            // A closed channel: keep draining so the child never blocks.
            let _ = events.send(Event {
                role,
                serial,
                output: wrap(line),
            });
        }
    })
}

async fn signal(pid: u32, name: &str) {
    let status = Command::new("kill")
        .args([format!("-{name}"), pid.to_string()])
        .stderr(Stdio::null())
        .status()
        .await;
    if let Err(e) = status {
        tracing::warn!("[mcp] could not run kill for {pid}: {e}");
    }
}

/// The command line of `pid`, or `None` when there is no such process.
async fn process_args(pid: u32) -> Option<String> {
    // Read /proc first: busybox `ps` has no `-p`.
    if let Ok(raw) = tokio::fs::read(format!("/proc/{pid}/cmdline")).await {
        let args = String::from_utf8_lossy(&raw).replace('\0', " ");
        return Some(args.trim_end().to_string()).filter(|a| !a.is_empty());
    }
    let output = Command::new("ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "args="])
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    let args = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Some(args).filter(|a| !a.is_empty())
}

/// Whether `marker` appears in `args` as whole arguments (so `…/mcp` does not
/// match `…/mcp-other`).
pub fn args_have_marker(args: &str, marker: &str) -> bool {
    args.match_indices(marker).any(|(at, _)| {
        let before = args[..at].chars().next_back();
        let after = args[at + marker.len()..].chars().next();
        before.map_or(true, char::is_whitespace) && after.map_or(true, char::is_whitespace)
    })
}

async fn is_ours(pid: u32, marker: &str) -> bool {
    process_args(pid)
        .await
        .is_some_and(|args| args_have_marker(&args, marker))
}

/// Kill a child recorded by an earlier run, only if it still carries `marker`.
pub async fn kill_orphan(pid: i64, marker: &str, grace: Duration) {
    let Ok(pid) = u32::try_from(pid) else {
        return;
    };
    if pid <= 1 || pid == std::process::id() || !is_ours(pid, marker).await {
        return;
    }
    tracing::info!("[mcp] stopping a leftover child process ({pid})");
    signal(pid, "TERM").await;
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if !is_ours(pid, marker).await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if is_ours(pid, marker).await {
        signal(pid, "KILL").await;
    }
}

/// The argument pairs that identify this install's children.
#[derive(Clone, Debug)]
pub struct Markers {
    /// `<vst_home>/mcp`.
    pub dir: PathBuf,
}

impl Markers {
    pub fn new(vst_home: &Path) -> Self {
        Self {
            dir: vst_home.join("mcp"),
        }
    }

    pub fn tsnet_state_dir(&self) -> PathBuf {
        self.dir.join("tsnet")
    }

    pub fn tunnel_pidfile(&self) -> PathBuf {
        self.dir.join("cloudflared.pid")
    }

    pub fn server(&self) -> String {
        format!("{SERVE_MARKER_ARG} {}", self.dir.display())
    }

    pub fn helper(&self) -> String {
        format!("--state-dir {}", self.tsnet_state_dir().display())
    }

    pub fn tunnel(&self) -> String {
        format!("--pidfile {}", self.tunnel_pidfile().display())
    }
}

/// 32 random bytes, base64url: the public server's credential for one spawn.
pub fn mint_secret() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| io::Error::other("no random numbers available"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// A child's stderr line made safe to log: known secrets and sign-in links are
/// removed.
pub fn redact(line: &str, secrets: &[&str]) -> String {
    let mut out = line.to_string();
    for secret in secrets.iter().filter(|s| !s.is_empty()) {
        out = out.replace(secret, "[redacted]");
    }
    while let Some(start) = out.find("login.tailscale.com/a/") {
        let end = out[start..]
            .find(|c: char| c.is_whitespace() || c == '"')
            .map_or(out.len(), |n| start + n);
        out.replace_range(start..end, "[redacted]");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_must_match_whole_arguments() {
        let markers = Markers::new(Path::new("/home/a b/.vst"));
        let server = markers.server();
        assert!(args_have_marker(
            "/bin/vst mcp-serve --marker /home/a b/.vst/mcp",
            &server
        ));
        assert!(!args_have_marker(
            "/bin/vst mcp-serve --marker /home/a b/.vst/mcp-dev",
            &server
        ));
        assert!(!args_have_marker(
            "cloudflared tunnel --url http://127.0.0.1:7422",
            &markers.tunnel()
        ));
        assert!(!args_have_marker("tailscaled serve", &markers.helper()));
    }

    #[test]
    fn stderr_is_redacted() {
        let line = redact(
            "open https://login.tailscale.com/a/abc123 token=tt",
            &["tt"],
        );
        assert!(!line.contains("abc123") && !line.contains("=tt"), "{line}");
    }
}
