use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::Response;
use axum::Json;

pub const HARD_LIMIT: u64 = 50 * 1024 * 1024;
pub const BINARY_LIMIT: u64 = 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum FileServingError {
    #[error("File not found: {0}")]
    NotFound(String),
    #[error("File too large (>50MB)")]
    TooLarge,
    #[error("Binary file (>1MB) — preview unavailable")]
    BinaryTooLarge,
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Unprocessable(String),
    /// A video changed on disk between the ETag being computed and the bytes
    /// being opened; the headers would no longer describe the body.
    #[error("File changed while serving; retry")]
    Changed,
}

#[derive(Debug)]
pub enum FileResponse {
    Text {
        etag: String,
        content: String,
    },
    Image {
        mime: String,
        content: Vec<u8>,
    },
    /// A video served by byte range. The body is NOT read here: callers stream
    /// only the requested slice through [`VideoSource::Path`], so a video has no
    /// size limit. `etag` is a strong `"<len>-<mtime_ns>"` validator, re-checked
    /// against the opened fd before any byte is sent.
    Video {
        mime: String,
        path: std::path::PathBuf,
        len: u64,
        etag: String,
    },
    /// A registered out-of-root artifact video, already opened through the
    /// hardened gate. Serve ranges from the descriptor via
    /// [`VideoSource::Fd`]; never re-open by path.
    ArtifactVideo(vst_artifacts::ArtifactVideo),
    /// An out-of-root artifact read by the hardened artifact reader; render
    /// with `artifact_response::outcome_response`.
    Artifact(vst_artifacts::ReadOutcome),
}

/// Compute ETag header string: `"\"hex\""`
pub fn compute_etag(content: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    content.hash(&mut hasher);
    let hex = format!("{:016x}", hasher.finish());
    format!("\"{hex}\"")
}

/// Open without blocking (a FIFO returns at once), require a regular file on
/// the open fd, and read at most `HARD_LIMIT + 1` bytes however the file grows.
fn read_bounded(abs_path: &Path) -> Result<(Vec<u8>, u64), FileServingError> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(abs_path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                FileServingError::NotFound(abs_path.to_string_lossy().to_string())
            } else {
                FileServingError::Io(e)
            }
        })?;
    let meta = file.metadata()?;
    if !meta.file_type().is_file() {
        return Err(FileServingError::Unprocessable("Not a regular file".into()));
    }
    if meta.len() > HARD_LIMIT {
        return Err(FileServingError::TooLarge);
    }
    let mut buf = Vec::new();
    file.take(HARD_LIMIT + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > HARD_LIMIT {
        return Err(FileServingError::TooLarge);
    }
    let len = meta.len();
    Ok((buf, len))
}

/// Largest slice served for an open-ended / oversized-suffix range request.
pub const VIDEO_SLICE_CAP: u64 = 8 * 1024 * 1024;

/// MIME for a video path; the one table lives in `vst_artifacts::reader`.
fn video_mime(path: &Path) -> Option<&'static str> {
    vst_artifacts::reader::video_mime(path)
}

/// Outcome of parsing a `Range` header against a known length.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum RangeOutcome {
    /// No usable range (absent, malformed, multi-range, non-bytes): full 200.
    Full,
    /// Inclusive byte range to serve with 206.
    Partial { start: u64, end: u64 },
    /// Cannot be satisfied: 416 with `Content-Range: bytes */len`.
    Unsatisfiable,
}

