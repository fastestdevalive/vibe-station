//! Tailscale serve management — ports `services/tailscaleServe.ts`.
//!
//! Behavior contract:
//! - One-shot `tokio::process::Command` calls (not a persistent process).
//!   Same pattern as `vst_git::git.rs` — simpler than `cloudflared.rs`.
//! - `TailscaleRuleNotOursError`: prevents clobbering user's own serve rule.
//! - `TailscaleStatus` union:
//!   `not_installed | starting | not_connected | needs_operator |
//!    certs_not_enabled | connected_no_serve | serve_active | port_mismatch | error`

use thiserror::Error;

pub mod locate;
use locate::Located;

#[derive(Debug, Error)]
pub enum TailscaleError {
    #[error("tailscale is not installed")]
    NotInstalled,
    #[error("tailscale serve rule belongs to user, not vst")]
    RuleNotOurs,
    #[error("command error: {0}")]
    Command(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

pub type TailscaleResult<T> = Result<T, TailscaleError>;

#[derive(Clone, Debug, PartialEq)]
pub enum TailscaleStatus {
    NotInstalled,
    Starting,
    NotConnected,
    NeedsOperator,
    CertsNotEnabled,
    ConnectedNoServe,
    ServeActive { url: String },
    PortMismatch { expected: u16, actual: u16 },
    Error { message: String },
}

/// Build a command for the located binary (bare name when on the daemon's `PATH`).
///
/// `TAILSCALE_BE_CLI=1`: the macOS app binary only behaves as a CLI when `TERM` is
/// set, and a daemon started from Finder/launchd has none — without this every call
/// fails with "The Tailscale GUI failed to start". Harmless for the Go CLI.
pub async fn tailscale_command() -> TailscaleResult<tokio::process::Command> {
    command_for(&locate::locate_async().await)
}

fn command_for(l: &Located) -> TailscaleResult<tokio::process::Command> {
    let mut cmd = match l {
        Located::OnPath => tokio::process::Command::new("tailscale"),
        Located::OffPath(p) => tokio::process::Command::new(p),
        Located::Missing => return Err(TailscaleError::NotInstalled),
    };
    cmd.env("TAILSCALE_BE_CLI", "1");
    Ok(cmd)
}

async fn run_tailscale(args: &[&str]) -> TailscaleResult<std::process::Output> {
    // `kill_on_drop`: `get_status` also runs as an abortable post-bind boot
    // task; a `spawn_blocking` child couldn't be cancelled and would stall
    // runtime shutdown if tailscaled hangs.
    tailscale_command()
        .await?
        .args(args)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                TailscaleError::NotInstalled
            } else {
                TailscaleError::Io(e)
            }
        })
}

/// `tailscale up --timeout=20s` bounded to 30s. `None` means it timed out (the
/// child is killed on drop).
pub async fn up() -> TailscaleResult<Option<std::process::Output>> {
    let mut cmd = tailscale_command().await?;
    cmd.args(["up", "--timeout=20s"]).kill_on_drop(true);
    match tokio::time::timeout(std::time::Duration::from_secs(30), cmd.output()).await {
        Ok(Ok(out)) => Ok(Some(out)),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => Err(TailscaleError::NotInstalled),
        Ok(Err(e)) => Err(TailscaleError::Io(e)),
        Err(_) => Ok(None),
    }
}

/// How a user should invoke the CLI from a terminal (quoted full path when off `PATH`).
pub async fn display_cmd() -> String {
    locate::display_cmd(&locate::locate_async().await)
}

/// Get the current Tailscale+serve status for the daemon port.
pub async fn get_status(port: u16) -> TailscaleResult<TailscaleStatus> {
    let output = match run_tailscale(&["status", "--json"]).await {
        Err(TailscaleError::NotInstalled) => return Ok(TailscaleStatus::NotInstalled),
        Err(e) => return Err(e),
        Ok(o) => o,
    };

    if !output.status.success() {
        let msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if msg.to_ascii_lowercase().contains("not installed")
            || msg.to_ascii_lowercase().contains("no such file")
        {
            return Ok(TailscaleStatus::NotInstalled);
        }
        return Ok(TailscaleStatus::Error { message: msg });
    }

    let status: serde_json::Value =
        serde_json::from_slice(&output.stdout).unwrap_or(serde_json::Value::Null);

    // Check BackendState.
    let backend_state = status
        .get("BackendState")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    match backend_state {
        "Starting" | "NeedsMachineAuth" => return Ok(TailscaleStatus::Starting),
        "Stopped" | "NoState" => return Ok(TailscaleStatus::NotConnected),
        "NeedsLogin" => return Ok(TailscaleStatus::NotConnected),
        _ => {}
    }

    // Check serve config.
    let serve_output = match run_tailscale(&["serve", "status", "--json"]).await {
        Err(_) => return Ok(TailscaleStatus::ConnectedNoServe),
        Ok(o) => o,
    };
    if !serve_output.status.success() {
        return Ok(TailscaleStatus::ConnectedNoServe);
    }
    let serve_json: serde_json::Value =
        serde_json::from_slice(&serve_output.stdout).unwrap_or(serde_json::Value::Null);

    // Modern Tailscale serve status JSON (v1.60+):
    //   { "TCP": {"443": {"HTTPS": true}}, "Web": {"<domain>:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:<port>"}}}}}
    // Iterate the Web object and look for a handler proxying to our port.
    let our_proxy = format!(":{port}");
    if let Some(web_obj) = serve_json.get("Web").and_then(|w| w.as_object()) {
        for (vhost_key, vhost_val) in web_obj {
            if let Some(handlers) = vhost_val.get("Handlers").and_then(|h| h.as_object()) {
                for (_, handler) in handlers {
                    let proxy = handler.get("Proxy").and_then(|p| p.as_str()).unwrap_or("");
                    if proxy.contains(&our_proxy) {
                        // vhost_key is e.g. "machine.tailnet.ts.net:443" — strip the :port
                        let domain = vhost_key.split(':').next().unwrap_or(vhost_key.as_str());
                        let url = format!("https://{domain}");
                        return Ok(TailscaleStatus::ServeActive { url });
                    }
                }
            }
        }
    }

    Ok(TailscaleStatus::ConnectedNoServe)
}

