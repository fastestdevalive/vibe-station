//! Report HTTP listener: serves `http://<host>:<port>/<token>/<path>` from the
//! injected [`PageFileReader`], stamping the document id and injecting
//! `assets/bridge.js` into HTML responses.

use std::collections::{BTreeMap, BTreeSet};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::SystemTime;

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{HeaderName, HeaderValue};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::sync::watch;
use vst_types::artifacts::ScopeKey;

use crate::conn::{spawn_listener, Activity, Lifetime, ListenerHandle, PortRange};
use crate::http_util::{constant_time_eq, is_safe_rel_path, percent_decode_path};
use crate::inject::{inject_bridge, report_charset, wants_bridge, ParentOrigins};
use crate::{PageFileReader, PageGrant, PageReadError};

/// Bound on the paths "Add to artifact" offers.
const BLOCKED_PATHS_CAP: usize = 200;
/// Bound on each per-document path set (counts and the content stamp).
const PATH_SET_CAP: usize = 1000;

/// A set of paths that stops growing at [`PATH_SET_CAP`].
#[derive(Debug)]
pub(crate) struct PathSet<T>(StdMutex<BTreeSet<T>>);

impl<T> Default for PathSet<T> {
    fn default() -> Self {
        Self(StdMutex::new(BTreeSet::new()))
    }
}

impl<T: Ord> PathSet<T> {
    pub(crate) fn insert(&self, item: T) {
        let mut set = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if set.len() < PATH_SET_CAP {
            set.insert(item);
        }
    }

    pub(crate) fn len(&self) -> u64 {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).len() as u64
    }

    pub(crate) fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// A file's size and mtime; `None` while it does not exist.
pub(crate) type FileState = Option<(u64, Option<SystemTime>)>;

/// Never follows a link: the paths recorded are already resolved.
pub(crate) fn file_state(path: &Path) -> FileState {
    std::fs::symlink_metadata(path)
        .ok()
        .map(|m| (m.len(), m.modified().ok()))
}

/// Files a report used, each as it was when first served. Bounded like [`PathSet`].
#[derive(Default)]
pub(crate) struct UsedFiles(StdMutex<BTreeMap<PathBuf, FileState>>);

impl UsedFiles {
    fn insert(&self, path: PathBuf) {
        let state = file_state(&path);
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() < PATH_SET_CAP {
            map.entry(path).or_insert(state);
        }
    }

    fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    pub(crate) fn snapshot(&self) -> Vec<(PathBuf, FileState)> {
        let map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        map.iter().map(|(p, s)| (p.clone(), *s)).collect()
    }
}

/// Shared state for one report listener. The listener task keeps the same
/// `Arc` as the registry target, so the counters are live.
pub(crate) struct ReportContext {
    pub target_id: String,
    pub token: String,
    pub scope: ScopeKey,
    pub grant: PageGrant,
    pub client_host: String,
    pub path_prefix: String,
    pub allow_project: AtomicBool,
    /// Distinct refused URL paths of the document now showing.
    pub blocked: PathSet<String>,
    /// Distinct requests that escaped the token prefix (outside the folder).
    pub outside: PathSet<String>,
    /// Files served or missing since the last main-document load.
    pub used: UsedFiles,
    /// Resolved paths the listener actually blocked (bounded, unique); the
    /// source of "Add to artifact" — never scraped from the document's HTML.
    pub blocked_paths: StdMutex<Vec<String>>,
    /// Set when this listener's port was exposed through `tailscale serve`.
    pub tailscale_exposed: AtomicBool,
    pub page_files: Arc<dyn PageFileReader>,
    pub parent_origins: ParentOrigins,
    pub activity: Arc<Activity>,
}

