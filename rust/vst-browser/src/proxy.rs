//! Loopback dev-server reverse proxy for the in-app browser.
//!
//! One listener per dev-server origin (`http://<client-host>:<port>/`):
//! - loopback targets only (`127.0.0.1` / `::1`, `localhost`), never the
//!   daemon's own port or another listener port (enforced by the registry);
//! - rewrites `Host` and (for the listener's own pages) `Origin` to the dev
//!   server, strips the `vst-session` and proxy auth cookies before forwarding;
//!   foreign-origin requests keep their `Origin` and get no jar cookies;
//! - tunnels WebSocket upgrades (Vite / Next HMR);
//! - drops `X-Frame-Options` and `frame-ancestors`, rewrites `Location`,
//!   injects `bridge.js`, adding a CSP nonce only when the policy needs it;
//! - keeps an in-memory per-target cookie jar;
//! - `GET /__vst_auth?token=<t>&next=<path>` exchanges the target token for an
//!   HttpOnly `vst_browser_auth_<port>` cookie for remote/mobile viewers.

use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::Role;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;
use vst_types::artifacts::ScopeKey;

use crate::conn::{spawn_listener, Activity, Lifetime, ListenerHandle, PortRange};
use crate::cookies::{auth_cookie_name, is_banned_cookie, CookieJar};
use crate::csp::rewrite_csp;
use crate::http_util::{constant_time_eq, percent_decode_query};
use crate::inject::{inject_bridge, wants_bridge, ParentOrigins};
use crate::CreateTargetError;

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type ProxyBody = UnsyncBoxBody<Bytes, BoxError>;

fn full_body(bytes: impl Into<Bytes>) -> ProxyBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn stream_body(body: Incoming) -> ProxyBody {
    body.map_err(|e| Box::new(e) as BoxError).boxed_unsync()
}

/// A validated loopback dev-server URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedDevUrl {
    pub authority: String,
    pub origin: String,
    pub port: u16,
    pub connect_addrs: Vec<SocketAddr>,
    pub initial_path: String,
    pub hint_key: String,
}

const PUBLIC_SITE: &str = "only http:// addresses on this machine (localhost, 127.0.0.1, [::1]) \
                           can be opened here. Open other sites in a normal browser";

/// Bound on the "is anything listening" connect.
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);

/// `host:port` of a dev URL whose server refuses connections; `None` when it
/// answers, is merely slow, or the URL is not a dev URL.
pub async fn unreachable_dev_server(url: &str) -> Option<String> {
    let parsed = parse_dev_url(url).ok()?;
    let connect = connect_any(&parsed.connect_addrs);
    match tokio::time::timeout(PROBE_TIMEOUT, connect).await {
        Ok(Err(_)) => Some(parsed.authority),
        _ => None,
    }
}

/// `url` with `localhost` in place of this machine's own network address, so
/// both reach one target and cookie jar. Only IPv4 literals count, never DNS
/// names; `own` is asked only for those. Anything else is returned unchanged.
pub fn own_address_as_localhost(url: &str, own: impl FnOnce() -> Vec<Ipv4Addr>) -> String {
    let unchanged = || url.to_string();
    let trimmed = url.trim();
    let Some(scheme_end) = trimmed.find("://").map(|i| i + 3) else {
        return unchanged();
    };
    let (scheme, rest) = trimmed.split_at(scheme_end);
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let host_end = rest[..authority_end].find(':').unwrap_or(authority_end);
    match rest[..host_end].parse::<Ipv4Addr>() {
        Ok(ip) if !ip.is_loopback() && own().contains(&ip) => {
            format!("{scheme}localhost{}", &rest[host_end..])
        }
        _ => unchanged(),
    }
}