/// Parse a single `bytes=a-b | a- | -n` range. Open-ended and suffix ranges are
/// capped to `VIDEO_SLICE_CAP` bytes (a valid, shorter 206 with the actual
/// Content-Range); closed ranges are honoured exactly (streaming bounds memory).
pub fn parse_range(header: Option<&str>, len: u64) -> RangeOutcome {
    let Some(h) = header else {
        return RangeOutcome::Full;
    };
    let Some(spec) = h.trim().strip_prefix("bytes=") else {
        return RangeOutcome::Full;
    };
    if spec.contains(',') || len == 0 {
        return RangeOutcome::Full;
    }
    let Some((a, b)) = spec.trim().split_once('-') else {
        return RangeOutcome::Full;
    };
    let (a, b) = (a.trim(), b.trim());
    let num = |x: &str| -> Option<u64> {
        if x.is_empty() || !x.bytes().all(|c| c.is_ascii_digit()) {
            None
        } else {
            x.parse().ok()
        }
    };
    match (a.is_empty(), b.is_empty()) {
        (true, true) => RangeOutcome::Full,
        // suffix: last n bytes
        (true, false) => match num(b) {
            None => RangeOutcome::Full,
            Some(0) => RangeOutcome::Unsatisfiable,
            Some(n) => {
                let n = n.min(len).min(VIDEO_SLICE_CAP);
                RangeOutcome::Partial {
                    start: len - n,
                    end: len - 1,
                }
            }
        },
        // open-ended
        (false, true) => match num(a) {
            None => RangeOutcome::Full,
            Some(s) if s >= len => RangeOutcome::Unsatisfiable,
            Some(s) => RangeOutcome::Partial {
                start: s,
                end: (len - 1).min(s.saturating_add(VIDEO_SLICE_CAP - 1)),
            },
        },
        (false, false) => match (num(a), num(b)) {
            (Some(s), Some(e)) if e >= s => {
                if s >= len {
                    RangeOutcome::Unsatisfiable
                } else {
                    RangeOutcome::Partial {
                        start: s,
                        end: e.min(len - 1),
                    }
                }
            }
            _ => RangeOutcome::Full,
        },
    }
}

/// Where range bytes come from: a path inside the root (re-opened and
/// re-validated against the ETag), or a descriptor the artifact gate already
/// validated.
pub enum VideoSource {
    Path(std::path::PathBuf),
    Fd(std::sync::Arc<std::fs::File>),
}

impl VideoSource {
    /// Produce the descriptor to stream from, proving the bytes still match
    /// the advertised `len` (and, for paths, the ETag). `Changed` otherwise.
    pub async fn open(
        &self,
        len: u64,
        etag: &str,
    ) -> Result<std::sync::Arc<std::fs::File>, FileServingError> {
        match self {
            VideoSource::Fd(f) => {
                let f = f.clone();
                let got = f.metadata()?.len();
                if got != len {
                    return Err(FileServingError::Changed);
                }
                Ok(f)
            }
            VideoSource::Path(p) => {
                let owned = p.clone();
                let etag = etag.to_string();
                tokio::task::spawn_blocking(move || {
                    use std::os::unix::fs::OpenOptionsExt;
                    let file = std::fs::OpenOptions::new()
                        .read(true)
                        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
                        .open(&owned)
                        .map_err(|e| {
                            if e.kind() == std::io::ErrorKind::NotFound {
                                FileServingError::NotFound(owned.to_string_lossy().to_string())
                            } else {
                                FileServingError::Io(e)
                            }
                        })?;
                    let meta = file.metadata()?;
                    if !meta.file_type().is_file() {
                        return Err(FileServingError::Unprocessable("Not a regular file".into()));
                    }
                    if meta.len() != len || video_etag(&meta) != etag {
                        return Err(FileServingError::Changed);
                    }
                    Ok(std::sync::Arc::new(file))
                })
                .await
                .map_err(|e| FileServingError::Io(std::io::Error::other(e)))?
            }
        }
    }
}

