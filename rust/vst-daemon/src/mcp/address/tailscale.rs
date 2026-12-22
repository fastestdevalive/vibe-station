//! The `vst-tsnet` helper: its own tailnet device with Funnel. Speaks
//! `tsnet-helper/PROTOCOL.md`; never runs the `tailscale` CLI.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use vst_types::rest::mcp::McpProblemCode;

use super::Fault;

const BIN_ENV: &str = "VST_TSNET_BIN";
const BIN_NAME: &str = "vst-tsnet";

pub const LOGIN_COMMAND: &str = r#"{"cmd":"login"}"#;
pub const STOP_COMMAND: &str = r#"{"cmd":"stop"}"#;

/// `VST_TSNET_BIN`, else `vst-tsnet` beside the daemon executable.
pub fn find_binary() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(Path::to_path_buf));
    resolve_binary(std::env::var(BIN_ENV).ok().as_deref(), exe_dir.as_deref())
}

fn resolve_binary(env: Option<&str>, exe_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = env.map(str::trim).filter(|p| !p.is_empty()) {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Some(path);
        }
    }
    let beside = exe_dir?.join(BIN_NAME);
    beside.is_file().then_some(beside)
}

pub fn start_command(device_name: &str, port: u16) -> String {
    serde_json::json!({
        "cmd": "start",
        "hostname": device_name,
        "target": format!("127.0.0.1:{port}"),
    })
    .to_string()
}

/// `<host>-mcp`: the first label of the host name, `[a-z0-9-]`, at most 63.
pub fn device_name(host: &str) -> String {
    let label: String = host
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .take(59)
        .collect();
    let label = label.trim_matches('-');
    let label = if label.is_empty() {
        "vibe-station"
    } else {
        label
    };
    format!("{label}-mcp")
}

/// One stdout line of the helper.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HelperEvent {
    State {
        state: String,
    },
    NeedsLogin {
        url: String,
        #[serde(default)]
        expired: bool,
    },
    Running {
        #[serde(rename = "dnsName")]
        dns_name: String,
    },
    Error {
        code: String,
        #[serde(default)]
        message: String,
        #[serde(rename = "adminUrl")]
        admin_url: Option<String>,
    },
}

/// `None` for anything that is not a protocol line.
pub fn parse_line(line: &str) -> Option<HelperEvent> {
    serde_json::from_str(line).ok()
}

/// `https://<dnsName>`, if the name is a plain DNS name.
pub fn origin(dns_name: &str) -> Option<String> {
    let name = dns_name.trim_end_matches('.').to_ascii_lowercase();
    super::cf_named::valid_hostname(&name).then(|| format!("https://{name}"))
}

pub fn login_fault(expired: bool, signing_in: bool) -> Fault {
    if signing_in {
        Fault::new(
            McpProblemCode::SigningIn,
            "Finish signing in to Tailscale in your browser.",
        )
    } else if expired {
        Fault::new(
            McpProblemCode::SignedOut,
            "Tailscale signed this device out.",
        )
    } else {
        Fault::new(
            McpProblemCode::NeedsSignIn,
            "Sign in to Tailscale to get an address.",
        )
    }
}

pub fn error_fault(code: &str, message: String, admin_url: Option<String>) -> Fault {
    let code = match code {
        "funnel_not_allowed" => McpProblemCode::FunnelNotAllowed,
        "https_not_enabled" => McpProblemCode::HttpsNotEnabled,
        "needs_machine_auth" => McpProblemCode::NeedsMachineAuth,
        _ => McpProblemCode::Internal,
    };
    let message = if message.is_empty() {
        "The Tailscale helper failed.".to_string()
    } else {
        message
    };
    Fault {
        code,
        message,
        admin_url: admin_url.filter(|u| u.starts_with("https://")),
    }
}

pub fn missing_fault() -> Fault {
    Fault::new(
        McpProblemCode::HelperMissing,
        "The Tailscale helper is missing. Reinstall vibe-station.",
    )
}

#[cfg(test)]
mod tests {
    use vst_types::rest::mcp::McpState;

    use super::super::state_of;
    use super::*;

    #[test]
    fn protocol_testdata_maps_to_states() {
        let events = include_str!("../../../../../tsnet-helper/testdata/events.jsonl");
        let got: Vec<(McpState, Option<McpProblemCode>)> = events
            .lines()
            .map(|line| {
                let fault = match parse_line(line).expect(line) {
                    HelperEvent::State { .. } => return (McpState::Starting, None),
                    HelperEvent::Running { dns_name } => {
                        assert!(origin(&dns_name).is_some());
                        return (McpState::Starting, None);
                    }
                    HelperEvent::NeedsLogin { expired, .. } => login_fault(expired, false),
                    HelperEvent::Error {
                        code,
                        message,
                        admin_url,
                    } => error_fault(&code, message, admin_url),
                };
                (state_of(fault.code), Some(fault.code))
            })
            .collect();
        use McpProblemCode as C;
        use McpState as S;
        assert_eq!(
            got,
            [
                (S::Starting, None),
                (S::Setup, Some(C::NeedsSignIn)),
                (S::Starting, None),
                (S::Down, Some(C::SignedOut)),
                (S::Setup, Some(C::FunnelNotAllowed)),
                (S::Setup, Some(C::HttpsNotEnabled)),
                (S::Setup, Some(C::NeedsMachineAuth)),
                (S::Error, Some(C::Internal)),
                (S::Error, Some(C::Internal)),
            ]
        );
    }

    #[test]
    fn device_names_are_dns_labels() {
        assert_eq!(device_name("Studio_Mac.local"), "studio-mac-mcp");
        assert_eq!(device_name(""), "vibe-station-mcp");
        assert!(device_name(&"a".repeat(100)).len() <= 63);
    }
}
