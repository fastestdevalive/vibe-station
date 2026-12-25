use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::Method;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

use crate::daemon_url::{get_daemon_token, get_daemon_url};
use crate::output::die;

#[derive(Debug)]
pub enum DaemonResult<T> {
    Ok {
        status: u16,
        data: T,
    },
    Err {
        status: u16,
        error: String,
        code: Option<String>,
        /// The daemon's human `message`, when it sent one.
        message: Option<String>,
        conflict_with: Option<Value>,
    },
}

impl<T> DaemonResult<T> {
    pub fn is_ok(&self) -> bool {
        matches!(self, DaemonResult::Ok { .. })
    }

    pub fn status(&self) -> u16 {
        match self {
            DaemonResult::Ok { status, .. } | DaemonResult::Err { status, .. } => *status,
        }
    }
}

/// The daemon nests all REST routes under `/api` (see
/// `vst-daemon/src/server.rs`'s `.nest("/api", api)`); only `/health`,
/// `/mobile-auth` and `/ws` live at root. Every CLI call path is written
/// root-relative (e.g. `"/sessions"`), so this is the single place that
/// adds the `/api` prefix before the request goes out. Do NOT add `/api`
/// at individual call sites — it belongs here, once, so the routing
/// convention can't drift out of sync again.
pub(crate) fn api_path(path: &str) -> String {
    // `/continue` (cli-daemon-unification Part 02) is also a root route on
    // the daemon, but deliberately absent here: the CLI never calls it
    // directly over HTTP — it only opens the URL in a browser (`vst`
    // constructs the URL string, the OS shell/browser makes the actual
    // request) — so this CLI-request-path helper has nothing to route for it.
    const ROOT_PATHS: &[&str] = &["/health", "/mobile-auth", "/ws"];
    if path.starts_with("/api/")
        || ROOT_PATHS
            .iter()
            .any(|p| path == *p || path.starts_with(&format!("{p}?")))
    {
        path.to_string()
    } else if let Some(rest) = path.strip_prefix('/') {
        format!("/api/{rest}")
    } else {
        format!("/api/{path}")
    }
}

pub async fn daemon_request_with_base<T: DeserializeOwned, B: Serialize>(
    base_url: &str,
    token: Option<&str>,
    method: Method,
    path: &str,
    body: Option<&B>,
) -> anyhow::Result<DaemonResult<T>> {
    let client = reqwest::Client::new();
    let mut headers = request_headers(token);
    if body.is_some() {
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    }

    let full_url = format!("{base_url}{}", api_path(path));
    let mut req = client.request(method, &full_url).headers(headers);

    if let Some(b) = body {
        req = req.json(b);
    }

    let response = send(req).await?;

    let status = response.status().as_u16();

    if (200..300).contains(&status) {
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let text = response.text().await.unwrap_or_default();
        // A 2xx with an empty body (e.g. 204 No Content) has no JSON to parse
        // at all — treat it the same as an explicit `null`, same as before.
        let parse_target: &str = if text.trim().is_empty() {
            "null"
        } else {
            &text
        };
        let data: T = serde_json::from_str(parse_target).map_err(|err| {
            let snippet: String = text.chars().take(200).collect();
            anyhow::anyhow!(
                "daemon response for {full_url} was not valid JSON for the expected shape \
                 (status {status}, content-type {content_type:?}): {err}\nbody: {snippet}"
            )
        })?;
        Ok(DaemonResult::Ok { status, data })
    } else {
        Ok(failure(status, response).await)
    }
}

/// The token and, inside a vst agent, the session the call comes from.
fn request_headers(token: Option<&str>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    if let Some(tok) = token {
        if let Ok(val) = HeaderValue::from_str(&format!("Bearer {tok}")) {
            headers.insert(AUTHORIZATION, val);
        }
    }
    if let Some(sid) = crate::env::get_vst_session() {
        let trimmed = sid.trim();
        if !trimmed.is_empty() {
            if let Ok(val) = HeaderValue::from_str(trimmed) {
                headers.insert("x-vst-session", val);
            }
        }
    }
    headers
}

/// Sends, ending the program when there is no daemon to talk to.
async fn send(req: reqwest::RequestBuilder) -> anyhow::Result<reqwest::Response> {
    match req.send().await {
        Ok(resp) => Ok(resp),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("ECONNREFUSED") || msg.contains("connect") || err.is_connect() {
                die(
                    "Daemon is not running. Open the vibe-station app to start it.",
                    Some(4),
                );
            }
            Err(err.into())
        }
    }
}

/// An error answer's parts.
async fn failure<T>(status: u16, response: reqwest::Response) -> DaemonResult<T> {
    let text = response.text().await.unwrap_or_default();
    let val: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let text_of = |key: &str| val.get(key).and_then(|v| v.as_str()).map(str::to_string);
    DaemonResult::Err {
        status,
        error: text_of("error").unwrap_or_else(|| format!("HTTP {status}")),
        code: text_of("code"),
        message: text_of("message"),
        conflict_with: val.get("conflictWith").cloned(),
    }
}

/// `GET` of a file such as a screenshot.
pub async fn daemon_get_bytes(path: &str) -> anyhow::Result<DaemonResult<Vec<u8>>> {
    let Some(base) = get_daemon_url() else {
        die(
            "Daemon is not running. Open the vibe-station app to start it.",
            Some(4),
        );
    };
    let headers = request_headers(get_daemon_token().as_deref());
    let url = format!("{base}{}", api_path(path));
    let response = send(reqwest::Client::new().get(url).headers(headers)).await?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        return Ok(failure(status, response).await);
    }
    let data = response.bytes().await?.to_vec();
    Ok(DaemonResult::Ok { status, data })
}