/// Parse a dev-server URL, accepting only loopback HTTP origins.
pub(crate) fn parse_dev_url(raw: &str) -> Result<ParsedDevUrl, CreateTargetError> {
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("http://") else {
        let https = trimmed.strip_prefix("https://").filter(|rest| {
            let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
            host_is_loopback(&authority.to_ascii_lowercase())
        });
        return Err(CreateTargetError::InvalidTarget(match https {
            Some(rest) => format!("https is not supported here. Use http://{rest} instead"),
            None => PUBLIC_SITE.into(),
        }));
    };
    let (authority, path_part) = match rest.find(['/', '?', '#']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(CreateTargetError::InvalidTarget(
            "malformed dev URL authority".into(),
        ));
    }
    let (host, port) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some(end) = after_bracket.find(']') else {
            return Err(CreateTargetError::InvalidTarget(
                "malformed IPv6 host".into(),
            ));
        };
        let host = &after_bracket[..end];
        let tail = &after_bracket[end + 1..];
        let port = if tail.is_empty() {
            80
        } else if let Some(p) = tail.strip_prefix(':') {
            p.parse::<u16>()
                .map_err(|_| CreateTargetError::InvalidTarget("invalid port".into()))?
        } else {
            return Err(CreateTargetError::InvalidTarget(
                "malformed URL authority".into(),
            ));
        };
        (host.to_string(), port)
    } else if authority.matches(':').count() == 1 {
        let (h, p) = authority.split_once(':').unwrap();
        let port = p
            .parse::<u16>()
            .map_err(|_| CreateTargetError::InvalidTarget("invalid port".into()))?;
        (h.to_string(), port)
    } else if authority == "::1" {
        ("::1".to_string(), 80)
    } else if authority.matches(':').count() > 1 {
        return Err(CreateTargetError::InvalidTarget(
            "IPv6 hosts must be bracketed".into(),
        ));
    } else {
        (authority.to_string(), 80)
    };
    if port == 0 {
        return Err(CreateTargetError::InvalidTarget(
            "port must be nonzero".into(),
        ));
    }
    let host_lc = host.to_ascii_lowercase();
    let ip: Vec<IpAddr> = match host_lc.as_str() {
        "localhost" => vec![
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ],
        "127.0.0.1" => vec![IpAddr::V4(Ipv4Addr::LOCALHOST)],
        "::1" => vec![IpAddr::V6(Ipv6Addr::LOCALHOST)],
        _ => return Err(CreateTargetError::InvalidTarget(PUBLIC_SITE.into())),
    };
    let connect_addrs: Vec<SocketAddr> =
        ip.into_iter().map(|ip| SocketAddr::new(ip, port)).collect();
    let host_header = if host_lc.contains(':') {
        format!("[{host_lc}]:{port}")
    } else {
        format!("{host_lc}:{port}")
    };
    let initial_path = if path_part.is_empty() {
        "/".to_string()
    } else if let Some(stripped) = path_part.strip_prefix('#') {
        format!("/#{stripped}")
    } else if path_part.starts_with('?') {
        format!("/{path_part}")
    } else {
        path_part.to_string()
    };
    Ok(ParsedDevUrl {
        authority: host_header.clone(),
        origin: format!("http://{host_header}"),
        port,
        connect_addrs,
        initial_path,
        hint_key: format!("dev:{host_lc}:{port}"),
    })
}

/// Shared state for one dev-proxy listener.
pub(crate) struct DevContext {
    pub target_id: String,
    pub token: String,
    pub scope: ScopeKey,
    pub client_host: String,
    pub path_prefix: String,
    pub initial_path: String,
    pub upstream_authority: String,
    pub upstream_origin: String,
    pub upstream_port: u16,
    pub connect_addrs: Vec<SocketAddr>,
    pub listener_port: AtomicU16,
    pub jar: CookieJar,
    pub allow_project: AtomicBool,
    /// Set when this listener's port was exposed through `tailscale serve`.
    pub tailscale_exposed: AtomicBool,
    pub parent_origins: ParentOrigins,
    pub activity: Arc<Activity>,
}

