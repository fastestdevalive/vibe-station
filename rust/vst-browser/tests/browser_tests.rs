//! Integration tests for the `vst-browser` report listener.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use vst_browser::{
    BoxPageFuture, BrokerError, BrowserRegistry, CreateTargetError, PageFile, PageFileReader,
    PageGrant, PageReadError, PortRange,
};
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::browser::{
    AddTargetAssetsResponse, BrowserCommandKind, BrowserCommandRequest, BrowserCommandResult,
    BrowserCommandResultRequest,
};
use vst_types::ws::BrowserFocusUpdate;

struct FakeReader {
    files: HashMap<String, Vec<u8>>,
    denied: HashSet<String>,
    allow_project_only: HashSet<String>,
    /// Files that exist but are denied until granted through `add_page_assets`.
    unlisted: HashSet<String>,
    /// Relative asset paths granted via `add_page_assets`.
    assets: Mutex<HashSet<String>>,
}

impl FakeReader {
    fn new() -> Self {
        Self {
            files: HashMap::new(),
            denied: HashSet::new(),
            allow_project_only: HashSet::new(),
            unlisted: HashSet::new(),
            assets: Mutex::new(HashSet::new()),
        }
    }

    fn with_file(mut self, path: &str, bytes: &[u8]) -> Self {
        self.files.insert(path.to_string(), bytes.to_vec());
        self
    }

    fn with_unlisted_asset(mut self, path: &str, bytes: &[u8]) -> Self {
        self.files.insert(path.to_string(), bytes.to_vec());
        self.unlisted.insert(path.to_string());
        self
    }
}

/// The daemon's reader owns the served types; the fakes need only these.
fn mime_of(path: &str) -> Option<String> {
    let mime = match path.rsplit_once('.')?.1 {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "json" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        _ => return None,
    };
    Some(mime.to_string())
}

impl PageFileReader for FakeReader {
    fn open_page_file<'a>(
        &'a self,
        _scope: ScopeKey,
        _grant: PageGrant,
        rel_path: String,
        allow_project: bool,
    ) -> BoxPageFuture<'a, Result<PageFile, PageReadError>> {
        let result = if mime_of(&rel_path).is_none() {
            Err(PageReadError::Unsupported)
        } else if self.denied.contains(&rel_path) {
            Err(PageReadError::Denied)
        } else if rel_path == "missing.txt" {
            Err(PageReadError::NotFound)
        } else if self.allow_project_only.contains(&rel_path) && !allow_project {
            Err(PageReadError::Denied)
        } else if self.unlisted.contains(&rel_path)
            && !self.assets.lock().unwrap().contains(&rel_path)
        {
            Err(PageReadError::Denied)
        } else if let Some(bytes) = self.files.get(&rel_path) {
            Ok(PageFile {
                bytes: bytes.clone(),
                mime: mime_of(&rel_path).unwrap_or_default(),
                path: PathBuf::from("/tmp/fake").join(&rel_path),
            })
        } else {
            Err(PageReadError::Denied)
        };
        Box::pin(async move { result })
    }

    fn add_page_assets<'a>(
        &'a self,
        _scope: ScopeKey,
        grant: PageGrant,
        paths: Vec<String>,
    ) -> BoxPageFuture<'a, Result<AddTargetAssetsResponse, PageReadError>> {
        let parent = grant.document_path.parent().map(PathBuf::from);
        let mut assets = self.assets.lock().unwrap();
        let mut added = 0u64;
        let mut skipped = 0u64;
        for raw in paths {
            let rel = parent.as_ref().and_then(|p| {
                PathBuf::from(&raw)
                    .strip_prefix(p)
                    .ok()
                    .map(|r| r.to_string_lossy().replace('\\', "/"))
            });
            match rel {
                Some(rel) if !rel.is_empty() => {
                    assets.insert(rel);
                    added += 1;
                }
                _ => skipped += 1,
            }
        }
        let result = Ok(AddTargetAssetsResponse {
            added,
            skipped_denied: skipped,
        });
        Box::pin(async move { result })
    }
}

fn grant() -> PageGrant {
    PageGrant {
        document_rel_path: "report.html".to_string(),
        document_path: PathBuf::from("/tmp/fake/report.html"),
        scope_root: Some(PathBuf::from("/tmp/fake")),
        artifact_id: None,
    }
}

async fn make_registry(reader: FakeReader) -> (BrowserRegistry, watch::Sender<bool>) {
    let (tx, rx) = watch::channel(false);
    let registry = BrowserRegistry::new(rx, std::sync::Arc::new(reader));
    (registry, tx)
}

struct RawResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl RawResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

async fn http_get(port: u16, path: &str) -> RawResponse {
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    http_raw(port, &req).await
}

async fn http_raw(port: u16, req: &str) -> RawResponse {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("response headers");
    let head = String::from_utf8_lossy(&buf[..split]);
    let body = buf[split + 4..].to_vec();
    let mut lines = head.lines();
    let status_line = lines.next().unwrap();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let mut headers = HashMap::new();
    let mut set_cookies = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            if key == "set-cookie" {
                set_cookies.push(v.trim().to_string());
            }
            headers.insert(key, v.trim().to_string());
        }
    }
    if !set_cookies.is_empty() {
        headers.insert("set-cookie".into(), set_cookies.join("\n"));
    }
    RawResponse {
        status,
        headers,
        body,
    }
}

async fn read_http_request(stream: &mut TcpStream) -> (String, HashMap<String, String>) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 1024];
    loop {
        let n = stream.read(&mut tmp).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf).into_owned();
    let head = text.split("\r\n\r\n").next().unwrap_or("");
    let mut lines = head.lines();
    let first = lines.next().unwrap_or("").to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    (first, headers)
}

type Seen = (String, HashMap<String, String>);

#[derive(Clone)]
struct SeenRequests(Arc<Mutex<Vec<Seen>>>);