/// Stream `len` bytes from `start` of `file` with positional reads in
/// `STREAM_CHUNK` pieces: memory per request is one chunk, never the range. A
/// file that shrinks mid-stream aborts the body (the connection resets).
pub fn stream_range(file: std::sync::Arc<std::fs::File>, start: u64, len: u64) -> Body {
    const STREAM_CHUNK: u64 = 256 * 1024;
    let s = futures::stream::unfold((file, start, len), |(file, pos, rem)| async move {
        if rem == 0 {
            return None;
        }
        let want = rem.min(STREAM_CHUNK) as usize;
        let f = file.clone();
        let read = tokio::task::spawn_blocking(move || {
            use std::os::unix::fs::FileExt;
            let mut buf = vec![0u8; want];
            let n = f.read_at(&mut buf, pos)?;
            buf.truncate(n);
            Ok::<_, std::io::Error>(buf)
        })
        .await;
        match read {
            Ok(Ok(b)) if !b.is_empty() => {
                let n = b.len() as u64;
                Some((Ok(Bytes::from(b)), (file, pos + n, rem - n)))
            }
            Ok(Ok(_)) => Some((
                Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "file shrank while streaming",
                )),
                (file, pos, 0),
            )),
            Ok(Err(e)) => Some((Err(e), (file, pos, 0))),
            Err(e) => Some((Err(std::io::Error::other(e)), (file, pos, 0))),
        }
    });
    Body::from_stream(s)
}

/// Read the artifact the gate resolved (`Gated::Artifact(id)`): a registered
/// video (picked by the extension of the REQUESTED path) keeps its validated
/// descriptor via `open_video` so ranges never re-open by path; anything else
/// is the normal `read_content` outcome. All reads go through the hardened
/// artifact reader.
pub async fn read_gated_artifact(
    artifacts: &vst_artifacts::ArtifactsHandle,
    id: &str,
    requested_path: &str,
) -> FileResponse {
    if video_mime(Path::new(requested_path)).is_some() {
        return match artifacts.open_video(id).await {
            Ok(v) => FileResponse::ArtifactVideo(v),
            Err(outcome) => FileResponse::Artifact(outcome),
        };
    }
    FileResponse::Artifact(artifacts.read_content(id).await)
}

fn video_etag(meta: &std::fs::Metadata) -> String {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("\"{:x}-{:x}\"", meta.len(), mtime)
}

pub async fn read_file_response(abs_path: &Path) -> Result<FileResponse, FileServingError> {
    if let Some(mime) = video_mime(abs_path) {
        let owned = abs_path.to_path_buf();
        let meta = tokio::task::spawn_blocking(move || std::fs::metadata(&owned))
            .await
            .map_err(|e| FileServingError::Io(std::io::Error::other(e)))?
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    FileServingError::NotFound(abs_path.to_string_lossy().to_string())
                } else {
                    FileServingError::Io(e)
                }
            })?;
        if !meta.is_file() {
            return Err(FileServingError::Unprocessable("Not a regular file".into()));
        }
        return Ok(FileResponse::Video {
            mime: mime.to_string(),
            path: abs_path.to_path_buf(),
            len: meta.len(),
            etag: video_etag(&meta),
        });
    }

    let owned = abs_path.to_path_buf();
    let (buf, len) = tokio::task::spawn_blocking(move || read_bounded(&owned))
        .await
        .map_err(|e| FileServingError::Io(std::io::Error::other(e)))??;
    let meta_len = len;

    let ext = abs_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let image_mime = match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => None,
    };

    if let Some(mime) = image_mime {
        return Ok(FileResponse::Image {
            mime: mime.to_string(),
            content: buf,
        });
    }

    // Binary detection: check null byte in first 8KB
    let sample_len = buf.len().min(8192);
    let is_binary = buf[..sample_len].contains(&0);
    if is_binary && meta_len > BINARY_LIMIT {
        return Err(FileServingError::BinaryTooLarge);
    }

    let etag = compute_etag(&buf);
    let text = String::from_utf8_lossy(&buf).to_string();

    Ok(FileResponse::Text {
        etag,
        content: text,
    })
}

/// Error shape of the file routes: status plus `{ "error": … }`.
pub type RenderError = (StatusCode, Json<serde_json::Value>);

fn render_err(status: StatusCode, msg: &str) -> RenderError {
    (status, Json(serde_json::json!({ "error": msg })))
}

