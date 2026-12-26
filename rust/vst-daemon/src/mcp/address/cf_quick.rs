//! Cloudflare quick tunnel: a new address on every start.

use std::ffi::OsString;
use std::path::Path;

use vst_types::rest::mcp::McpProblemCode;

use super::{cf_named, Fault};

/// Failed starts in a row before the card says the tunnel stopped. It keeps
/// being restarted after that.
pub const TRIES_BEFORE_DOWN: u32 = 3;
const SUFFIX: &str = ".trycloudflare.com";

/// `--url=<v>` is ONE argument, so the phone tunnel's orphan sweep (which
/// matches `http://127.0.0.1:<port>` as a whole argument) can never match ours.
pub fn args(config: &Path, pidfile: &Path, port: u16) -> Vec<OsString> {
    let mut args = cf_named::base_args(config, pidfile);
    args.push(format!("--url=http://127.0.0.1:{port}").into());
    args
}

/// The tunnel address in a `cloudflared` log line.
pub fn scrape_url(line: &str) -> Option<String> {
    line.match_indices("https://").find_map(|(at, scheme)| {
        let rest = &line[at + scheme.len()..];
        let end = rest
            .find(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit() || "-.".contains(c)))
            .unwrap_or(rest.len());
        let host = &rest[..end];
        let name = host.strip_suffix(SUFFIX)?;
        // `api.trycloudflare.com` shows up in request errors.
        (!name.is_empty() && name != "api" && !name.contains('.'))
            .then(|| format!("https://{host}"))
    })
}

pub fn stopped_fault() -> Fault {
    Fault::new(
        McpProblemCode::TunnelStopped,
        "The Cloudflare quick tunnel stopped.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrapes_the_tunnel_address_only() {
        assert_eq!(
            scrape_url("INF |  https://abc-def.trycloudflare.com   |").as_deref(),
            Some("https://abc-def.trycloudflare.com")
        );
        assert_eq!(
            scrape_url("ERR Post \"https://api.trycloudflare.com/tunnel\": timeout"),
            None
        );
    }
}
