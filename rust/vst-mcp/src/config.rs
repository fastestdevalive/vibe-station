//! The public HTTP surface: the route table, limits, shared state, and the
//! checks and headers every response goes through.

use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use vst_types::mcp_internal::{MetaResponse, INSTANCE_HEADER};

use crate::daemon_client::{DaemonClient, DaemonError};
use crate::mcp_handler::McpEndpoint;
use crate::ratelimit::{Bucket, RateLimiter};
use crate::{authorize_page, mcp_handler, oauth_http, ServeConfig};

pub(crate) const MCP_BODY_LIMIT: usize = 256 * 1024;
pub(crate) const BODY_LIMIT: usize = 64 * 1024;
/// A client that trickles its body is cut off after this long.
const BODY_TIMEOUT: Duration = Duration::from_secs(30);

/// Origins a browser may send to `/mcp`, besides our own and loopback. The same
/// apps are "known" in the daemon's `redirect_host` (`mcp/oauth.rs`).
const FIXED_ORIGINS: [&str; 3] = [
    "https://claude.ai",
    "https://claude.com",
    "https://gemini.google.com",
];

pub(crate) struct App {
    pub daemon: DaemonClient,
    pub limits: Limits,
    pub mcp: McpEndpoint,
    client_ip_header: Option<HeaderName>,
    /// The install id; it never changes, so the first answer is kept. Nothing
    /// else from the daemon is cached.
    instance: OnceLock<HeaderValue>,
}

pub(crate) struct Limits {
    pub register: RateLimiter,
    pub authorize: RateLimiter,
    /// Guesses at the connect code.
    pub code: RateLimiter,
    pub token: RateLimiter,
    pub failed_auth: RateLimiter,
}

impl App {
    fn new(cfg: ServeConfig) -> Self {
        let client_ip_header = cfg
            .client_ip_header
            .as_deref()
            .and_then(|name| HeaderName::from_bytes(name.as_bytes()).ok());
        let daemon = DaemonClient::new(&cfg.daemon_url, cfg.secret);
        Self {
            mcp: mcp_handler::endpoint(daemon.clone()),
            daemon,
            limits: Limits {
                register: RateLimiter::new(Bucket::per_minute(5, 30)),
                authorize: RateLimiter::new(Bucket::per_minute(5, 30)),
                code: RateLimiter::new(Bucket::per_minute(10, 30)),
                token: RateLimiter::new(Bucket::per_minute(30, 120)),
                failed_auth: RateLimiter::new(Bucket::per_minute(20, 100)),
            },
            client_ip_header,
            instance: OnceLock::new(),
        }
    }

    pub async fn meta(&self) -> Result<MetaResponse, DaemonError> {
        let meta = self.daemon.meta().await?;
        if let Ok(value) = HeaderValue::from_str(&meta.instance_id) {
            // Already set by an earlier request: same value.
            let _ = self.instance.set(value);
        }
        Ok(meta)
    }

    /// `https://host[:port]` as the daemon configured it, never from `Host`.
    /// `None` when the daemon is down or has no address yet.
    pub async fn public_origin(&self) -> Option<String> {
        self.meta()
            .await
            .ok()?
            .public_origin
            .filter(|origin| is_header_safe(origin))
    }

    /// The address used for rate limits.
    pub fn client_ip(&self, headers: &HeaderMap, peer: Option<SocketAddr>) -> String {
        if let Some(name) = &self.client_ip_header {
            let mut values = headers.get_all(name).iter();
            if let (Some(value), None) = (values.next(), values.next()) {
                if let Some(ip) = value
                    .to_str()
                    .ok()
                    .and_then(|v| v.trim().parse::<std::net::IpAddr>().ok())
                {
                    return ip.to_string();
                }
            }
        }
        peer.map_or_else(|| "unknown".to_string(), |p| p.ip().to_string())
    }
}

/// Visible ASCII without quotes or backslashes: safe inside a quoted header value.
fn is_header_safe(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_graphic() && b != b'"' && b != b'\\')
}

pub(crate) fn build_router(cfg: ServeConfig) -> Router {
    Router::new()
        .fallback(dispatch)
        .with_state(Arc::new(App::new(cfg)))
}

async fn dispatch(State(app): State<Arc<App>>, request: Request) -> Response {
    let path = request.uri().path().to_string();
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    let response = route(&app, &path, peer, request).await;
    finish(&app, &path, response).await
}

