//! Listener lifecycle shared by both listener kinds: bind (reusing a port),
//! follow network access, and close live connections on removal. Also the
//! idle tracking the sweep reads.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;

/// How long `stop` waits for connections to close before the port is reused.
const CLOSE_WAIT: Duration = Duration::from_secs(1);

/// The registry's time source (injected by tests).
pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

/// Last activity and open WebSockets of one target.
pub(crate) struct Activity {
    clock: Clock,
    last: Mutex<Instant>,
    sockets: AtomicUsize,
}

impl Activity {
    pub(crate) fn new(clock: Clock) -> Arc<Self> {
        let now = clock();
        Arc::new(Self {
            clock,
            last: Mutex::new(now),
            sockets: AtomicUsize::new(0),
        })
    }

    pub(crate) fn touch(&self) {
        let now = (self.clock)();
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = now;
    }

    pub(crate) fn idle_for(&self, limit: Duration) -> bool {
        let last = *self.last.lock().unwrap_or_else(|e| e.into_inner());
        self.sockets.load(Ordering::SeqCst) == 0
            && (self.clock)().saturating_duration_since(last) >= limit
    }

    /// Counts as active until the guard drops.
    pub(crate) fn socket(self: &Arc<Self>) -> SocketGuard {
        self.sockets.fetch_add(1, Ordering::SeqCst);
        SocketGuard(self.clone())
    }
}

pub(crate) struct SocketGuard(Arc<Activity>);

impl Drop for SocketGuard {
    fn drop(&mut self) {
        self.0.touch();
        self.0.sockets.fetch_sub(1, Ordering::SeqCst);
    }
}

/// What ends one accepted connection: its target going away, or network access
/// being turned off for an off-machine peer. Holding it keeps `stop` waiting.
#[derive(Clone)]
pub(crate) struct Lifetime {
    shutdown: watch::Receiver<bool>,
    network: watch::Receiver<bool>,
    peer: IpAddr,
}

impl Lifetime {
    /// Run `work` until it finishes or the connection must close (which drops
    /// it, and with it the socket).
    pub(crate) async fn run(mut self, work: impl Future<Output = ()>) {
        let off_machine = !self.peer.to_canonical().is_loopback();
        let removed = async {
            // A dropped sender also means the target is gone.
            let _ = self.shutdown.wait_for(|stop| *stop).await;
        };
        let revoked = async {
            if !off_machine || self.network.wait_for(|on| !*on).await.is_err() {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            () = removed => {}
            () = revoked => {}
            () = work => {}
        }
    }
}

/// Handle to one listening task. Dropping it closes the listener and its
/// connections; [`stop`] also waits for them.
///
/// [`stop`]: ListenerHandle::stop
pub(crate) struct ListenerHandle {
    port: u16,
    shutdown: watch::Sender<bool>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl ListenerHandle {
    pub(crate) fn port(&self) -> u16 {
        self.port
    }

    pub(crate) async fn stop(&self) {
        let _ = self.shutdown.send(true);
        let handle = self.join.lock().ok().and_then(|mut g| g.take());
        if let Some(handle) = handle {
            let _ = handle.await;
        }
        if tokio::time::timeout(CLOSE_WAIT, self.shutdown.closed())
            .await
            .is_err()
        {
            tracing::warn!(
                "[vst-browser] connections on port {} did not close",
                self.port
            );
        }
    }
}

impl Drop for ListenerHandle {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
    }
}

fn bind_host(enabled: bool) -> &'static str {
    if enabled {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    }
}

/// Opt-in fixed window for listener ports (`VST_BROWSER_PORT_RANGE=start-end`),
/// for hosts where only published ports are reachable (the Docker sandbox).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PortRange {
    start: u16,
    end: u16,
}

impl PortRange {
    /// Parse `start-end` (inclusive, non-zero, `start <= end`).
    pub fn parse(value: &str) -> Option<Self> {
        let (start, end) = value.trim().split_once('-')?;
        let start: u16 = start.trim().parse().ok()?;
        let end: u16 = end.trim().parse().ok()?;
        (start != 0 && start <= end).then_some(Self { start, end })
    }