impl SeenRequests {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(Vec::new())))
    }
    fn last(&self) -> (String, HashMap<String, String>) {
        self.0.lock().unwrap().last().cloned().unwrap()
    }
}

/// Minimal upstream HTTP server for proxy tests. Returns its port.
async fn spawn_upstream(seen: SeenRequests) -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let seen = seen.clone();
            tokio::spawn(async move {
                let (first, headers) = read_http_request(&mut stream).await;
                let path = first.split_whitespace().nth(1).unwrap_or("/").to_string();
                seen.0.lock().unwrap().push((path.clone(), headers));
                let (status, extra, body) = if path == "/redirect" {
                    (
                        "302 Found",
                        format!("Location: http://127.0.0.1:{port}/next\r\n"),
                        String::new(),
                    )
                } else if path == "/next" {
                    (
                        "200 OK",
                        "Content-Type: text/plain\r\n".into(),
                        "next".into(),
                    )
                } else {
                    (
                        "200 OK",
                        "Content-Type: text/html; charset=utf-8\r\n\
                         X-Frame-Options: DENY\r\n\
                         Content-Security-Policy: default-src 'self'; frame-ancestors 'none'\r\n\
                         Set-Cookie: sid=jar-cookie; Path=/; HttpOnly\r\n"
                            .into(),
                        "<html><body><h1>Dev App</h1></body></html>".into(),
                    )
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    port
}

fn assert_security_headers(resp: &RawResponse) {
    assert_eq!(resp.header("referrer-policy"), Some("same-origin"));
    assert_eq!(resp.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(resp.header("cache-control"), Some("no-store"));
}

#[tokio::test]
async fn serves_html_and_relative_assets_with_token_and_headers() {
    let reader = FakeReader::new()
        .with_file(
            "report.html",
            b"<html><body><h1>Hello</h1><link rel=stylesheet href=\"style.css\"></body></html>",
        )
        .with_file("style.css", b"body { color: red; }")
        .with_file("app.js", b"console.log('ok');")
        .with_file(
            "assets/logo.svg",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        );
    let (registry, _tx) = make_registry(reader).await;

    let info = registry
        .create_report_target(ScopeKey::project("p1"), grant(), Some("127.0.0.1"))
        .await
        .unwrap();
    assert_eq!(info.kind.as_str(), "report");
    assert_eq!(info.scope_kind, vst_types::artifacts::ScopeKind::Project);
    assert_eq!(info.scope_id, "p1");
    assert_eq!(info.path_prefix, format!("/{}", info.token));
    assert_eq!(
        info.url,
        format!("http://127.0.0.1:{}/{}/report.html", info.port, info.token)
    );
    assert_eq!(info.blocked_assets, 0);
    assert!(!info.allow_project);

    // Missing token → 401.
    let resp = http_get(info.port, "/").await;
    assert_eq!(resp.status, 401);
    assert_security_headers(&resp);

    // Wrong token → 403.
    let resp = http_get(info.port, "/wrong-token/report.html").await;
    assert_eq!(resp.status, 403);
    assert_security_headers(&resp);

    // Correct token → HTML with docId stamp and injected bridge.
    let resp = http_get(info.port, &format!("/{}/report.html", info.token)).await;
    assert_eq!(resp.status, 200);
    assert_security_headers(&resp);
    assert_eq!(
        resp.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    let html = resp.text();
    assert!(html.contains("<h1>Hello</h1>"));
    assert!(html.contains("<meta name=\"vst-doc-id\" content=\""));
    assert!(html.contains("window.__VST_DOC_ID__=\""));
    assert!(html.contains("data-vst-bridge"));
    let doc_pos = html.find("window.__VST_DOC_ID__").unwrap();
    let body_close = html.to_ascii_lowercase().find("</body>").unwrap();
    assert!(doc_pos < body_close);

    // Relative CSS / JS / nested image resolve under the token prefix.
    let resp = http_get(info.port, &format!("/{}/style.css", info.token)).await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.header("content-type"), Some("text/css; charset=utf-8"));
    assert_eq!(resp.body, b"body { color: red; }");
    assert_security_headers(&resp);

    let resp = http_get(info.port, &format!("/{}/app.js", info.token)).await;
    assert_eq!(resp.status, 200);
    assert_eq!(
        resp.header("content-type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(resp.body, b"console.log('ok');");

    let resp = http_get(info.port, &format!("/{}/assets/logo.svg", info.token)).await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.header("content-type"), Some("image/svg+xml"));
    assert_eq!(resp.body, b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>");

    // Query strings do not change the served file.
    let resp = http_get(info.port, &format!("/{}/style.css?v=1", info.token)).await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, b"body { color: red; }");
}

#[tokio::test]
async fn counts_blocked_paths_and_allow_project_widens_grant() {
    let mut reader = FakeReader::new()
        .with_file("report.html", b"<html><body>ok</body></html>")
        .with_file("private/data.json", b"{\"ok\":true}");
    reader
        .allow_project_only
        .insert("private/data.json".to_string());
    let (registry, _tx) = make_registry(reader).await;

    let info = registry
        .create_report_target(ScopeKey::worktree("w1"), grant(), None)
        .await
        .unwrap();
    let tok = &info.token;

    // Reader denies an unlisted/escaped asset → 403 and counter increments.
    let resp = http_get(info.port, &format!("/{tok}/private/data.json")).await;
    assert_eq!(resp.status, 403);
    assert_security_headers(&resp);
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(1));
    assert_eq!(
        registry
            .get_target(&info.target_id)
            .await
            .unwrap()
            .blocked_asset_paths,
        vec!["private/data.json".to_string()]
    );

    // Dot components (.git/config, ..) are refused before the reader.
    let resp = http_get(info.port, &format!("/{tok}/.git/config")).await;
    assert_eq!(resp.status, 403);
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(2));

    let resp = http_get(info.port, &format!("/{tok}/%2e%2e/secret.css")).await;
    assert_eq!(resp.status, 403);
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(3));

    // Non-web file type refused (gate 4).
    let resp = http_get(info.port, &format!("/{tok}/main.rs")).await;
    assert_eq!(resp.status, 403);
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(4));

    // Missing file is 404 and is not counted as blocked.
    let resp = http_get(info.port, &format!("/{tok}/missing.txt")).await;
    assert_eq!(resp.status, 404);
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(4));

    // Distinct files, not requests.
    let resp = http_get(info.port, &format!("/{tok}/main.rs")).await;
    assert_eq!(resp.status, 403);
    let listed = registry.list_targets().await;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].blocked_assets, 4);

    // Reloading the document starts the count again.
    let resp = http_get(info.port, &format!("/{tok}/report.html")).await;
    assert_eq!(resp.status, 200);
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(0));

    // "Allow project files" widens the grant for this target only and clears the
    // prior blocked count/paths so the blocked-files strip disappears.
    let updated = registry.allow_project(&info.target_id).await.unwrap();
    assert!(updated.allow_project);
    assert_eq!(updated.blocked_assets, 0);
    assert!(updated.blocked_asset_paths.is_empty());
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(0));
    assert!(registry.allow_project("nope").await.is_none());

    let resp = http_get(info.port, &format!("/{tok}/private/data.json")).await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, b"{\"ok\":true}");
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(0));
}