/// Map a serving failure to a response. `NotFound` is a generic 404: the
/// message never carries an absolute path.
fn io_err(e: FileServingError) -> RenderError {
    match e {
        FileServingError::NotFound(_) => render_err(StatusCode::NOT_FOUND, "File not found"),
        FileServingError::TooLarge | FileServingError::BinaryTooLarge => {
            render_err(StatusCode::UNPROCESSABLE_ENTITY, &e.to_string())
        }
        FileServingError::Changed => render_err(StatusCode::PRECONDITION_FAILED, &e.to_string()),
        other => render_err(StatusCode::INTERNAL_SERVER_ERROR, &other.to_string()),
    }
}

/// Render a [`FileResponse`] for all four file handlers (project/worktree
/// get-file and the two LSP external-file routes). `harden` adds the raw-file
/// security headers to text/image/video bodies; artifact outcomes carry their
/// own via `outcome_response`.
pub async fn render_file_response(
    resp: FileResponse,
    headers: &HeaderMap,
    method: &Method,
    harden: fn(Response) -> Response,
) -> Result<Response, RenderError> {
    use axum::response::IntoResponse;
    match resp {
        FileResponse::Text { etag, content } => Ok(harden(
            (
                [
                    (header::ETAG, etag),
                    (
                        header::CONTENT_TYPE,
                        "text/plain; charset=utf-8".to_string(),
                    ),
                ],
                content,
            )
                .into_response(),
        )),
        FileResponse::Image { mime, content } => Ok(harden(
            ([(header::CONTENT_TYPE, mime)], content).into_response(),
        )),
        FileResponse::Video {
            mime,
            path,
            len,
            etag,
        } => video_range_response(headers, method, mime, VideoSource::Path(path), len, etag)
            .await
            .map(harden),
        FileResponse::ArtifactVideo(v) => video_range_response(
            headers,
            method,
            v.mime.to_string(),
            VideoSource::Fd(v.file),
            v.len,
            v.etag,
        )
        .await
        .map(harden),
        FileResponse::Artifact(outcome) => Ok(crate::artifact_response::outcome_response(outcome)),
    }
}

/// `If-None-Match` uses the weak comparison: `W/"x"` and `"x"` both match.
pub fn if_none_match_matches(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value.split(',').any(|candidate| {
                let candidate = candidate.trim().trim_start_matches("W/");
                candidate == "*" || candidate == etag
            })
        })
}

/// Render a video honouring `If-None-Match` / `Range` / `If-Range`. HEAD never opens the file
/// (headers carry the planned `Content-Length`); GET streams only the planned
/// slice from a descriptor re-validated against `len`/`etag`.
pub async fn video_range_response(
    headers: &HeaderMap,
    method: &Method,
    mime: String,
    src: VideoSource,
    len: u64,
    etag: String,
) -> Result<Response, RenderError> {
    let if_range_ok = headers
        .get(header::IF_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim() == etag)
        .unwrap_or(true);
    let range_hdr = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let outcome = if if_range_ok {
        parse_range(range_hdr, len)
    } else {
        RangeOutcome::Full
    };
    let head = method == Method::HEAD;
    let builder = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        // Re-rendered videos keep their name: revalidate by ETag, never guess freshness.
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::ETAG, etag.clone());
    // Decided before `Range` (RFC 9110): the viewer's copy is current.
    if if_none_match_matches(headers, &etag) {
        return builder
            .status(StatusCode::NOT_MODIFIED)
            .body(Body::empty())
            .map_err(|e| render_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()));
    }
    let (builder, start, n) = match outcome {
        RangeOutcome::Unsatisfiable => {
            return builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Body::empty())
                .map_err(|e| render_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()));
        }
        RangeOutcome::Partial { start, end } => {
            let n = end - start + 1;
            (
                builder
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}")),
                start,
                n,
            )
        }
        RangeOutcome::Full => (builder.status(StatusCode::OK), 0, len),
    };
    let builder = builder.header(header::CONTENT_LENGTH, n);
    let body = if head || n == 0 {
        Body::empty()
    } else {
        let file = src.open(len, &etag).await.map_err(io_err)?;
        stream_range(file, start, n)
    };
    builder
        .body(body)
        .map_err(|e| render_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))
}

