//! Cloudflare with the user's own domain: a named tunnel run from a token.
//! The token lives only in a 0600 file and reaches `cloudflared` by path.

use std::ffi::OsString;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use vst_types::rest::mcp::McpProblemCode;

use super::Fault;

pub const TOKEN_FILE_ENV: &str = "TUNNEL_TOKEN_FILE";
/// The first `cloudflared` that reads `TUNNEL_TOKEN_FILE`.
const MIN_VERSION: (u32, u32, u32) = (2025, 4, 0);

pub fn token_path(dir: &Path) -> PathBuf {
    dir.join("cloudflare-token")
}

fn config_path(dir: &Path) -> PathBuf {
    dir.join("cloudflared.yml")
}

/// Create `dir` (0700) if needed.
pub fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

/// Replace the saved token; the file is 0600 from the moment it exists.
pub fn write_token(dir: &Path, token: &str) -> io::Result<()> {
    ensure_private_dir(dir)?;
    let temp = dir.join("cloudflare-token.tmp");
    match std::fs::remove_file(&temp) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?
        .write_all(token.as_bytes())?;
    std::fs::rename(temp, token_path(dir))
}

pub fn read_token(dir: &Path) -> Option<String> {
    let token = std::fs::read_to_string(token_path(dir)).ok()?;
    Some(token.trim().to_string()).filter(|t| !t.is_empty())
}

/// An empty config of our own, so the user's `~/.cloudflared/config.yml` never
/// applies.
pub fn write_empty_config(dir: &Path) -> io::Result<PathBuf> {
    ensure_private_dir(dir)?;
    let path = config_path(dir);
    std::fs::write(&path, "")?;
    Ok(path)
}

/// The arguments both tunnel kinds share.
pub fn base_args(config: &Path, pidfile: &Path) -> Vec<OsString> {
    vec![
        "tunnel".into(),
        "--no-autoupdate".into(),
        "--config".into(),
        config.into(),
        "--pidfile".into(),
        pidfile.into(),
    ]
}

pub fn args(config: &Path, pidfile: &Path) -> Vec<OsString> {
    let mut args = base_args(config, pidfile);
    args.push("run".into());
    args
}

/// The host name out of what was pasted, which may be the whole connector
/// address.
pub fn clean_hostname(input: &str) -> String {
    let name = input.trim().to_ascii_lowercase();
    let name = name.strip_prefix("https://").unwrap_or(&name);
    let name = name.trim_end_matches('/');
    let name = name.strip_suffix("/mcp").unwrap_or(name);
    name.to_string()
}

/// A bare DNS name: no scheme, port or path.
pub fn valid_hostname(name: &str) -> bool {
    name.len() <= 253
        && name.contains('.')
        && name.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
}

pub fn origin(hostname: &str) -> String {
    format!("https://{hostname}")
}

/// Whether `version` (`2025.4.0`) is too old. An unreadable one is let through.
pub fn outdated(version: &str) -> bool {
    let mut parts = version.split('.').map(|p| p.parse::<u32>().ok());
    match (parts.next(), parts.next(), parts.next()) {
        (Some(Some(a)), Some(Some(b)), Some(Some(c))) => (a, b, c) < MIN_VERSION,
        _ => false,
    }
}

/// `cloudflared` retries a bad token forever, so its log says it.
///
/// Only its own registration errors count: a line about a request (`dest=`)
/// carries a URL that anyone can choose.
pub fn token_rejected(line: &str) -> bool {
    const REGISTRATION: [&str; 3] = [
        "Register tunnel error",
        "Serve tunnel error",
        "Failed to serve tunnel connection",
    ];
    if line.contains("dest=") {
        return false;
    }
    line.contains("Provided Tunnel token is not valid.")
        || (line.contains("Unauthorized") && REGISTRATION.iter().any(|m| line.contains(m)))
}

pub fn rejected_fault() -> Fault {
    Fault::new(
        McpProblemCode::TokenRejected,
        "Cloudflare didn't accept the tunnel token.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pasted_address_becomes_a_host_name() {
        for input in [
            "mcp.a.com",
            " https://MCP.a.com/ ",
            "https://mcp.a.com/mcp/",
        ] {
            assert_eq!(clean_hostname(input), "mcp.a.com", "{input}");
        }
        assert!(!valid_hostname(&clean_hostname("https://a.com/other")));
    }

    #[test]
    fn rejected_tokens_and_old_versions_are_recognised() {
        assert!(token_rejected(
            "2025-01-01T00:00:00Z ERR Register tunnel error from server side error=\"Unauthorized: Invalid tunnel secret\""
        ));
        assert!(token_rejected("Provided Tunnel token is not valid."));
        assert!(!token_rejected("INF Registered tunnel connection"));
        // A stranger's request URL must not stop the tunnel.
        for line in [
            "ERR Request failed error=\"context canceled\" connIndex=0 dest=https://mcp.a.com/Unauthorized",
            "ERR Request failed dest=https://mcp.a.com/?q=Register+tunnel+error+Unauthorized",
            "ERR Unauthorized",
        ] {
            assert!(!token_rejected(line), "{line}");
        }
        assert!(outdated("2025.1.0"));
        assert!(!outdated("2025.4.0"));
        assert!(!outdated("2026.10.7"));
    }

    #[test]
    fn hostnames_are_bare_dns_names() {
        assert!(valid_hostname("mcp.example.com"));
        for bad in [
            "https://a.com",
            "a.com/mcp",
            "a.com:443",
            "localhost",
            "-a.com",
        ] {
            assert!(!valid_hostname(bad), "{bad}");
        }
    }
}