/// Result of a non-fatal route probe (see `probe_route`).
#[derive(Debug)]
pub enum RouteProbe {
    /// The route answered with a JSON body (any status except an old-daemon 404).
    Json { status: u16, body: Value },
    /// Daemon is up but doesn't know the route: 404, or a 2xx that isn't JSON
    /// (the SPA fallback serves `index.html` with 200).
    OldDaemon,
    /// Transport failure (refused, timeout, ...).
    Unreachable,
}

/// Raw request that never `die()`s: classifies the outcome instead. The path
/// goes through `api_path`, like every other CLI request.
pub async fn probe_route(
    base: &str,
    token: Option<&str>,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> RouteProbe {
    let mut req = reqwest::Client::new()
        .request(method, format!("{base}{}", api_path(path)))
        .timeout(std::time::Duration::from_secs(20));
    if let Some(tok) = token {
        req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(b) = body {
        req = req.json(b);
    }
    let Ok(resp) = req.send().await else {
        return RouteProbe::Unreachable;
    };
    let status = resp.status().as_u16();
    if status == 404 {
        return RouteProbe::OldDaemon;
    }
    let is_json = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("application/json"));
    if (200..300).contains(&status) && !is_json {
        return RouteProbe::OldDaemon;
    }
    let text = resp.text().await.unwrap_or_default();
    let body = serde_json::from_str(&text).unwrap_or(Value::Null);
    RouteProbe::Json { status, body }
}

/// `GET {base}/health` (root route, no auth) parsed leniently.
pub async fn fetch_health(base: &str) -> Result<vst_types::rest::health::Health, String> {
    let resp = reqwest::Client::new()
        .get(format!("{base}{}", api_path("/health")))
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("health returned {}", resp.status()));
    }
    resp.json().await.map_err(|e| e.to_string())
}

pub async fn daemon_request<T: DeserializeOwned, B: Serialize>(
    method: Method,
    path: &str,
    body: Option<&B>,
) -> anyhow::Result<DaemonResult<T>> {
    let url = match get_daemon_url() {
        Some(u) => u,
        None => die(
            "Daemon is not running. Open the vibe-station app to start it.",
            Some(4),
        ),
    };
    let token = get_daemon_token();
    daemon_request_with_base(&url, token.as_deref(), method, path, body).await
}

pub async fn daemon_get<T: DeserializeOwned>(path: &str) -> anyhow::Result<DaemonResult<T>> {
    daemon_request::<T, ()>(Method::GET, path, None).await
}

pub async fn daemon_post<T: DeserializeOwned, B: Serialize>(
    path: &str,
    body: Option<&B>,
) -> anyhow::Result<DaemonResult<T>> {
    daemon_request::<T, B>(Method::POST, path, body).await
}

pub async fn daemon_put<T: DeserializeOwned, B: Serialize>(
    path: &str,
    body: Option<&B>,
) -> anyhow::Result<DaemonResult<T>> {
    daemon_request::<T, B>(Method::PUT, path, body).await
}

pub async fn daemon_patch<T: DeserializeOwned, B: Serialize>(
    path: &str,
    body: Option<&B>,
) -> anyhow::Result<DaemonResult<T>> {
    daemon_request::<T, B>(Method::PATCH, path, body).await
}

pub async fn daemon_delete<T: DeserializeOwned>(path: &str) -> anyhow::Result<DaemonResult<T>> {
    daemon_request::<T, ()>(Method::DELETE, path, None).await
}

#[cfg(test)]
mod tests {
    use super::{api_path, probe_route, RouteProbe};
    use axum::{http::header, routing::get, Router};
    use reqwest::Method;

    async fn serve(app: Router) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn probe_route_classifies_outcomes() {
        let app = Router::new()
            .route(
                "/api/html",
                get(|| async { ([(header::CONTENT_TYPE, "text/html")], "<html/>") }),
            )
            .route(
                "/api/json",
                get(|| async { ([(header::CONTENT_TYPE, "application/json")], "{\"a\":1}") }),
            );
        let base = serve(app).await;
        assert!(matches!(
            probe_route(&base, None, Method::GET, "/missing", None).await,
            RouteProbe::OldDaemon
        ));
        assert!(matches!(
            probe_route(&base, None, Method::GET, "/html", None).await,
            RouteProbe::OldDaemon
        ));
        match probe_route(&base, None, Method::GET, "/json", None).await {
            RouteProbe::Json { status: 200, body } => assert_eq!(body["a"], 1),
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(
            probe_route("http://127.0.0.1:1", None, Method::GET, "/json", None).await,
            RouteProbe::Unreachable
        ));
    }

    #[test]
    fn prefixes_rest_paths_with_api() {
        assert_eq!(api_path("/sessions"), "/api/sessions");
        assert_eq!(
            api_path("/worktrees?project=p1"),
            "/api/worktrees?project=p1"
        );
        assert_eq!(api_path("/sessions/abc/rename"), "/api/sessions/abc/rename");
        assert_eq!(api_path("/open"), "/api/open");
    }

    #[test]
    fn leaves_root_level_paths_alone() {
        assert_eq!(api_path("/health"), "/health");
        assert_eq!(api_path("/mobile-auth"), "/mobile-auth");
        assert_eq!(api_path("/ws"), "/ws");
    }

    #[test]
    fn is_idempotent_on_already_prefixed_paths() {
        assert_eq!(api_path("/api/sessions"), "/api/sessions");
    }
}