impl DevContext {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        target_id: String,
        token: String,
        scope: ScopeKey,
        client_host: String,
        parsed: &ParsedDevUrl,
        parent_origins: ParentOrigins,
        activity: Arc<Activity>,
    ) -> Self {
        Self {
            target_id,
            token,
            scope,
            client_host,
            path_prefix: "/".to_string(),
            initial_path: parsed.initial_path.clone(),
            upstream_authority: parsed.authority.clone(),
            upstream_origin: parsed.origin.clone(),
            upstream_port: parsed.port,
            connect_addrs: parsed.connect_addrs.clone(),
            listener_port: AtomicU16::new(0),
            jar: CookieJar::default(),
            allow_project: AtomicBool::new(false),
            tailscale_exposed: AtomicBool::new(false),
            parent_origins,
            activity,
        }
    }
}

/// Bind and spawn a dev-proxy listener, reusing `preferred_port` when free.
pub(crate) async fn spawn_dev_listener(
    ctx: Arc<DevContext>,
    network: watch::Receiver<bool>,
    preferred_port: Option<u16>,
    range: Option<PortRange>,
) -> std::io::Result<ListenerHandle> {
    let serving = ctx.clone();
    let listener = spawn_listener(
        network,
        preferred_port,
        range,
        move |stream, peer, lifetime| serve_dev_connection(serving.clone(), stream, peer, lifetime),
    )
    .await?;
    ctx.listener_port.store(listener.port(), Ordering::SeqCst);
    Ok(listener)
}

async fn serve_dev_connection(
    ctx: Arc<DevContext>,
    stream: TcpStream,
    peer: SocketAddr,
    lifetime: Lifetime,
) {
    let io = TokioIo::new(stream);
    let upgraded = lifetime.clone();
    let service = service_fn(move |req: Request<Incoming>| {
        let ctx = ctx.clone();
        let upgraded = upgraded.clone();
        async move { Ok::<_, Infallible>(handle_request(ctx, req, peer, upgraded).await) }
    });
    lifetime
        .run(async {
            if let Err(e) = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, service)
                .with_upgrades()
                .await
            {
                tracing::debug!("[vst-browser] dev connection error: {e}");
            }
        })
        .await;
}

fn plain_response(status: StatusCode, message: &str) -> Response<ProxyBody> {
    let body = Bytes::from(message.to_owned());
    let mut resp = Response::new(full_body(body.clone()));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    resp.headers_mut().insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );
    resp.headers_mut().insert(
        hyper::header::CONTENT_LENGTH,
        HeaderValue::from_str(&body.len().to_string()).unwrap(),
    );
    resp
}

fn host_header(req: &Request<Incoming>) -> Option<String> {
    req.headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
}

fn host_is_loopback(host: &str) -> bool {
    let hostname = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else if host.matches(':').count() == 1 {
        host.split(':').next().unwrap_or("")
    } else {
        host
    };
    matches!(hostname, "127.0.0.1" | "localhost" | "::1")
}

fn parse_cookies(headers: &hyper::HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for value in headers.get_all(header::COOKIE) {
        let Ok(s) = value.to_str() else { continue };
        for pair in s.split(';') {
            let pair = pair.trim();
            if let Some((name, val)) = pair.split_once('=') {
                let name = name.trim();
                if name.is_empty() {
                    continue;
                }
                out.push((name.to_string(), val.trim().to_string()));
            }
        }
    }
    out
}

/// Headers a reverse proxy or tunnel adds: a loopback peer carrying one is
/// relaying a client that may be off this machine.
fn is_forwarded(headers: &hyper::HeaderMap) -> bool {
    headers.keys().any(|name| {
        let name = name.as_str();
        name.starts_with("x-forwarded-")
            || name.starts_with("tailscale-")
            || name == "forwarded"
            || name == "cf-connecting-ip"
            || name == "x-real-ip"
    })
}

