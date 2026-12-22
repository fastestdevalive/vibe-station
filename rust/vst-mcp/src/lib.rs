#![forbid(unsafe_code)]

//! `vst-mcp`: the public MCP endpoint and OAuth front, run as
//! `<boot_exe> mcp-serve --marker <vst_home>/mcp` and supervised by the daemon.
//! It serves `/mcp`, OAuth and metadata only, and forwards every decision to the
//! daemon (see `vst_types::mcp_internal`).
//!
//! This is the only code strangers on the internet can reach: every input is
//! hostile, every route is listed in one `match` (`config::route`), and anything
//! not listed is a 404.

mod authorize_page;
mod config;
mod daemon_client;
mod mcp_handler;
mod oauth_http;
mod ratelimit;
mod serve;
pub mod tools;

use vst_types::mcp_internal::Secret;

pub use serve::run_serve;

/// What the HTTP surface needs to reach the daemon.
#[derive(Clone, Debug)]
pub struct ServeConfig {
    /// `http://127.0.0.1:<daemon port>`, no path.
    pub daemon_url: String,
    pub secret: Secret,
    /// Header naming the real client address; `None` = use the peer address.
    pub client_ip_header: Option<String>,
}

/// The complete public router (also used by tests). Serve it with
/// `into_make_service_with_connect_info::<SocketAddr>()` so rate limits see the
/// peer address.
pub fn router(cfg: ServeConfig) -> axum::Router {
    config::build_router(cfg)
}