    fn contains(self, port: u16) -> bool {
        (self.start..=self.end).contains(&port)
    }
}

/// Without a range: `preferred_port`, else an ephemeral port. With one: the
/// preferred port when it is inside, else the lowest free port of the range.
async fn bind_listener(
    host: &str,
    preferred_port: Option<u16>,
    range: Option<PortRange>,
) -> std::io::Result<TcpListener> {
    let preferred = preferred_port.filter(|p| range.map_or(true, |r| r.contains(*p)));
    if let Some(port) = preferred {
        match TcpListener::bind((host, port)).await {
            Ok(l) => return Ok(l),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {}
            Err(e) => return Err(e),
        }
    }
    let Some(range) = range else {
        return TcpListener::bind((host, 0)).await;
    };
    for port in range.start..=range.end {
        match TcpListener::bind((host, port)).await {
            Ok(l) => return Ok(l),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {}
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AddrInUse,
        format!(
            "no free listener port in range {}-{}",
            range.start, range.end
        ),
    ))
}

/// Bind and spawn a listener. Tries `preferred_port` first (a stable origin
/// keeps `localStorage`), see [`bind_listener`] for the fallback.
pub(crate) async fn spawn_listener<F, Fut>(
    network: watch::Receiver<bool>,
    preferred_port: Option<u16>,
    range: Option<PortRange>,
    serve: F,
) -> std::io::Result<ListenerHandle>
where
    F: Fn(TcpStream, SocketAddr, Lifetime) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let host = bind_host(*network.borrow());
    let listener = bind_listener(host, preferred_port, range).await?;
    let port = listener.local_addr()?.port();
    let (shutdown, shutdown_rx) = watch::channel(false);
    let join = tokio::spawn(supervise(listener, port, network, shutdown_rx, serve));
    Ok(ListenerHandle {
        port,
        shutdown,
        join: Mutex::new(Some(join)),
    })
}

async fn supervise<F, Fut>(
    mut listener: TcpListener,
    port: u16,
    network: watch::Receiver<bool>,
    mut shutdown: watch::Receiver<bool>,
    serve: F,
) where
    F: Fn(TcpStream, SocketAddr, Lifetime) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let mut changes = network.clone();
    let mut network_alive = true;
    let lifetime_shutdown = shutdown.clone();
    loop {
        // Its own future: `wait_for`'s guard is not `Send`.
        let stopped = async {
            let _ = shutdown.wait_for(|stop| *stop).await;
        };
        tokio::select! {
            () = stopped => return,
            res = changes.changed(), if network_alive => {
                if res.is_err() {
                    // `NetworkControl` sender went away (tests/daemon teardown):
                    // stop watching and keep serving on the current bind host.
                    network_alive = false;
                    continue;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, peer)) => {
                        let lifetime = Lifetime {
                            shutdown: lifetime_shutdown.clone(),
                            network: network.clone(),
                            peer: peer.ip(),
                        };
                        tokio::spawn(serve(stream, peer, lifetime));
                    }
                    Err(e) => {
                        tracing::debug!("[vst-browser] accept error: {e}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
                continue;
            }
        }
        // Network access changed: rebind the same port on the new host. The old
        // listener must be dropped first.
        let enabled = *changes.borrow_and_update();
        drop(listener);
        let (host, previous) = (bind_host(enabled), bind_host(!enabled));
        listener = match TcpListener::bind((host, port)).await {
            Ok(l) => l,
            Err(e) => {
                tracing::warn!("[vst-browser] rebind {host}:{port} failed: {e}");
                match TcpListener::bind((previous, port)).await {
                    Ok(l) => l,
                    Err(e) => {
                        tracing::error!(
                            "[vst-browser] rollback bind {previous}:{port} failed: {e}"
                        );
                        return;
                    }
                }
            }
        };
    }
}