/// Direct loopback requests need no token; everyone else, and everyone once the
/// port is exposed through Tailscale, needs the auth cookie.
fn authorized(
    token: &str,
    port: u16,
    exposed: bool,
    headers: &hyper::HeaderMap,
    peer: IpAddr,
) -> bool {
    let host_loopback = header_str(headers, header::HOST)
        .is_some_and(|h| host_is_loopback(&h.trim().to_ascii_lowercase()));
    if !exposed && peer.is_loopback() && host_loopback && !is_forwarded(headers) {
        return true;
    }
    let cookie = auth_cookie_name(port);
    parse_cookies(headers)
        .into_iter()
        .any(|(n, v)| n == cookie && constant_time_eq(v.as_bytes(), token.as_bytes()))
}

fn header_str(headers: &hyper::HeaderMap, name: impl header::AsHeaderName) -> Option<&str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// A request another site made the browser send. It gets nothing it would not
/// have had against the dev server directly: no `Origin` rewrite, no jar.
fn is_foreign(method: &Method, headers: &hyper::HeaderMap) -> bool {
    let navigation = header_str(headers, "sec-fetch-mode") == Some("navigate");
    if navigation && matches!(*method, Method::GET | Method::HEAD) {
        return false;
    }
    let other_origin = headers.get(header::ORIGIN).is_some_and(|origin| {
        let authority = origin.to_str().ok().and_then(|o| o.split_once("://"));
        let host = header_str(headers, header::HOST);
        !matches!((authority, host), (Some((_, a)), Some(h)) if a.eq_ignore_ascii_case(h))
    });
    let other_site = matches!(
        header_str(headers, "sec-fetch-site"),
        Some("cross-site" | "same-site")
    );
    other_origin || (other_site && !navigation)
}

/// WKWebView renders an inline-able attachment inside the frame; an opaque
/// type makes it download and leaves the page in place.
fn force_download(request: &hyper::HeaderMap, response: &mut hyper::HeaderMap) -> bool {
    let attachment = header_str(response, header::CONTENT_DISPOSITION)
        .is_some_and(|v| v.trim().to_ascii_lowercase().starts_with("attachment"));
    let navigation = header_str(request, "sec-fetch-mode").map_or(true, |m| m == "navigate");
    if attachment && navigation {
        response.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
    }
    attachment && navigation
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return percent_decode_query(v);
        }
    }
    None
}

fn sanitize_next(next: Option<String>) -> String {
    let Some(next) = next else {
        return "/".to_string();
    };
    if next.starts_with('/')
        && !next.starts_with("//")
        && !next.contains('\r')
        && !next.contains('\n')
        && !next.contains('\\')
    {
        next
    } else {
        "/".to_string()
    }
}

fn handle_auth(ctx: &DevContext, req: &Request<Incoming>) -> Response<ProxyBody> {
    let query = req.uri().query().unwrap_or("");
    let Some(token) = query_param(query, "token") else {
        return plain_response(StatusCode::UNAUTHORIZED, "Unauthorized");
    };
    if !constant_time_eq(token.as_bytes(), ctx.token.as_bytes()) {
        return plain_response(StatusCode::FORBIDDEN, "Forbidden");
    }
    let next = sanitize_next(query_param(query, "next"));
    let mut resp = plain_response(StatusCode::FOUND, "");
    if let Ok(loc) = HeaderValue::from_str(&next) {
        resp.headers_mut().insert(header::LOCATION, loc);
    }
    let cookie = format!(
        "{}={}; HttpOnly; SameSite=Lax; Path=/",
        auth_cookie_name(ctx.listener_port.load(Ordering::SeqCst)),
        ctx.token
    );
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, v);
    }
    resp
}

fn is_websocket_upgrade(req: &Request<Incoming>) -> bool {
    if req.method() != Method::GET {
        return false;
    }
    let upgrade = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let connection = req
        .headers()
        .get(header::CONNECTION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("upgrade"));
    upgrade || connection && upgrade
}