/// The complete list of public routes. Deny by default: an unlisted path, or a
/// listed one with another method (HEAD included, which must not create a
/// sign-in request), is a 404.
async fn route(app: &App, path: &str, peer: Option<SocketAddr>, request: Request) -> Response {
    let get = request.method() == Method::GET;
    let post = request.method() == Method::POST;
    match path {
        "/mcp" => mcp_handler::handle(app, peer, request).await,
        "/.well-known/oauth-protected-resource" | "/.well-known/oauth-protected-resource/mcp"
            if get =>
        {
            oauth_http::protected_resource(app).await
        }
        "/.well-known/oauth-authorization-server" if get => {
            oauth_http::authorization_server(app).await
        }
        "/register" if post => oauth_http::register(app, peer, request).await,
        "/token" if post => oauth_http::token(app, peer, request).await,
        "/authorize" if get => authorize_page::authorize(app, peer, request).await,
        "/authorize/code" if post => authorize_page::submit_code(app, peer, request).await,
        "/authorize.js" if get => authorize_page::script(),
        "/authorize.css" if get => authorize_page::stylesheet(),
        _ => not_found(),
    }
}

fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

/// Headers added to every response.
async fn finish(app: &App, path: &str, mut response: Response) -> Response {
    if app.instance.get().is_none() {
        // A failure only means the header is missing until the daemon answers.
        let _ = app.meta().await;
    }
    let headers = response.headers_mut();
    if let Some(instance) = app.instance.get() {
        headers.insert(HeaderName::from_static(INSTANCE_HEADER), instance.clone());
    }
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if path.starts_with("/authorize") || path == "/token" || path == "/register" {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
    }
    if path.starts_with("/authorize") {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(authorize_page::CSP),
        );
    }
    response
}

/// Read a request body with a size cap and a deadline.
pub(crate) async fn read_body(body: Body, limit: usize) -> Result<Bytes, StatusCode> {
    match tokio::time::timeout(BODY_TIMEOUT, axum::body::to_bytes(body, limit)).await {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(_)) => Err(StatusCode::PAYLOAD_TOO_LARGE),
        Err(_) => Err(StatusCode::REQUEST_TIMEOUT),
    }
}

/// The one value of a header; `None` when absent, repeated or not ASCII.
pub(crate) fn single_header(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    let mut values = headers.get_all(name).iter();
    match (values.next(), values.next()) {
        (Some(value), None) => value.to_str().ok(),
        _ => None,
    }
}

/// Whether the media type of `Content-Type` is `essence`.
pub(crate) fn has_content_type(headers: &HeaderMap, essence: &str) -> bool {
    single_header(headers, header::CONTENT_TYPE).is_some_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|v| v.trim().eq_ignore_ascii_case(essence))
    })
}

/// The `Origin` check of `/mcp`. A request without `Origin` is not from a
/// browser page and passes; the token check still applies.
pub(crate) async fn origin_allowed(app: &App, headers: &HeaderMap) -> bool {
    if !headers.contains_key(header::ORIGIN) {
        return true;
    }
    let Some(origin) = single_header(headers, header::ORIGIN) else {
        return false;
    };
    FIXED_ORIGINS.contains(&origin)
        || is_loopback_origin(origin)
        || is_public_origin(app, origin).await
}

/// The `Origin` check of the sign-in form: only the page we serve may post. A
/// request without `Origin` is not from a browser page and passes.
pub(crate) async fn own_origin(app: &App, headers: &HeaderMap) -> bool {
    if !headers.contains_key(header::ORIGIN) {
        return true;
    }
    match single_header(headers, header::ORIGIN) {
        Some(origin) => is_public_origin(app, origin).await,
        None => false,
    }
}

async fn is_public_origin(app: &App, origin: &str) -> bool {
    app.public_origin()
        .await
        .is_some_and(|own| own.eq_ignore_ascii_case(origin))
}

fn is_loopback_origin(origin: &str) -> bool {
    ["http://localhost", "http://127.0.0.1"]
        .iter()
        .any(|base| match origin.strip_prefix(base) {
            Some("") => true,
            Some(rest) => rest
                .strip_prefix(':')
                .is_some_and(|port| port.parse::<u16>().is_ok()),
            None => false,
        })
}

#[cfg(test)]
mod tests {
    use super::is_loopback_origin;

    #[test]
    fn loopback_origins_do_not_accept_lookalikes() {
        assert!(is_loopback_origin("http://localhost"));
        assert!(is_loopback_origin("http://127.0.0.1:5173"));
        for bad in [
            "http://localhost.evil.example",
            "http://127.0.0.1.nip.io",
            "http://localhost:80@evil.example",
            "http://localhost:",
            "https://localhost",
        ] {
            assert!(!is_loopback_origin(bad), "{bad}");
        }
    }
}