fn extract_doc_id(html: &str) -> Option<String> {
    let marker = "<meta name=\"vst-doc-id\" content=\"";
    let start = html.find(marker)? + marker.len();
    let end = html[start..].find('"')? + start;
    Some(html[start..end].to_string())
}

#[tokio::test]
async fn every_html_document_response_gets_its_own_id_and_fragments_no_bridge() {
    let reader = FakeReader::new().with_file("report.html", b"<html><body>report</body></html>");
    let (registry, _tx) = make_registry(reader).await;
    let report = registry
        .create_report_target(ScopeKey::worktree("w1"), grant(), None)
        .await
        .unwrap();
    let report_path = format!("/{}/report.html", report.token);
    let upstream = spawn_upstream(SeenRequests::new()).await;
    let dev = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{upstream}/"),
            None,
        )
        .await
        .unwrap();

    let mut ids = HashSet::new();
    for (port, path) in [
        (report.port, report_path.as_str()),
        (report.port, report_path.as_str()),
        (dev.port, "/"),
        (dev.port, "/about"),
    ] {
        let html = http_get(port, path).await.text();
        ids.insert(extract_doc_id(&html).expect("doc id"));
    }
    assert_eq!(ids.len(), 4);

    for (port, path) in [(report.port, report_path.as_str()), (dev.port, "/")] {
        for (dest, injected) in [("empty", false), ("iframe", true)] {
            let req = format!(
                "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Dest: {dest}\r\n\
                 Connection: close\r\n\r\n"
            );
            let html = http_raw(port, &req).await.text();
            assert_eq!(html.contains("data-vst-bridge"), injected, "{dest} {path}");
            if !injected {
                assert!(html.starts_with("<html><body>"), "{html}");
                assert!(html.ends_with("</body></html>"), "{html}");
            }
        }
    }
}

#[tokio::test]
async fn reuses_port_when_free_and_target_lifecycle_works() {
    let reader = FakeReader::new().with_file("report.html", b"<html><body>x</body></html>");
    let (registry, _tx) = make_registry(reader).await;

    let first = registry
        .create_report_target(ScopeKey::project("p1"), grant(), None)
        .await
        .unwrap();
    assert!(registry.get_target(&first.target_id).await.is_some());

    let assets = registry
        .add_target_assets(&first.target_id, vec!["a.css".into(), "b.js".into()])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(assets.added, 0);
    assert_eq!(assets.skipped_denied, 2);

    // Deleting stops the listener and frees the port; recreating the same
    // target reuses that port so localStorage survives.
    assert!(registry.remove_target(&first.target_id).await);
    assert!(!registry.remove_target(&first.target_id).await);
    assert!(registry.get_target(&first.target_id).await.is_none());
    assert!(registry.list_targets().await.is_empty());

    let second = registry
        .create_report_target(ScopeKey::project("p1"), grant(), None)
        .await
        .unwrap();
    assert_eq!(second.port, first.port);
    assert_ne!(second.target_id, first.target_id);
}