fn build_upstream_cookie(
    ctx: &DevContext,
    headers: &hyper::HeaderMap,
    request_path: &str,
    use_jar: bool,
) -> Option<HeaderValue> {
    let mut cookies: Vec<(String, String)> = parse_cookies(headers)
        .into_iter()
        .filter(|(n, _)| !is_banned_cookie(n))
        .collect();
    if use_jar {
        ctx.jar.merge_into(request_path, &mut cookies);
    }
    if cookies.is_empty() {
        return None;
    }
    let joined = cookies
        .into_iter()
        .map(|(n, v)| format!("{n}={v}"))
        .collect::<Vec<_>>()
        .join("; ");
    HeaderValue::from_str(&joined).ok()
}

fn rewrite_location(location: &str, ctx: &DevContext, proxy_origin: &str) -> String {
    let candidates = [
        ctx.upstream_origin.clone(),
        format!("http://localhost:{}", ctx.upstream_port),
        format!("http://127.0.0.1:{}", ctx.upstream_port),
        format!("http://[::1]:{}", ctx.upstream_port),
    ];
    for prefix in candidates {
        if let Some(rest) = location.strip_prefix(&prefix) {
            if rest.is_empty() || rest.starts_with('/') || rest.starts_with('?') {
                return format!("{proxy_origin}{rest}");
            }
        }
    }
    location.to_string()
}

pub(crate) async fn connect_any(addrs: &[SocketAddr]) -> std::io::Result<TcpStream> {
    let mut last_err = None;
    for addr in addrs {
        match TcpStream::connect(addr).await {
            Ok(s) => return Ok(s),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "no upstream address")
    }))
}