impl ReportContext {
    pub(crate) fn blocked_paths_snapshot(&self) -> Vec<String> {
        self.blocked_paths
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(crate) fn clear_blocked(&self) {
        self.blocked.clear();
        self.blocked_paths
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

/// Bind and spawn a report listener.
pub(crate) async fn spawn_report_listener(
    ctx: Arc<ReportContext>,
    network: watch::Receiver<bool>,
    preferred_port: Option<u16>,
    range: Option<PortRange>,
) -> std::io::Result<ListenerHandle> {
    spawn_listener(
        network,
        preferred_port,
        range,
        move |stream, _peer, lifetime| serve_connection(ctx.clone(), stream, lifetime),
    )
    .await
}

async fn serve_connection(ctx: Arc<ReportContext>, stream: TcpStream, lifetime: Lifetime) {
    let io = TokioIo::new(stream);
    let service = service_fn(move |req: Request<Incoming>| {
        let ctx = ctx.clone();
        async move { Ok::<_, Infallible>(handle_request(ctx, req).await) }
    });
    lifetime
        .run(async {
            if let Err(e) = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, service)
                .await
            {
                tracing::debug!("[vst-browser] connection error: {e}");
            }
        })
        .await;
}

fn security_headers(headers: &mut hyper::HeaderMap, content_type: &str, len: usize) {
    if let Ok(v) = HeaderValue::from_str(content_type) {
        headers.insert(hyper::header::CONTENT_TYPE, v);
    }
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );
    if let Ok(v) = HeaderValue::from_str(&len.to_string()) {
        headers.insert(hyper::header::CONTENT_LENGTH, v);
    }
}

fn plain_response(status: StatusCode, message: &str) -> Response<Full<Bytes>> {
    let body = Bytes::from(message.to_owned());
    let mut resp = Response::new(Full::new(body.clone()));
    *resp.status_mut() = status;
    security_headers(resp.headers_mut(), "text/plain; charset=utf-8", body.len());
    resp
}

fn forbidden(ctx: &ReportContext, path: &str) -> Response<Full<Bytes>> {
    ctx.blocked.insert(path.to_string());
    plain_response(StatusCode::FORBIDDEN, "Forbidden")
}

/// A request without the token whose `Referer` is a tokened page of this
/// listener: the page reached for a file outside its folder.
fn record_outside(ctx: &ReportContext, req: &Request<Incoming>, path: &str) {
    let header = |name| req.headers().get(name).and_then(|v| v.to_str().ok());
    let (Some(host), Some(referer)) = (header(hyper::header::HOST), header(hyper::header::REFERER))
    else {
        return;
    };
    let Some((authority, rest)) = referer
        .split_once("://")
        .and_then(|(_, rest)| rest.split_once('/'))
    else {
        return;
    };
    let token = rest.split(['/', '?', '#']).next().unwrap_or("");
    if path != "/favicon.ico"
        && authority.eq_ignore_ascii_case(host)
        && constant_time_eq(token.as_bytes(), ctx.token.as_bytes())
    {
        ctx.outside.insert(path.to_string());
    }
}

fn push_blocked_path(list: &mut Vec<String>, path: String) {
    if list.len() >= BLOCKED_PATHS_CAP || list.iter().any(|p| p == &path) {
        return;
    }
    list.push(path);
}

/// Record the resolved path a listener denied through `open_page_file`.
/// Artifact documents grant assets by absolute path relative to the document's
/// parent; repo documents grant scope-relative paths.
fn record_blocked_path(ctx: &ReportContext, rel: &str) {
    let resolved = if ctx.grant.artifact_id.is_some() {
        match ctx.grant.document_path.parent() {
            Some(parent) => parent.join(rel).to_string_lossy().into_owned(),
            None => rel.to_string(),
        }
    } else {
        rel.to_string()
    };
    let mut list = ctx.blocked_paths.lock().unwrap_or_else(|e| e.into_inner());
    push_blocked_path(&mut list, resolved);
}

/// Handle one HTTP request against the report listener.
pub(crate) async fn handle_request(
    ctx: Arc<ReportContext>,
    req: Request<Incoming>,
) -> Response<Full<Bytes>> {
    let method = req.method().clone();
    if method != Method::GET && method != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let path = req.uri().path().to_string();
    let rest = path.strip_prefix('/').unwrap_or(path.as_str());
    let (token_seg, after_token) = match rest.split_once('/') {
        Some((t, r)) => (t, r),
        None => (rest, ""),
    };
    if token_seg.is_empty() {
        return plain_response(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    if !constant_time_eq(token_seg.as_bytes(), ctx.token.as_bytes()) {
        record_outside(&ctx, &req, &path);
        return plain_response(StatusCode::FORBIDDEN, "Forbidden");
    }
    ctx.activity.touch();

    let raw_rel = if after_token.is_empty() {
        ctx.grant.document_rel_path.clone()
    } else {
        after_token.to_string()
    };
    let Some(rel) = percent_decode_path(&raw_rel) else {
        return forbidden(&ctx, &raw_rel);
    };
    if !is_safe_rel_path(&rel) {
        return forbidden(&ctx, &rel);
    }
    let is_document = rel == ctx.grant.document_rel_path;
    if is_document && method == Method::GET {
        // A fresh load: counts and the content stamp describe this page only.
        ctx.clear_blocked();
        ctx.outside.clear();
        ctx.used.clear();
    }

    let allow_project = ctx.allow_project.load(Ordering::SeqCst);
    match ctx
        .page_files
        .open_page_file(
            ctx.scope.clone(),
            ctx.grant.clone(),
            rel.clone(),
            allow_project,
        )
        .await
    {
        Ok(file) => {
            ctx.used.insert(file.path.clone());
            let mut content_type = file.mime;
            let body = if content_type.starts_with("text/html") {
                let (bytes, charset) = report_charset(&file.bytes);
                content_type = format!("text/html; charset={charset}");
                if wants_bridge(req.headers()) {
                    // A new id per response: the parent tells page loads apart by it.
                    let doc_id = uuid::Uuid::new_v4().to_string();
                    inject_bridge(&bytes, &doc_id, &ctx.parent_origins.list(), None, None)
                } else {
                    bytes.into_owned()
                }
            } else {
                file.bytes
            };
            let body = if method == Method::HEAD {
                Vec::new()
            } else {
                body
            };
            let body = Bytes::from(body);
            let len = body.len();
            let mut resp = Response::new(Full::new(body));
            *resp.status_mut() = StatusCode::OK;
            security_headers(resp.headers_mut(), &content_type, len);
            resp
        }
        // Not a web file: refused, and never offered to "Add to artifact".
        Err(PageReadError::Unsupported) => forbidden(&ctx, &rel),
        Err(PageReadError::Denied) => {
            record_blocked_path(&ctx, &rel);
            forbidden(&ctx, &rel)
        }
        Err(PageReadError::NotFound) => {
            // Watched by the content stamp, so creating the file reloads.
            let base = match ctx.grant.artifact_id {
                Some(_) => ctx.grant.document_path.parent(),
                None => ctx.grant.scope_root.as_deref(),
            };
            if let Some(base) = base {
                ctx.used.insert(base.join(&rel));
            }
            plain_response(StatusCode::NOT_FOUND, "Not found")
        }
        Err(PageReadError::TooLarge) => {
            plain_response(StatusCode::PAYLOAD_TOO_LARGE, "File too large")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_paths_dedupe_and_stay_bounded() {
        let mut list = Vec::new();
        push_blocked_path(&mut list, "a.css".into());
        push_blocked_path(&mut list, "a.css".into());
        push_blocked_path(&mut list, "b.js".into());
        assert_eq!(list, vec!["a.css".to_string(), "b.js".to_string()]);
        for i in 0..(BLOCKED_PATHS_CAP + 10) {
            push_blocked_path(&mut list, format!("f{i}.css"));
        }
        assert_eq!(list.len(), BLOCKED_PATHS_CAP);
        assert_eq!(list[0], "a.css");
    }
}