#[tokio::test]
async fn proxy_rewrites_headers_strips_cookies_and_injects_bridge_nonce() {
    let seen = SeenRequests::new();
    let upstream_port = spawn_upstream(seen.clone()).await;
    let (registry, _tx) = make_registry(FakeReader::new()).await;
    let info = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{upstream_port}/"),
            Some("127.0.0.1"),
        )
        .await
        .unwrap();
    assert_eq!(info.kind.as_str(), "dev");
    assert_eq!(info.url, format!("http://127.0.0.1:{}/", info.port));
    assert_eq!(info.path_prefix, "/");
    let bootstrap = info.bootstrap_url.clone().unwrap();
    assert!(bootstrap.contains("/__vst_auth?token="));
    assert_ne!(info.port, upstream_port);

    let req = format!(
        "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://127.0.0.1:{}\r\nCookie: vst-session=secret; theme=dark\r\nConnection: close\r\n\r\n",
        info.port, info.port
    );
    let resp = http_raw(info.port, &req).await;
    assert_eq!(resp.status, 200);
    assert!(resp.header("x-frame-options").is_none());
    let csp = resp.header("content-security-policy").expect("csp header");
    assert!(!csp.contains("frame-ancestors"), "{csp}");
    let html = resp.text();
    assert!(html.contains("<h1>Dev App</h1>"));
    assert!(html.contains("data-vst-bridge"));
    let nonce_start =
        html.find("<script nonce=\"").expect("nonce script") + "<script nonce=\"".len();
    let nonce_end = html[nonce_start..].find('"').unwrap() + nonce_start;
    let nonce = &html[nonce_start..nonce_end];
    assert!(csp.contains(&format!("'nonce-{nonce}'")), "{csp}");

    let (path, headers) = seen.last();
    assert_eq!(path, "/");
    assert_eq!(
        headers.get("host").map(String::as_str),
        Some(format!("127.0.0.1:{upstream_port}").as_str())
    );
    assert_eq!(
        headers.get("origin").map(String::as_str),
        Some(format!("http://127.0.0.1:{upstream_port}").as_str())
    );
    assert_eq!(
        headers.get("x-forwarded-host").map(String::as_str),
        Some(format!("127.0.0.1:{upstream_port}").as_str())
    );
    assert_eq!(
        headers.get("x-forwarded-proto").map(String::as_str),
        Some("http")
    );
    let cookie = headers.get("cookie").cloned().unwrap_or_default();
    assert!(cookie.contains("theme=dark"), "{cookie}");
    assert!(!cookie.contains("vst-session"), "{cookie}");
    assert!(!cookie.contains("vst_browser_auth"), "{cookie}");

    // The jar recorded the upstream Set-Cookie and replays it even when the
    // browser sends only vst-session.
    let req = format!(
        "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nCookie: vst-session=secret\r\nConnection: close\r\n\r\n",
        info.port
    );
    let resp = http_raw(info.port, &req).await;
    assert_eq!(resp.status, 200);
    let (_, headers) = seen.last();
    let cookie = headers.get("cookie").cloned().unwrap_or_default();
    assert!(cookie.contains("sid=jar-cookie"), "{cookie}");
    assert!(!cookie.contains("vst-session"), "{cookie}");

    // Location is rewritten back to the proxy origin.
    let req = format!(
        "GET /redirect HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        info.port
    );
    let resp = http_raw(info.port, &req).await;
    assert_eq!(resp.status, 302);
    assert_eq!(
        resp.header("location"),
        Some(format!("http://127.0.0.1:{}/next", info.port).as_str())
    );
}

#[tokio::test]
async fn cookie_jar_is_isolated_per_target() {
    let seen = SeenRequests::new();
    let upstream_port = spawn_upstream(seen.clone()).await;
    let (registry, _tx) = make_registry(FakeReader::new()).await;
    let a = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{upstream_port}/"),
            None,
        )
        .await
        .unwrap();
    let b = registry
        .create_dev_target(
            ScopeKey::worktree("w2"),
            &format!("http://127.0.0.1:{upstream_port}/"),
            None,
        )
        .await
        .unwrap();

    let req = |port: u16| {
        format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")
    };
    assert_eq!(http_raw(a.port, &req(a.port)).await.status, 200);
    // Target B's jar is empty even though target A just received a Set-Cookie.
    assert_eq!(http_raw(b.port, &req(b.port)).await.status, 200);
    let (_, headers_b) = seen.last();
    assert!(
        !headers_b
            .get("cookie")
            .map_or(false, |c| c.contains("sid=jar-cookie")),
        "jar leaked across targets: {headers_b:?}"
    );
    // Target A still replays its own cookie.
    assert_eq!(http_raw(a.port, &req(a.port)).await.status, 200);
    let (_, headers_a) = seen.last();
    assert!(headers_a
        .get("cookie")
        .map_or(false, |c| c.contains("sid=jar-cookie")));
}

#[tokio::test]
async fn dev_auth_bootstrap_strips_auth_cookie_and_rejects_bad_targets() {
    let seen = SeenRequests::new();
    let upstream_port = spawn_upstream(seen.clone()).await;
    let (tx, rx) = watch::channel(false);
    let registry = BrowserRegistry::new(rx, Arc::new(FakeReader::new())).with_daemon_port(49_999);

    let err = registry
        .create_dev_target(ScopeKey::worktree("w1"), "http://example.com:3000/", None)
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        vst_browser::CreateTargetError::InvalidTarget(_)
    ));
    let err = registry
        .create_dev_target(ScopeKey::worktree("w1"), "http://127.0.0.1:49999/", None)
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        vst_browser::CreateTargetError::InvalidTarget(_)
    ));

    let info = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{upstream_port}/"),
            Some("127.0.0.1"),
        )
        .await
        .unwrap();
    // Another target may not proxy an existing listener port.
    let err = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{}/", info.port),
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        vst_browser::CreateTargetError::InvalidTarget(_)
    ));

    // Loopback peer + loopback Host needs no token.
    let resp = http_raw(
        info.port,
        &format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            info.port
        ),
    )
    .await;
    assert_eq!(resp.status, 200);

    // Remote Host without the cookie is refused.
    let resp = http_raw(
        info.port,
        "GET / HTTP/1.1\r\nHost: remote.example\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(resp.status, 401);

    // Wrong bootstrap token is refused.
    let resp = http_raw(
        info.port,
        "GET /__vst_auth?token=wrong&next=%2F HTTP/1.1\r\nHost: remote.example\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(resp.status, 403);

    // Correct bootstrap exchanges the token for an HttpOnly cookie and redirects.
    let resp = http_raw(
        info.port,
        &format!(
            "GET /__vst_auth?token={}&next=%2Fapp%3Fx%3D1 HTTP/1.1\r\nHost: remote.example\r\nConnection: close\r\n\r\n",
            info.token
        ),
    )
    .await;
    assert_eq!(resp.status, 302);
    assert_eq!(resp.header("location"), Some("/app?x=1"));
    let set_cookie = resp.header("set-cookie").expect("set-cookie");
    assert!(set_cookie.contains(&format!("vst_browser_auth_{}={}", info.port, info.token)));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Lax"));
    assert!(set_cookie.contains("Path=/"));

    // Cookie-authorized remote requests are proxied; the auth cookie is stripped upstream.
    let resp = http_raw(
        info.port,
        &format!(
            "GET / HTTP/1.1\r\nHost: remote.example\r\nCookie: vst_browser_auth_{}={}\r\nConnection: close\r\n\r\n",
            info.port, info.token
        ),
    )
    .await;
    assert_eq!(resp.status, 200);
    let (_, headers) = seen.last();
    assert!(!headers
        .get("cookie")
        .map_or(false, |c| c.contains("vst_browser_auth")));
    let _ = tx;
}

#[tokio::test]
async fn websocket_hmr_tunnel_bridges_frames() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    let upstream = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = upstream.accept().await else {
                break;
            };
            tokio::spawn(async move {
                if let Ok(ws) = tokio_tungstenite::accept_async(stream).await {
                    let (mut tx, mut rx) = ws.split();
                    while let Some(Ok(msg)) = rx.next().await {
                        let close = matches!(msg, Message::Close(_));
                        if tx.send(msg).await.is_err() || close {
                            break;
                        }
                    }
                }
            });
        }
    });

    let (registry, _tx) = make_registry(FakeReader::new()).await;
    let info = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{upstream_port}/"),
            Some("127.0.0.1"),
        )
        .await
        .unwrap();
    let (mut client, _) =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}/ws", info.port))
            .await
            .expect("connect through proxy");
    client
        .send(Message::Text("hello hmr".into()))
        .await
        .unwrap();
    let msg = tokio::time::timeout(Duration::from_secs(3), client.next())
        .await
        .expect("ws reply timeout")
        .expect("ws closed")
        .expect("ws error");
    assert_eq!(msg, Message::Text("hello hmr".into()));
}