#[cfg(test)]
mod range_tests {
    use super::*;

    fn p(h: &str, len: u64) -> RangeOutcome {
        parse_range(Some(h), len)
    }

    #[test]
    fn absent_and_malformed_are_full() {
        assert_eq!(parse_range(None, 100), RangeOutcome::Full);
        assert_eq!(p("items=0-1", 100), RangeOutcome::Full);
        assert_eq!(p("bytes=abc", 100), RangeOutcome::Full);
        assert_eq!(p("bytes=-", 100), RangeOutcome::Full);
        assert_eq!(p("bytes=5-2", 100), RangeOutcome::Full);
        assert_eq!(p("bytes=0-1,5-6", 100), RangeOutcome::Full);
        assert_eq!(p("bytes=0-1", 0), RangeOutcome::Full);
    }

    #[test]
    fn closed_open_and_suffix() {
        assert_eq!(
            p("bytes=0-9", 100),
            RangeOutcome::Partial { start: 0, end: 9 }
        );
        assert_eq!(
            p("bytes=90-500", 100),
            RangeOutcome::Partial { start: 90, end: 99 }
        );
        assert_eq!(
            p("bytes=10-", 100),
            RangeOutcome::Partial { start: 10, end: 99 }
        );
        assert_eq!(
            p("bytes=-20", 100),
            RangeOutcome::Partial { start: 80, end: 99 }
        );
        assert_eq!(
            p("bytes=-500", 100),
            RangeOutcome::Partial { start: 0, end: 99 }
        );
    }

    #[test]
    fn open_ended_is_capped() {
        let len = VIDEO_SLICE_CAP * 3;
        assert_eq!(
            p("bytes=0-", len),
            RangeOutcome::Partial {
                start: 0,
                end: VIDEO_SLICE_CAP - 1
            }
        );
    }

    #[test]
    fn unsatisfiable() {
        assert_eq!(p("bytes=100-", 100), RangeOutcome::Unsatisfiable);
        assert_eq!(p("bytes=200-300", 100), RangeOutcome::Unsatisfiable);
        assert_eq!(p("bytes=-0", 100), RangeOutcome::Unsatisfiable);
    }

    #[test]
    fn video_mimes() {
        assert_eq!(video_mime(Path::new("a.mp4")), Some("video/mp4"));
        assert_eq!(video_mime(Path::new("a.WEBM")), Some("video/webm"));
        assert_eq!(video_mime(Path::new("a.mov")), Some("video/quicktime"));
        assert_eq!(video_mime(Path::new("a.txt")), None);
    }
}

#[cfg(test)]
mod render_tests {
    use super::*;

    fn harden(r: Response) -> Response {
        r
    }

