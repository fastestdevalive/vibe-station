//! What a loopback port is, for the daemon's port tunnel: one of the registry's
//! listeners, another vibe-station daemon, or a server of the user's.

use std::collections::HashMap;
use std::future::Future;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use http_body_util::{BodyExt, Empty, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio::time::Instant;

use crate::conn::SocketGuard;
use crate::proxy::connect_any;
use crate::{BrowserRegistry, TargetKind};

const CONNECT_LIMIT: Duration = Duration::from_secs(5);
const PROBE_LIMIT: Duration = Duration::from_secs(1);
const DAEMON_KEPT: Duration = Duration::from_secs(30);
/// "Not a daemon" ages fast: one may start on the port next, or was slow to answer.
const OTHER_KEPT: Duration = Duration::from_secs(2);
const PROBE_BODY_CAP: usize = 4 * 1024;

/// Whose listener a port is.
pub enum PortKind {
    /// Not one of the registry's.
    Other,
    /// A registry listener that must never be tunnelled.
    Own,
    /// A live report listener.
    Report(ReportUse),
}

/// Keeps a report target from being swept as idle while held.
pub struct ReportUse {
    target_id: String,
    _guard: SocketGuard,
}

impl ReportUse {
    pub fn target_id(&self) -> &str {
        &self.target_id
    }
}

impl BrowserRegistry {
    /// The kind and the activity guard are taken in one step under the registry
    /// lock, so a report cannot be swept in between. The lock is also held while
    /// a new listener is bound, so a new one is never reported as `Other`.
    pub async fn port_kind(&self, port: u16) -> PortKind {
        let inner = self.inner.lock().await;
        let Some((id, target)) = inner.targets.iter().find(|(_, t)| t.port() == port) else {
            return PortKind::Other;
        };
        match &target.kind {
            TargetKind::Report(ctx) => PortKind::Report(ReportUse {
                target_id: id.clone(),
                _guard: ctx.activity.socket(),
            }),
            TargetKind::Dev(_) => PortKind::Own,
        }
    }
}

/// Connect to this machine's `port`: `127.0.0.1`, then `::1`. `None` when
/// nothing listens.
pub async fn connect_loopback(port: u16) -> Option<TcpStream> {
    let addrs = [
        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
    ];
    let stream = tokio::time::timeout(CONNECT_LIMIT, connect_any(&addrs))
        .await
        .ok()?
        .ok()?;
    // Small writes must not wait for the server's acknowledgement.
    let _ = stream.set_nodelay(true);
    // A free ephemeral port can connect to itself.
    (stream.local_addr().ok()? != stream.peer_addr().ok()?).then_some(stream)
}

type Answer = Arc<Mutex<Option<(Instant, bool)>>>;

fn is_fresh((at, daemon): (Instant, bool)) -> bool {
    at.elapsed() < if daemon { DAEMON_KEPT } else { OTHER_KEPT }
}

/// Asks a server whether it is a vibe-station daemon. A yes is kept 30 s
/// per address, a no 2 s, and callers of one address share one request.
#[derive(Default)]
pub struct DaemonProbe {
    answers: StdMutex<HashMap<SocketAddr, Answer>>,
}

impl DaemonProbe {
    pub async fn is_daemon(&self, addr: SocketAddr) -> bool {
        let slot = {
            let mut answers = self.answers.lock().unwrap_or_else(|e| e.into_inner());
            // Drop old answers nobody is waiting on.
            answers.retain(|_, slot| {
                Arc::strong_count(slot) > 1
                    || slot.try_lock().is_ok_and(|kept| kept.is_some_and(is_fresh))
            });
            answers.entry(addr).or_default().clone()
        };
        let mut kept = slot.lock().await;
        if let Some((_, daemon)) = kept.filter(|answer| is_fresh(*answer)) {
            return daemon;
        }
        let daemon = tokio::time::timeout(PROBE_LIMIT, ask(addr))
            .await
            .ok()
            .flatten()
            .unwrap_or(false);
        *kept = Some((Instant::now(), daemon));
        daemon
    }
}

/// `GET /health` as every version of the vibe-station daemon answers it.
async fn ask(addr: SocketAddr) -> Option<bool> {
    let stream = TcpStream::connect(addr).await.ok()?;
    get_once(stream, "/health", |response| async {
        if !response.status().is_success() {
            return Some(false);
        }
        let body = Limited::new(response.into_body(), PROBE_BODY_CAP)
            .collect()
            .await
            .ok()?
            .to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).ok()?;
        Some(
            ["ok", "version", "port", "uptime"]
                .iter()
                .all(|k| json.get(k).is_some()),
        )
    })
    .await
}