#[tokio::test]
async fn broker_tracks_focus_correlates_commands_and_times_out() {
    let reader = FakeReader::new().with_file("report.html", b"<html><body>ok</body></html>");
    let (tx, rx) = watch::channel(false);
    let broadcaster = Broadcaster::new(64);
    let mut events = broadcaster.subscribe();
    let registry = BrowserRegistry::new(rx, Arc::new(reader))
        .with_broadcaster(broadcaster)
        .with_daemon_port(49_998);
    let target = registry
        .create_report_target(ScopeKey::worktree("w1"), grant(), None)
        .await
        .unwrap();
    let broker = registry.broker();
    let hook = registry.focus_hook();

    let click_req = || BrowserCommandRequest {
        scope_kind: Some(ScopeKind::Worktree),
        scope_id: Some("w1".into()),
        target_id: None,
        command: BrowserCommandKind::Click {
            ref_id: "e12".into(),
        },
    };
    assert_eq!(
        broker.send(click_req()).await.unwrap_err(),
        BrokerError::NoBrowserPane
    );

    // Unknown targets are ignored.
    hook(
        Some("conn-1".into()),
        BrowserFocusUpdate {
            target_id: "missing".into(),
            scope_kind: ScopeKind::Worktree,
            scope_id: "w1".into(),
            active: true,
            keepalive: false,
        },
    );
    assert!(broker.focused_target().is_none());

    hook(
        Some("conn-1".into()),
        BrowserFocusUpdate {
            target_id: target.target_id.clone(),
            scope_kind: ScopeKind::Worktree,
            scope_id: "w1".into(),
            active: true,
            keepalive: false,
        },
    );
    assert_eq!(
        broker.focused_target(),
        Some((
            target.target_id.clone(),
            ScopeKind::Worktree,
            "w1".to_string()
        ))
    );

    let broker_for_send = broker.clone();
    let handle = tokio::spawn(async move { broker_for_send.send(click_req()).await });
    let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
        .await
        .expect("event timeout")
        .unwrap();
    let (request_id, target_id, command, args) = match event {
        ServerEvent::BrowserCommand {
            request_id,
            target_id,
            command,
            args,
            ..
        } => (request_id, target_id, command, args),
        other => panic!("unexpected event: {other:?}"),
    };
    assert_eq!(target_id, target.target_id);
    assert_eq!(command, "click");
    assert_eq!(args.to_string(), r#"{"refId":"e12"}"#);
    assert!(request_id.len() > 8);

    let matched = broker.complete_result(BrowserCommandResultRequest {
        request_id: request_id.clone(),
        ok: true,
        data: Some(BrowserCommandResult {
            url: Some("http://localhost:5173/".into()),
            ..Default::default()
        }),
        error: None,
    });
    assert!(matched);
    assert!(!broker.complete_result(BrowserCommandResultRequest {
        request_id: "unknown".into(),
        ok: true,
        data: None,
        error: None,
    }));
    let resp = handle.await.unwrap().unwrap();
    assert!(resp.ok);
    assert_eq!(resp.request_id, request_id);
    assert_eq!(
        resp.data.unwrap().url.as_deref(),
        Some("http://localhost:5173/")
    );

    // Timeout and disconnect cleanup.
    broker.set_timeout(Duration::from_millis(30));
    let broker_for_send = broker.clone();
    let timed = broker_for_send
        .send(BrowserCommandRequest {
            scope_kind: None,
            scope_id: None,
            target_id: None,
            command: BrowserCommandKind::Reload,
        })
        .await;
    assert_eq!(timed.unwrap_err(), BrokerError::Timeout);
    assert_eq!(broker.pending_count(), 0);

    hook(
        Some("conn-1".into()),
        BrowserFocusUpdate::clear_connection(),
    );
    assert!(broker.focused_target().is_none());
    assert_eq!(
        broker.send(click_req()).await.unwrap_err(),
        BrokerError::NoBrowserPane
    );
    let _ = tx;
}

struct FakeTailscale {
    exposed: Mutex<Vec<u16>>,
    unexposed: Mutex<Vec<u16>>,
}

impl vst_browser::TailscalePortPort for FakeTailscale {
    fn expose(&self, port: u16) -> Result<(), String> {
        self.exposed.lock().unwrap().push(port);
        Ok(())
    }
    fn unexpose(&self, port: u16) -> Result<(), String> {
        self.unexposed.lock().unwrap().push(port);
        Ok(())
    }
}

#[tokio::test]
async fn tailscale_port_is_not_exposed_for_loopback_or_network_off() {
    let fake = Arc::new(FakeTailscale {
        exposed: Mutex::new(Vec::new()),
        unexposed: Mutex::new(Vec::new()),
    });
    let report_reader = FakeReader::new().with_file("report.html", b"<html><body>ok</body></html>");

    // Network access off: never expose, even for a ts.net viewer host.
    let (tx, rx) = watch::channel(false);
    let registry = BrowserRegistry::new(rx, Arc::new(report_reader))
        .with_tailscale_port(fake.clone() as Arc<dyn vst_browser::TailscalePortPort>);
    let info = registry
        .create_report_target(ScopeKey::worktree("w1"), grant(), Some("box.tail1.ts.net"))
        .await
        .unwrap();
    assert_eq!(
        info.url,
        format!(
            "http://box.tail1.ts.net:{}/{}/report.html",
            info.port, info.token
        )
    );
    let dev = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            "http://127.0.0.1:3000/",
            Some("box.tail1.ts.net"),
        )
        .await
        .unwrap();
    assert!(dev.url.starts_with("http://box.tail1.ts.net:"));
    assert!(fake.exposed.lock().unwrap().is_empty());
    assert!(registry.remove_target(&info.target_id).await);
    assert!(registry.remove_target(&dev.target_id).await);
    assert!(fake.unexposed.lock().unwrap().is_empty());
    drop(tx);

    // Network access on but a loopback viewer host: never expose.
    let (tx, rx) = watch::channel(true);
    let reader = FakeReader::new().with_file("report.html", b"<html><body>ok</body></html>");
    let registry = BrowserRegistry::new(rx, Arc::new(reader))
        .with_tailscale_port(fake.clone() as Arc<dyn vst_browser::TailscalePortPort>);
    let info = registry
        .create_report_target(ScopeKey::worktree("w1"), grant(), Some("127.0.0.1"))
        .await
        .unwrap();
    let dev = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            "http://127.0.0.1:3000/",
            Some("127.0.0.1"),
        )
        .await
        .unwrap();
    assert_eq!(
        info.url,
        format!("http://127.0.0.1:{}/{}/report.html", info.port, info.token)
    );
    assert!(dev.url.starts_with("http://127.0.0.1:"));
    assert!(fake.exposed.lock().unwrap().is_empty());
    assert!(registry.remove_target(&info.target_id).await);
    assert!(registry.remove_target(&dev.target_id).await);
    assert!(fake.unexposed.lock().unwrap().is_empty());
    let _ = tx;
}