/// Enable Tailscale HTTPS serve for the given port.
pub async fn enable_serve(port: u16) -> TailscaleResult<String> {
    let port_str = port.to_string();
    let output = run_tailscale(&["serve", "--bg", "--yes", &port_str]).await?;
    if !output.status.success() {
        let msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if msg.to_ascii_lowercase().contains("operator") {
            return Err(TailscaleError::Command("needs operator".to_string()));
        }
        return Err(TailscaleError::Command(msg));
    }
    // Return the serve URL from status.
    match get_status(port).await? {
        TailscaleStatus::ServeActive { url } => Ok(url),
        _ => Ok(String::new()),
    }
}

/// Arguments for exposing one HTTP listener port over `tailscale serve` HTTPS.
/// The HTTPS port mirrors the listener port (each browser listener gets its
/// own serve rule so `https://<host>:<port>` can proxy it).
fn serve_port_args(port: u16) -> Vec<String> {
    vec![
        "serve".to_string(),
        "--bg".to_string(),
        "--yes".to_string(),
        format!("--https={port}"),
        format!("http://127.0.0.1:{port}"),
    ]
}

/// Arguments for removing one port's `tailscale serve` rule (leaves other
/// ports' rules untouched, unlike `serve reset`).
fn unexpose_port_args(port: u16) -> Vec<String> {
    vec![
        "serve".to_string(),
        format!("--https={port}"),
        "off".to_string(),
    ]
}

fn run_tailscale_sync(args: &[String]) -> TailscaleResult<()> {
    let l = locate::locate();
    let mut cmd = match &l {
        Located::OnPath => std::process::Command::new("tailscale"),
        Located::OffPath(p) => std::process::Command::new(p),
        Located::Missing => return Err(TailscaleError::NotInstalled),
    };
    cmd.env("TAILSCALE_BE_CLI", "1");
    cmd.args(args);
    let output = cmd.output().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            TailscaleError::NotInstalled
        } else {
            TailscaleError::Io(e)
        }
    })?;
    if !output.status.success() {
        let msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(TailscaleError::Command(msg));
    }
    Ok(())
}

/// `vst-browser`'s per-port exposure seam, backed by the sync CLI helpers.
#[derive(Clone, Copy, Debug, Default)]
pub struct TailscaleServePorts;

impl vst_browser::TailscalePortPort for TailscaleServePorts {
    fn expose(&self, port: u16) -> Result<(), String> {
        run_tailscale_sync(&serve_port_args(port)).map_err(|e| e.to_string())
    }

    fn unexpose(&self, port: u16) -> Result<(), String> {
        run_tailscale_sync(&unexpose_port_args(port)).map_err(|e| e.to_string())
    }
}

/// Disable Tailscale HTTPS serve for the given port.
pub async fn disable_serve(_port: u16) -> TailscaleResult<()> {
    // `tailscale serve reset` clears all serve config; simpler and version-stable
    // vs the old `serve https --remove <port>` which was removed in v1.60+.
    let output = run_tailscale(&["serve", "reset"]).await?;
    if !output.status.success() {
        let msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(TailscaleError::Command(msg));
    }
    Ok(())
}

#[cfg(test)]
mod command_tests {
    use super::*;

    #[test]
    fn per_port_args_target_one_listener_and_leave_others_alone() {
        assert_eq!(
            serve_port_args(8123),
            vec![
                "serve",
                "--bg",
                "--yes",
                "--https=8123",
                "http://127.0.0.1:8123"
            ]
        );
        assert_eq!(
            unexpose_port_args(8123),
            vec!["serve", "--https=8123", "off"]
        );
        assert!(!unexpose_port_args(8123).iter().any(|a| a == "reset"));
    }

    #[test]
    fn sets_be_cli_env_and_maps_missing() {
        for l in [Located::OnPath, Located::OffPath("/x/Tailscale".into())] {
            let cmd = command_for(&l).unwrap();
            let envs: Vec<_> = cmd.as_std().get_envs().collect();
            assert!(envs
                .iter()
                .any(|(k, v)| *k == "TAILSCALE_BE_CLI" && *v == Some("1".as_ref())));
        }
        assert!(matches!(
            command_for(&Located::Missing),
            Err(TailscaleError::NotInstalled)
        ));
    }
}