/// Handle one HTTP request against the dev proxy listener.
pub(crate) async fn handle_request(
    ctx: Arc<DevContext>,
    mut req: Request<Incoming>,
    peer: SocketAddr,
    lifetime: Lifetime,
) -> Response<ProxyBody> {
    let path = req.uri().path().to_string();
    if path == "/__vst_auth" {
        return handle_auth(&ctx, &req);
    }
    let exposed = ctx.tailscale_exposed.load(Ordering::SeqCst);
    let port = ctx.listener_port.load(Ordering::SeqCst);
    if !authorized(&ctx.token, port, exposed, req.headers(), peer.ip()) {
        return plain_response(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    ctx.activity.touch();
    let foreign = is_foreign(req.method(), req.headers());
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    if is_websocket_upgrade(&req) {
        if foreign {
            return plain_response(StatusCode::FORBIDDEN, "Forbidden");
        }
        return handle_websocket(&ctx, &mut req, &path_and_query, lifetime).await;
    }
    let incoming_host = host_header(&req)
        .unwrap_or_else(|| format!("127.0.0.1:{}", ctx.listener_port.load(Ordering::SeqCst)));
    let incoming_name = incoming_host.split(':').next().unwrap_or("");
    let scheme = crate::target_scheme(exposed, incoming_name);
    let proxy_origin = format!("{scheme}://{incoming_host}");
    let method = req.method().clone();
    let (parts, body) = req.into_parts();
    let Ok(collected) = body.collect().await else {
        return plain_response(StatusCode::BAD_REQUEST, "Could not read request body");
    };
    let body_bytes = collected.to_bytes();

    let mut headers = parts.headers.clone();
    if let Ok(v) = HeaderValue::from_str(&ctx.upstream_authority) {
        headers.insert(header::HOST, v);
    }
    if !foreign && headers.contains_key(header::ORIGIN) {
        if let Ok(v) = HeaderValue::from_str(&ctx.upstream_origin) {
            headers.insert(header::ORIGIN, v);
        }
    }
    headers.remove(header::ACCEPT_ENCODING);
    headers.insert(
        header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    headers.remove(header::CONNECTION);
    headers.remove(HeaderName::from_static("proxy-connection"));
    // Forwarded headers the dev server may rely on. `X-Forwarded-Host` is a
    // bare authority (`host[:port]`), never an origin with a scheme.
    if let Ok(v) = HeaderValue::from_str(&ctx.upstream_authority) {
        headers.insert(HeaderName::from_static("x-forwarded-host"), v);
    }
    headers.insert(
        HeaderName::from_static("x-forwarded-proto"),
        HeaderValue::from_static("http"),
    );
    match build_upstream_cookie(&ctx, &parts.headers, parts.uri.path(), !foreign) {
        Some(v) => {
            headers.insert(header::COOKIE, v);
        }
        None => {
            headers.remove(header::COOKIE);
        }
    }
    // Origin-form request line (direct connection to the dev server).
    let Ok(uri) = path_and_query.parse() else {
        return plain_response(StatusCode::BAD_GATEWAY, "Invalid upstream URL");
    };
    let mut up_req = Request::new(Full::new(body_bytes));
    *up_req.method_mut() = method.clone();
    *up_req.uri_mut() = uri;
    *up_req.headers_mut() = headers;

    let Ok(stream) = connect_any(&ctx.connect_addrs).await else {
        return plain_response(StatusCode::BAD_GATEWAY, "Dev server is not reachable");
    };
    let io = TokioIo::new(stream);
    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake::<_, Full<Bytes>>(io).await
    else {
        return plain_response(StatusCode::BAD_GATEWAY, "Upstream handshake failed");
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let up_resp = match sender.send_request(up_req).await {
        Ok(r) => r,
        Err(_) => return plain_response(StatusCode::BAD_GATEWAY, "Upstream request failed"),
    };

    let status = up_resp.status();
    let mut resp_headers = up_resp.headers().clone();
    let up_body = up_resp.into_body();
    // Cookie jar captures every Set-Cookie header of the listener's own pages.
    let set_cookies: Vec<HeaderValue> = resp_headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter(|v| {
            v.to_str()
                .is_ok_and(|s| !is_banned_cookie(s.split('=').next().unwrap_or("")))
        })
        .cloned()
        .collect();
    resp_headers.remove(header::SET_COOKIE);
    for value in set_cookies {
        if let Some(s) = value.to_str().ok().filter(|_| !foreign) {
            ctx.jar.apply_set_cookie(s);
        }
        resp_headers.append(header::SET_COOKIE, value);
    }
    resp_headers.remove(HeaderName::from_static("x-frame-options"));
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let mut used_nonce = false;
    for name in [
        HeaderName::from_static("content-security-policy"),
        HeaderName::from_static("content-security-policy-report-only"),
    ] {
        let values: Vec<String> = resp_headers
            .get_all(&name)
            .iter()
            .filter_map(|v| v.to_str().ok().map(str::to_string))
            .collect();
        if !values.is_empty() {
            resp_headers.remove(&name);
            for value in values {
                let rewritten = rewrite_csp(&value, &nonce);
                used_nonce |= rewritten.used_nonce;
                if let Some(v) = rewritten.value.and_then(|v| HeaderValue::from_str(&v).ok()) {
                    resp_headers.append(name.clone(), v);
                }
            }
        }
    }
    if let Some(loc) = resp_headers
        .get(header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(|l| rewrite_location(l, &ctx, &proxy_origin))
    {
        if let Ok(v) = HeaderValue::from_str(&loc) {
            resp_headers.insert(header::LOCATION, v);
        }
    }
    resp_headers.remove(header::TRANSFER_ENCODING);
    resp_headers.remove(header::CONNECTION);
    let download = force_download(&parts.headers, &mut resp_headers);
    // A body the upstream compressed anyway cannot be edited as text.
    let encoded = header_str(&resp_headers, header::CONTENT_ENCODING)
        .is_some_and(|e| !e.trim().eq_ignore_ascii_case("identity"));
    let is_html = resp_headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| {
            let ct = ct.to_ascii_lowercase();
            ct.starts_with("text/html") || ct.starts_with("application/xhtml+xml")
        });
    let document = wants_bridge(&parts.headers);
    if is_html && document && !download && !encoded && method != Method::HEAD {
        let Ok(collected) = up_body.collect().await else {
            return plain_response(StatusCode::BAD_GATEWAY, "Upstream response failed");
        };
        let body = inject_bridge(
            &collected.to_bytes(),
            // A new id per response: the parent tells page loads apart by it.
            &uuid::Uuid::new_v4().to_string(),
            &ctx.parent_origins.list(),
            Some(&ctx.upstream_origin),
            used_nonce.then_some(nonce.as_str()),
        );
        resp_headers.remove(header::CONTENT_LENGTH);
        resp_headers.remove(header::CONTENT_ENCODING);
        // A cached copy would be shown again under the same document id.
        resp_headers.remove(header::ETAG);
        resp_headers.remove(header::LAST_MODIFIED);
        resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Ok(v) = HeaderValue::from_str(&body.len().to_string()) {
            resp_headers.insert(header::CONTENT_LENGTH, v);
        }
        let mut resp = Response::new(full_body(body));
        *resp.status_mut() = status;
        *resp.headers_mut() = resp_headers;
        return resp;
    }
    let mut resp = Response::new(stream_body(up_body));
    *resp.status_mut() = status;
    *resp.headers_mut() = resp_headers;
    resp
}

async fn handle_websocket(
    ctx: &DevContext,
    req: &mut Request<Incoming>,
    path_and_query: &str,
    lifetime: Lifetime,
) -> Response<ProxyBody> {
    let Some(key) = req
        .headers()
        .get(HeaderName::from_static("sec-websocket-key"))
        .cloned()
    else {
        return plain_response(StatusCode::BAD_REQUEST, "Missing WebSocket key");
    };
    let protocols = req
        .headers()
        .get(HeaderName::from_static("sec-websocket-protocol"))
        .cloned();
    let cookie = build_upstream_cookie(ctx, req.headers(), req.uri().path(), true);
    let on_upgrade = hyper::upgrade::on(&mut *req);

    let ws_url = format!("ws://{}{}", ctx.upstream_authority, path_and_query);
    let Ok(mut up_req) = ws_url.as_str().into_client_request() else {
        return plain_response(StatusCode::BAD_GATEWAY, "Invalid WebSocket URL");
    };
    {
        let headers = up_req.headers_mut();
        if let Ok(v) =
            tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&ctx.upstream_authority)
        {
            headers.insert(header::HOST, v);
        }
        if let Ok(v) =
            tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&ctx.upstream_origin)
        {
            headers.insert(header::ORIGIN, v);
        }
        if let Some(v) = cookie {
            headers.insert(
                tokio_tungstenite::tungstenite::http::HeaderName::from_static("cookie"),
                tokio_tungstenite::tungstenite::http::HeaderValue::from_str(
                    v.to_str().unwrap_or(""),
                )
                .unwrap(),
            );
        }
        if let Some(p) = protocols.as_ref().and_then(|v| v.to_str().ok()) {
            if let Ok(v) = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(p) {
                headers.insert(
                    tokio_tungstenite::tungstenite::http::HeaderName::from_static(
                        "sec-websocket-protocol",
                    ),
                    v,
                );
            }
        }
    }
    let Ok((upstream_ws, up_resp)) = tokio_tungstenite::connect_async(up_req).await else {
        return plain_response(StatusCode::BAD_GATEWAY, "WebSocket upstream failed");
    };
    let accept = derive_accept_key(key.as_bytes());
    let mut resp = Response::new(full_body(Bytes::new()));
    *resp.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let mut headers = hyper::HeaderMap::new();
    if let Ok(v) = HeaderValue::from_str(&accept) {
        headers.insert(HeaderName::from_static("sec-websocket-accept"), v);
    }
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
    if let Some(proto) = up_resp
        .headers()
        .get(HeaderName::from_static("sec-websocket-protocol"))
    {
        headers.insert(
            HeaderName::from_static("sec-websocket-protocol"),
            proto.clone(),
        );
    }
    *resp.headers_mut() = headers;
    let socket = ctx.activity.socket();
    tokio::spawn(async move {
        let _socket = socket;
        lifetime
            .run(async move {
                let Ok(upgraded) = on_upgrade.await else {
                    return;
                };
                let server_io = TokioIo::new(upgraded);
                let server_ws =
                    WebSocketStream::from_raw_socket(server_io, Role::Server, None).await;
                bridge_ws(server_ws, upstream_ws).await;
            })
            .await;
    });
    resp
}

async fn bridge_ws<S1, S2>(server: WebSocketStream<S1>, upstream: WebSocketStream<S2>)
where
    S1: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    S2: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut server_tx, mut server_rx) = server.split();
    let (mut upstream_tx, mut upstream_rx) = upstream.split();
    let client_to_upstream = async {
        while let Some(Ok(msg)) = server_rx.next().await {
            let close = matches!(msg, Message::Close(_));
            if upstream_tx.send(msg).await.is_err() || close {
                break;
            }
        }
    };
    let upstream_to_client = async {
        while let Some(Ok(msg)) = upstream_rx.next().await {
            let close = matches!(msg, Message::Close(_));
            if server_tx.send(msg).await.is_err() || close {
                break;
            }
        }
    };
    tokio::select! {
        () = client_to_upstream => {}
        () = upstream_to_client => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_network_address_shares_the_localhost_target_and_foreign_ones_stay_refused() {
        let own = || vec![Ipv4Addr::new(192, 168, 1, 20)];
        let rewritten = own_address_as_localhost("http://192.168.1.20:5173/a?b=1", own);
        assert_eq!(rewritten, "http://localhost:5173/a?b=1");
        assert_eq!(
            parse_dev_url(&rewritten).unwrap().origin,
            parse_dev_url("http://localhost:5173").unwrap().origin
        );
        for foreign in ["http://192.168.1.21:5173", "http://my.host:5173"] {
            assert!(parse_dev_url(&own_address_as_localhost(foreign, own)).is_err());
        }
    }

    fn headers(pairs: &[(&'static str, &str)]) -> hyper::HeaderMap {
        pairs
            .iter()
            .map(|(n, v)| {
                (
                    HeaderName::from_static(n),
                    HeaderValue::from_str(v).expect("header value"),
                )
            })
            .collect()
    }

    #[test]
    fn a_forwarded_or_exposed_request_needs_the_cookie() {
        let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let plain = headers(&[("host", "localhost:5000")]);
        assert!(authorized("t", 5000, false, &plain, loopback));
        assert!(!authorized("t", 5000, true, &plain, loopback));
        for name in [
            "x-forwarded-for",
            "forwarded",
            "cf-connecting-ip",
            "tailscale-user-login",
            "x-real-ip",
        ] {
            let h = headers(&[("host", "localhost:5000"), (name, "100.64.0.1")]);
            assert!(!authorized("t", 5000, false, &h, loopback), "{name}");
        }
        let cookie = headers(&[("host", "box"), ("cookie", "vst_browser_auth_5000=t")]);
        assert!(authorized("t", 5000, true, &cookie, loopback));
        assert!(!authorized("t", 5001, true, &cookie, loopback));
    }

    #[test]
    fn attachment_navigations_become_downloads() {
        let disposition = [
            ("content-disposition", "attachment; filename=a.csv"),
            ("content-type", "text/csv"),
        ];
        let mut resp = headers(&disposition);
        assert!(!force_download(
            &headers(&[("sec-fetch-mode", "cors")]),
            &mut resp
        ));
        assert_eq!(resp[header::CONTENT_TYPE], "text/csv");
        assert!(force_download(&headers(&[]), &mut resp));
        assert_eq!(resp[header::CONTENT_TYPE], "application/octet-stream");
    }
}