#[tokio::test]
async fn tailscale_port_exposes_ts_net_targets_once_and_serves_https() {
    let fake = Arc::new(FakeTailscale {
        exposed: Mutex::new(Vec::new()),
        unexposed: Mutex::new(Vec::new()),
    });
    let (tx, rx) = watch::channel(true);
    let reader = FakeReader::new().with_file("report.html", b"<html><body>ok</body></html>");
    let registry = BrowserRegistry::new(rx, Arc::new(reader))
        .with_tailscale_port(fake.clone() as Arc<dyn vst_browser::TailscalePortPort>);
    let info = registry
        .create_report_target(ScopeKey::worktree("w1"), grant(), Some("box.tail1.ts.net"))
        .await
        .unwrap();
    assert_eq!(
        info.url,
        format!(
            "https://box.tail1.ts.net:{}/{}/report.html",
            info.port, info.token
        )
    );
    assert_eq!(fake.exposed.lock().unwrap().as_slice(), &[info.port]);
    assert!(registry.remove_target(&info.target_id).await);
    assert_eq!(fake.unexposed.lock().unwrap().as_slice(), &[info.port]);

    let dev = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            "http://127.0.0.1:3000/app",
            Some("box.tail1.ts.net"),
        )
        .await
        .unwrap();
    assert_eq!(
        dev.url,
        format!("https://box.tail1.ts.net:{}/app", dev.port)
    );
    assert_eq!(
        dev.bootstrap_url.as_deref(),
        Some(
            format!(
                "https://box.tail1.ts.net:{}/__vst_auth?token={}&next=/app",
                dev.port, dev.token
            )
            .as_str()
        )
    );
    assert_eq!(fake.exposed.lock().unwrap().last().copied(), Some(dev.port));
    assert_eq!(fake.exposed.lock().unwrap().len(), 2);
    assert!(registry.remove_target(&dev.target_id).await);
    assert!(fake.unexposed.lock().unwrap().contains(&dev.port));
    let _ = tx;
}

#[tokio::test]
async fn artifact_target_tracks_blocked_paths_and_clears_after_add_assets() {
    let reader = FakeReader::new()
        .with_file("report.html", b"<html><body>ok</body></html>")
        .with_unlisted_asset("data.json", b"{\"ok\":true}");
    let (registry, _tx) = make_registry(reader).await;
    let artifact_grant = PageGrant {
        document_rel_path: "report.html".to_string(),
        document_path: PathBuf::from("/tmp/fake/report.html"),
        scope_root: None,
        artifact_id: Some("a1".to_string()),
    };
    let info = registry
        .create_report_target(ScopeKey::worktree("w1"), artifact_grant, None)
        .await
        .unwrap();
    let tok = &info.token;

    let resp = http_get(info.port, &format!("/{tok}/data.json")).await;
    assert_eq!(resp.status, 403);
    assert_eq!(registry.blocked_assets(&info.target_id).await, Some(1));
    let info = registry.get_target(&info.target_id).await.unwrap();
    assert_eq!(
        info.blocked_asset_paths,
        vec!["/tmp/fake/data.json".to_string()]
    );

    let added = registry
        .add_target_assets(&info.target_id, info.blocked_asset_paths.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(added.added, 1);
    assert_eq!(added.skipped_denied, 0);
    let cleared = registry.get_target(&info.target_id).await.unwrap();
    assert_eq!(cleared.blocked_assets, 0);
    assert!(cleared.blocked_asset_paths.is_empty());

    let resp = http_get(info.port, &format!("/{tok}/data.json")).await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, b"{\"ok\":true}");
}