/// One `GET` on a connected socket; redirects are not followed. The connection
/// is driven here, so nothing outlives the caller's time limit.
pub(crate) async fn get_once<T, F: Future<Output = Option<T>>>(
    stream: TcpStream,
    path: &str,
    read: impl FnOnce(Response<Incoming>) -> F,
) -> Option<T> {
    let port = stream.peer_addr().ok()?.port();
    let (mut sender, connection) = hyper::client::conn::http1::Builder::new()
        .max_buf_size(8 * 1024)
        .handshake::<_, Empty<Bytes>>(TokioIo::new(stream))
        .await
        .ok()?;
    let request = Request::get(path)
        .header("host", format!("localhost:{port}"))
        .header("connection", "close")
        .body(Empty::new())
        .ok()?;
    let answer = async { read(sender.send_request(request).await.ok()?).await };
    tokio::pin!(answer);
    tokio::select! {
        biased;
        found = &mut answer => found,
        _ = connection => answer.await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BoxPageFuture, PageFile, PageFileReader, PageGrant, PageReadError, IDLE_LIMIT};
    use vst_types::artifacts::{ScopeKey, ScopeKind};

    struct NoFiles;

    impl PageFileReader for NoFiles {
        fn open_page_file<'a>(
            &'a self,
            _: ScopeKey,
            _: PageGrant,
            _: String,
            _: bool,
        ) -> BoxPageFuture<'a, Result<PageFile, PageReadError>> {
            Box::pin(async { Err(PageReadError::NotFound) })
        }
    }

    #[tokio::test]
    async fn a_report_in_use_is_not_swept() {
        let later = Arc::new(StdMutex::new(Duration::ZERO));
        let clock = {
            let later = later.clone();
            let start = std::time::Instant::now();
            Arc::new(move || start + *later.lock().unwrap())
        };
        let (_network, rx) = tokio::sync::watch::channel(false);
        let registry = BrowserRegistry::new(rx, Arc::new(NoFiles)).with_clock(clock);
        let scope = ScopeKey {
            scope_kind: ScopeKind::Project,
            scope_id: "p".into(),
        };
        let grant = PageGrant {
            document_rel_path: "r.html".into(),
            document_path: "/tmp/r.html".into(),
            scope_root: None,
            artifact_id: None,
        };
        let target = registry.create_report_target(scope, grant, None).await;
        let port = target.unwrap().port;

        let PortKind::Report(in_use) = registry.port_kind(port).await else {
            panic!("a report listener");
        };
        *later.lock().unwrap() = IDLE_LIMIT * 2;
        registry.sweep_idle().await;
        assert_eq!(registry.list_targets().await.len(), 1);

        drop(in_use);
        *later.lock().unwrap() = IDLE_LIMIT * 4;
        registry.sweep_idle().await;
        assert!(registry.list_targets().await.is_empty());
        assert!(matches!(registry.port_kind(port).await, PortKind::Other));
    }

    /// Answers one request on `listener` with `body`.
    async fn answer(listener: tokio::net::TcpListener, body: &str) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = socket.read(&mut [0; 1024]).await.unwrap();
        let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", body.len());
        socket.write_all((head + body).as_bytes()).await.unwrap();
    }

    #[tokio::test]
    async fn a_daemon_that_takes_over_a_port_is_noticed() {
        let probe = DaemonProbe::default();
        let app = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = app.local_addr().unwrap();
        let (is_daemon, ()) = tokio::join!(probe.is_daemon(addr), answer(app, "{}"));
        assert!(!is_daemon);

        tokio::time::pause();
        tokio::time::advance(OTHER_KEPT).await;
        tokio::time::resume();
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.set_reuseaddr(true).unwrap();
        socket.bind(addr).unwrap();
        // What the oldest daemons answer: no `bootId`.
        let health = r#"{"ok":true,"version":"0.0.1","port":1,"uptime":1}"#;
        let daemon = answer(socket.listen(1).unwrap(), health);
        let (is_daemon, ()) = tokio::join!(probe.is_daemon(addr), daemon);
        assert!(is_daemon);
        assert!(probe.is_daemon(addr).await, "kept, nobody answers now");
    }
}