    fn fixture(n: usize) -> (tempfile::TempDir, std::path::PathBuf, Vec<u8>) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.mp4");
        let body: Vec<u8> = (0..n).map(|i| (i % 251) as u8).collect();
        std::fs::write(&p, &body).unwrap();
        (dir, p, body)
    }

    async fn video(p: &Path) -> FileResponse {
        read_file_response(p).await.unwrap()
    }

    async fn render(resp: FileResponse, hdrs: &[(&str, &str)], method: Method) -> Response {
        let mut h = HeaderMap::new();
        for (k, v) in hdrs {
            h.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        render_file_response(resp, &h, &method, harden)
            .await
            .unwrap()
    }

    async fn bytes(r: Response) -> Vec<u8> {
        axum::body::to_bytes(r.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec()
    }

    fn hv(r: &Response, k: header::HeaderName) -> &str {
        r.headers().get(k).unwrap().to_str().unwrap()
    }

    #[tokio::test]
    async fn in_root_mp4_is_video_and_206_has_headers() {
        let (_d, p, body) = fixture(200);
        let v = video(&p).await;
        assert!(matches!(v, FileResponse::Video { .. }));
        let r = render(v, &[("range", "bytes=10-19")], Method::GET).await;
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(hv(&r, header::CONTENT_RANGE), "bytes 10-19/200");
        assert_eq!(hv(&r, header::CONTENT_LENGTH), "10");
        assert_eq!(hv(&r, header::ACCEPT_RANGES), "bytes");
        assert_eq!(hv(&r, header::CONTENT_TYPE), "video/mp4");
        assert_eq!(bytes(r).await, body[10..20]);
    }

    #[tokio::test]
    async fn no_range_streams_full_200() {
        let (_d, p, body) = fixture(700_000);
        let r = render(video(&p).await, &[], Method::GET).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(hv(&r, header::CONTENT_LENGTH), "700000");
        assert_eq!(bytes(r).await, body);
    }

    #[tokio::test]
    async fn if_range_mismatch_is_full_200_and_match_is_206() {
        let (_d, p, body) = fixture(100);
        let v = video(&p).await;
        let etag = match &v {
            FileResponse::Video { etag, .. } => etag.clone(),
            _ => unreachable!(),
        };
        let r = render(
            v,
            &[("range", "bytes=0-9"), ("if-range", "\"stale\"")],
            Method::GET,
        )
        .await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(bytes(r).await, body);
        let r = render(
            video(&p).await,
            &[("range", "bytes=0-9"), ("if-range", &etag)],
            Method::GET,
        )
        .await;
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
    }

    #[tokio::test]
    async fn matching_if_none_match_is_304_without_a_body() {
        let (_d, p, _) = fixture(100);
        let v = video(&p).await;
        let etag = match &v {
            FileResponse::Video { etag, .. } => etag.clone(),
            _ => unreachable!(),
        };
        let headers = [("if-none-match", etag.as_str()), ("range", "bytes=0-9")];
        let r = render(v, &headers, Method::GET).await;
        assert_eq!(r.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(hv(&r, header::ETAG), etag);
        assert!(bytes(r).await.is_empty());
    }

    #[tokio::test]
    async fn unsatisfiable_is_416_with_star_range() {
        let (_d, p, _) = fixture(100);
        let r = render(video(&p).await, &[("range", "bytes=500-")], Method::GET).await;
        assert_eq!(r.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(hv(&r, header::CONTENT_RANGE), "bytes */100");
        assert!(bytes(r).await.is_empty());
    }

    #[tokio::test]
    async fn head_has_planned_length_and_no_body_and_never_opens() {
        let (_d, p, _) = fixture(100);
        let r = render(video(&p).await, &[], Method::HEAD).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(hv(&r, header::CONTENT_LENGTH), "100");
        assert!(bytes(r).await.is_empty());
        let r = render(video(&p).await, &[("range", "bytes=5-14")], Method::HEAD).await;
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(hv(&r, header::CONTENT_LENGTH), "10");
        assert!(bytes(r).await.is_empty());
        // Deleted file: HEAD still answers from the planned headers (no read).
        let v = video(&p).await;
        std::fs::remove_file(&p).unwrap();
        let r = render(v, &[], Method::HEAD).await;
        assert_eq!(r.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn empty_file_is_200_zero_length() {
        let (_d, p, _) = fixture(0);
        let r = render(video(&p).await, &[("range", "bytes=0-9")], Method::GET).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(hv(&r, header::CONTENT_LENGTH), "0");
        assert!(bytes(r).await.is_empty());
    }

    #[tokio::test]
    async fn closed_range_is_honoured_exactly() {
        let len = VIDEO_SLICE_CAP * 2;
        let (_d, p, _) = fixture(len as usize);
        let r = render(
            video(&p).await,
            &[("range", &format!("bytes=0-{}", len - 1))],
            Method::HEAD,
        )
        .await;
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            hv(&r, header::CONTENT_RANGE),
            format!("bytes 0-{}/{len}", len - 1)
        );
    }

    #[tokio::test]
    async fn changed_file_is_412_not_stale_bytes() {
        let (_d, p, _) = fixture(100);
        let v = video(&p).await;
        std::fs::write(&p, vec![1u8; 150]).unwrap();
        let err = render_file_response(v, &HeaderMap::new(), &Method::GET, harden)
            .await
            .unwrap_err();
        assert_eq!(err.0, StatusCode::PRECONDITION_FAILED);
    }

    #[tokio::test]
    async fn a_60mb_video_serves_first_middle_and_suffix_ranges() {
        use std::os::unix::fs::FileExt;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("big.mp4");
        let len: u64 = 60 * 1024 * 1024;
        let f = std::fs::File::create(&p).unwrap();
        f.set_len(len).unwrap();
        f.write_all_at(b"head", 0).unwrap();
        f.write_all_at(b"midl", len / 2).unwrap();
        f.write_all_at(b"tail", len - 4).unwrap();

        let artifact = || {
            FileResponse::ArtifactVideo(vst_artifacts::ArtifactVideo {
                file: std::sync::Arc::new(std::fs::File::open(&p).unwrap()),
                mime: "video/mp4",
                len,
                etag: "\"e\"".into(),
            })
        };
        let ranges = [
            ("bytes=0-3".to_string(), b"head"),
            (format!("bytes={}-{}", len / 2, len / 2 + 3), b"midl"),
            ("bytes=-4".to_string(), b"tail"),
        ];
        for (range, want) in ranges {
            for resp in [video(&p).await, artifact()] {
                let r = render(resp, &[("range", &range)], Method::GET).await;
                assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT, "{range}");
                assert_eq!(bytes(r).await, want, "{range}");
            }
        }
    }

    #[tokio::test]
    async fn symlink_is_refused_by_nofollow() {
        let (d, p, _) = fixture(100);
        let v = video(&p).await;
        let link = d.path().join("l.mp4");
        std::fs::remove_file(&p).unwrap();
        std::fs::write(&link, vec![0u8; 100]).unwrap();
        std::os::unix::fs::symlink(&link, &p).unwrap();
        let err = render_file_response(v, &HeaderMap::new(), &Method::GET, harden)
            .await
            .unwrap_err();
        assert_ne!(err.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn over_cap_is_too_large_and_missing_is_generic_404() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("big.txt");
        let f = std::fs::File::create(&p).unwrap();
        f.set_len(HARD_LIMIT + 1).unwrap();
        assert!(matches!(
            read_file_response(&p).await,
            Err(FileServingError::TooLarge)
        ));
        let (st, body) = io_err(FileServingError::NotFound("/abs/secret/a.mp4".into()));
        assert_eq!(st, StatusCode::NOT_FOUND);
        assert!(!body.0.to_string().contains("/abs"));
        assert_eq!(
            io_err(FileServingError::TooLarge).0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}

#[cfg(test)]
mod artifact_video_tests {
    use super::*;

    #[tokio::test]
    async fn fd_source_streams_positionally_and_detects_resize() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.mp4");
        let body: Vec<u8> = (0..200u8).collect();
        std::fs::write(&p, &body).unwrap();
        let f = std::sync::Arc::new(std::fs::File::open(&p).unwrap());
        let src = VideoSource::Fd(f);
        let fd = src.open(200, "").await.unwrap();
        let b = axum::body::to_bytes(stream_range(fd, 10, 10), usize::MAX)
            .await
            .unwrap();
        assert_eq!(b[..], body[10..20]);
        assert!(matches!(
            src.open(150, "").await,
            Err(FileServingError::Changed)
        ));
    }
}