#[tokio::test]
async fn tailscale_dev_redirect_location_stays_https() {
    let seen = SeenRequests::new();
    let upstream_port = spawn_upstream(seen).await;
    let fake = Arc::new(FakeTailscale {
        exposed: Mutex::new(Vec::new()),
        unexposed: Mutex::new(Vec::new()),
    });
    let (tx, rx) = watch::channel(true);
    let registry = BrowserRegistry::new(rx, Arc::new(FakeReader::new()))
        .with_tailscale_port(fake as Arc<dyn vst_browser::TailscalePortPort>);
    let info = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{upstream_port}/"),
            Some("box.tail1.ts.net"),
        )
        .await
        .unwrap();
    assert!(info.url.starts_with("https://box.tail1.ts.net:"));

    let req = format!(
        "GET /redirect HTTP/1.1\r\nHost: box.tail1.ts.net:{}\r\nCookie: vst_browser_auth_{}={}\r\nConnection: close\r\n\r\n",
        info.port, info.port, info.token
    );
    let resp = http_raw(info.port, &req).await;
    assert_eq!(resp.status, 302);
    assert_eq!(
        resp.header("location"),
        Some(format!("https://box.tail1.ts.net:{}/next", info.port).as_str())
    );
    let _ = tx;
}

#[tokio::test]
async fn reject_bad_client_host_and_path() {
    let (registry, _tx) = make_registry(FakeReader::new()).await;
    let err = registry
        .create_report_target(ScopeKey::project("p1"), grant(), Some("evil.com/x"))
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        vst_browser::CreateTargetError::InvalidTarget(_)
    ));

    let mut bad = grant();
    bad.document_rel_path = "../escape.html".into();
    let err = registry
        .create_report_target(ScopeKey::project("p1"), bad, None)
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        vst_browser::CreateTargetError::InvalidTarget(_)
    ));
}

#[tokio::test]
async fn a_foreign_origin_gets_no_rewrite_no_jar_and_no_websocket() {
    let seen = SeenRequests::new();
    let upstream_port = spawn_upstream(seen.clone()).await;
    let (registry, _tx) = make_registry(FakeReader::new()).await;
    let info = registry
        .create_dev_target(
            ScopeKey::worktree("w1"),
            &format!("http://127.0.0.1:{upstream_port}/"),
            None,
        )
        .await
        .unwrap();
    let port = info.port;
    let request = |first: &str, extra: &str| {
        format!(
            "{first} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{extra}Content-Length: 0\r\nConnection: close\r\n\r\n"
        )
    };
    // Seeds the jar.
    assert_eq!(http_raw(port, &request("GET /", "")).await.status, 200);
    let header = |name: &str| seen.last().1.get(name).cloned();

    let foreign = "Origin: http://evil.example\r\n";
    assert_eq!(
        http_raw(port, &request("POST /", foreign)).await.status,
        200
    );
    assert_eq!(header("origin").as_deref(), Some("http://evil.example"));
    assert_eq!(header("cookie"), None);

    let own = format!("Origin: http://127.0.0.1:{port}\r\n");
    assert_eq!(http_raw(port, &request("POST /", &own)).await.status, 200);
    assert_eq!(
        header("origin"),
        Some(format!("http://127.0.0.1:{upstream_port}"))
    );
    assert_eq!(header("cookie").as_deref(), Some("sid=jar-cookie"));

    let upgrade = "Origin: http://evil.example\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    assert_eq!(
        http_raw(port, &request("GET /ws", upgrade)).await.status,
        403
    );
}

/// Read one `Content-Length` response from a keep-alive connection.
async fn read_one_response(stream: &mut TcpStream) -> String {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    loop {
        let text = String::from_utf8_lossy(&buf).into_owned();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let len: usize = head
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(str::to_owned)
                })
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0);
            if body.len() >= len {
                return text;
            }
        }
        let n = stream.read(&mut tmp).await.unwrap();
        assert!(n > 0, "closed early");
        buf.extend_from_slice(&tmp[..n]);
    }
}

#[tokio::test]
async fn removing_a_target_closes_its_keep_alive_connections() {
    let reader = FakeReader::new().with_file("report.html", b"<p>x</p>");
    let (registry, _tx) = make_registry(reader).await;
    let first = registry
        .create_report_target(ScopeKey::project("p1"), grant(), None)
        .await
        .unwrap();
    let request = format!(
        "GET /{}/report.html HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
        first.token, first.port
    );
    let mut stream = TcpStream::connect(("127.0.0.1", first.port)).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    assert!(read_one_response(&mut stream)
        .await
        .starts_with("HTTP/1.1 200"));

    assert!(registry.remove_target(&first.target_id).await);
    let _ = stream.write_all(request.as_bytes()).await;
    let mut rest = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut rest))
        .await
        .expect("connection stayed open");
    // EOF or reset, never another response.
    assert!(rest.is_empty(), "{read:?}");

    let second = registry
        .create_report_target(ScopeKey::project("p1"), grant(), None)
        .await
        .unwrap();
    assert_eq!(second.port, first.port);
    let resp = http_get(second.port, &format!("/{}/report.html", second.token)).await;
    assert_eq!(resp.status, 200);
}

#[tokio::test]
async fn dev_targets_are_reused_and_idle_targets_are_swept() {
    let now = Arc::new(Mutex::new(std::time::Instant::now()));
    let advance = |secs| *now.lock().unwrap() += Duration::from_secs(secs);
    let (_tx, rx) = watch::channel(false);
    let time = now.clone();
    let registry = BrowserRegistry::new(rx, Arc::new(FakeReader::new()))
        .with_clock(Arc::new(move || *time.lock().unwrap()));
    let scope = ScopeKey::worktree("w1");
    let (a, b) = tokio::join!(
        registry.create_dev_target(scope.clone(), "http://localhost:3000/a", None),
        registry.create_dev_target(scope.clone(), "http://localhost:3000/b?x=1#h", None),
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(
        (&a.target_id, a.port, &a.token),
        (&b.target_id, b.port, &b.token)
    );
    assert!(b.url.ends_with("/b?x=1#h"), "{}", b.url);

    let kept = registry
        .create_dev_target(scope, "http://localhost:3001/", None)
        .await
        .unwrap();
    advance(15 * 60);
    registry.update_browser_focus(
        None,
        BrowserFocusUpdate {
            target_id: kept.target_id.clone(),
            scope_kind: ScopeKind::Worktree,
            scope_id: "w1".into(),
            active: true,
            keepalive: true,
        },
    );
    assert!(registry.broker().focused_target().is_none());
    advance(6 * 60);
    registry.sweep_idle().await;
    assert!(registry.get_target(&a.target_id).await.is_none());
    assert!(registry.get_target(&kept.target_id).await.is_some());
}

/// Serves the files of a real folder.
struct DiskReader(PathBuf);

impl PageFileReader for DiskReader {
    fn open_page_file<'a>(
        &'a self,
        _scope: ScopeKey,
        _grant: PageGrant,
        rel_path: String,
        _allow_project: bool,
    ) -> BoxPageFuture<'a, Result<PageFile, PageReadError>> {
        let mime = mime_of(&rel_path).unwrap_or_default();
        let path = self.0.join(rel_path);
        let result = std::fs::read(&path)
            .map(|bytes| PageFile { bytes, mime, path })
            .map_err(|_| PageReadError::NotFound);
        Box::pin(async move { result })
    }
}

#[tokio::test]
async fn report_stamp_follows_used_files_and_outside_requests_are_counted() {
    let dir = tempfile::tempdir().unwrap();
    let file = |name: &str| dir.path().join(name);
    std::fs::write(file("report.html"), "<meta charset=windows-1252><p>x</p>").unwrap();
    std::fs::write(file("a.css"), "a{}").unwrap();
    std::fs::write(file("other.css"), "a{}").unwrap();
    let (_tx, rx) = watch::channel(false);
    let registry = BrowserRegistry::new(rx, Arc::new(DiskReader(dir.path().to_path_buf())))
        .with_daemon_port(7421);
    let info = registry
        .create_report_target(
            ScopeKey::worktree("w1"),
            PageGrant {
                document_rel_path: "report.html".into(),
                document_path: file("report.html"),
                scope_root: Some(dir.path().to_path_buf()),
                artifact_id: None,
            },
            None,
        )
        .await
        .unwrap();
    registry
        .add_parent_origin(&info.target_id, "http://localhost:5173")
        .await;
    let (port, token) = (info.port, info.token.clone());
    let get = |name: &str| format!("/{token}/{name}");
    let page = http_get(port, &get("report.html")).await;
    assert_eq!(
        page.header("content-type"),
        Some("text/html; charset=windows-1252")
    );
    assert!(page.text().contains("\"http://localhost:5173\""));
    assert!(page.text().contains("\"http://127.0.0.1:7421\""));
    http_get(port, &get("a.css")).await;
    http_get(port, &get("missing.png")).await;

    let stamp = || async {
        let info = registry.get_target(&info.target_id).await.unwrap();
        info.content_stamp.unwrap()
    };
    let first = stamp().await;
    std::fs::write(file("other.css"), "body{}").unwrap();
    assert_eq!(stamp().await, first);
    // Loading one more file is not a change.
    http_get(port, &get("other.css")).await;
    assert_eq!(stamp().await, first);
    std::fs::write(file("a.css"), "body{}").unwrap();
    let second = stamp().await;
    assert_ne!(second, first);
    std::fs::write(file("missing.png"), "png").unwrap();
    assert_ne!(stamp().await, second);

    // `../shared/x.css` from the report resolves to a path without the token.
    let referer = format!("http://127.0.0.1:{port}/{token}/report.html");
    for path in ["/shared/x.css", "/shared/x.css", "/favicon.ico"] {
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nReferer: {referer}\r\nConnection: close\r\n\r\n"
        );
        assert_eq!(http_raw(port, &request).await.status, 403);
    }
    let info = registry.get_target(&info.target_id).await.unwrap();
    assert_eq!(info.blocked_outside, 1);
}

#[tokio::test]
async fn port_range_bounds_listeners_reuses_freed_ports_and_errors_when_full() {
    assert_eq!(PortRange::parse("9-8"), None);
    assert_eq!(PortRange::parse("0-8"), None);
    assert_eq!(PortRange::parse("8000"), None);

    // A one-port window that was free a moment ago.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let (_tx, rx) = watch::channel(false);
    let registry = BrowserRegistry::new(rx, Arc::new(FakeReader::new()))
        .with_port_range(PortRange::parse(&format!("{port}-{port}")));
    let scope = ScopeKey {
        scope_kind: ScopeKind::Worktree,
        scope_id: "wt-range".into(),
    };

    let first = registry
        .create_dev_target(scope.clone(), "http://127.0.0.1:3001", None)
        .await
        .unwrap();
    assert_eq!(first.port, port);
    let full = registry
        .create_dev_target(scope.clone(), "http://127.0.0.1:3002", None)
        .await;
    assert!(matches!(full, Err(CreateTargetError::PortConflict(_))));

    registry.remove_target(&first.target_id).await;
    let again = registry
        .create_dev_target(scope, "http://127.0.0.1:3002", None)
        .await
        .unwrap();
    assert_eq!(again.port, port);
}
