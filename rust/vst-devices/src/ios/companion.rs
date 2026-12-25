//! One idb_companion process and the gRPC channel to it over a Unix socket.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use hyper_util::rt::TokioIo;
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tonic::client::Grpc;
use tonic::codec::{ProstCodec, Streaming};
use tonic::codegen::http::uri::PathAndQuery;
use tonic::transport::{Channel, Endpoint, Uri};
use tonic::{Request, Status};
use tower::service_fn;

use crate::error::{DeviceError, Result};
use crate::helpers::{Helpers, Recorded};

/// macOS caps a Unix socket path at 104 bytes.
const MAX_SOCKET_PATH: usize = 100;
const START_TIMEOUT: Duration = Duration::from_secs(20);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_MESSAGE: usize = 64 << 20;

fn failed(what: impl std::fmt::Display) -> DeviceError {
    DeviceError::Failed(format!("idb_companion {what}"))
}

/// A short private path: inside the data dir when it fits, else the temp dir.
fn socket_path(run_dir: &Path, udid: &str) -> Result<PathBuf> {
    let short = udid.get(..8).unwrap_or(udid);
    let mut path = run_dir.join(format!("idb-{short}.sock"));
    let dir = if path.as_os_str().len() > MAX_SOCKET_PATH {
        let dir = std::env::temp_dir().join("vst-idb");
        path = dir.join(format!("{short}.sock"));
        dir
    } else {
        run_dir.to_path_buf()
    };
    std::fs::create_dir_all(&dir)
        .and_then(|()| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)))
        .map_err(|e| failed(format!("socket folder: {e}")))?;
    Ok(path)
}

pub(super) struct Companion {
    child: tokio::sync::Mutex<Child>,
    _record: Option<Recorded>,
    socket: PathBuf,
    channel: Channel,
}

impl Companion {
    pub async fn start(
        udid: &str,
        binary: &Path,
        run_dir: &Path,
        helpers: Arc<Helpers>,
    ) -> Result<Self> {
        let socket = socket_path(run_dir, udid)?;
        // A stale socket would look ready.
        let _ = std::fs::remove_file(&socket);
        let log = std::fs::File::create(socket.with_extension("log"))
            .map_err(|e| failed(format!("log: {e}")))?;
        let mut child = Command::new(binary)
            .args(["--udid", udid, "--grpc-domain-sock"])
            .arg(&socket)
            .args(["--log-level", "info"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| failed(format!("didn't start: {e}")))?;
        let record = match child.id() {
            Some(pid) => Some(helpers.add(pid, &socket.to_string_lossy()).await),
            None => None,
        };
        let deadline = tokio::time::Instant::now() + START_TIMEOUT;
        while !socket.exists() {
            if child.try_wait().is_ok_and(|s| s.is_some()) || tokio::time::Instant::now() > deadline
            {
                return Err(failed("didn't start"));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let path = socket.clone();
        let channel = Endpoint::from_static("http://[::]:50051").connect_with_connector_lazy(
            service_fn(move |_: Uri| {
                let path = path.clone();
                async move { UnixStream::connect(path).await.map(TokioIo::new) }
            }),
        );
        Ok(Self {
            child: tokio::sync::Mutex::new(child),
            _record: record,
            socket,
            channel,
        })
    }

    /// The process is still running (and not being closed).
    pub fn alive(&self) -> bool {
        self.child
            .try_lock()
            .is_ok_and(|mut c| matches!(c.try_wait(), Ok(None)))
    }

    async fn grpc(&self) -> Result<Grpc<Channel>> {
        let mut grpc = Grpc::new(self.channel.clone()).max_decoding_message_size(MAX_MESSAGE);
        grpc.ready()
            .await
            .map_err(|e| failed(format!("is unreachable: {e}")))?;
        Ok(grpc)
    }

    pub async fn unary<Q, A>(&self, method: &'static str, request: Q) -> Result<A>
    where
        Q: prost::Message + 'static,
        A: prost::Message + Default + 'static,
    {
        let call = async {
            let mut grpc = self.grpc().await?;
            let codec: ProstCodec<Q, A> = ProstCodec::default();
            grpc.unary(
                Request::new(request),
                PathAndQuery::from_static(method),
                codec,
            )
            .await
            .map(tonic::Response::into_inner)
            .map_err(|s| failed(describe(&s)))
        };
        tokio::time::timeout(CALL_TIMEOUT, call)
            .await
            .map_err(|_| failed("did not answer"))?
    }

    /// A bidirectional (or client) stream: `requests` goes out as it arrives.
    pub async fn streaming<Q, A>(
        &self,
        method: &'static str,
        requests: tokio::sync::mpsc::Receiver<Q>,
    ) -> Result<Streaming<A>>
    where
        Q: prost::Message + 'static,
        A: prost::Message + Default + 'static,
    {
        let mut grpc = self.grpc().await?;
        let codec: ProstCodec<Q, A> = ProstCodec::default();
        grpc.streaming(
            Request::new(receiver_stream(requests)),
            PathAndQuery::from_static(method),
            codec,
        )
        .await
        .map(tonic::Response::into_inner)
        .map_err(|s| failed(describe(&s)))
    }

    /// A client stream: returns when `requests` closes and the reply arrives.
    pub async fn client_streaming<Q, A>(
        &self,
        method: &'static str,
        requests: tokio::sync::mpsc::Receiver<Q>,
    ) -> Result<()>
    where
        Q: prost::Message + 'static,
        A: prost::Message + Default + 'static,
    {
        let mut grpc = self.grpc().await?;
        let codec: ProstCodec<Q, A> = ProstCodec::default();
        grpc.client_streaming(
            Request::new(receiver_stream(requests)),
            PathAndQuery::from_static(method),
            codec,
        )
        .await
        .map(|_| ())
        .map_err(|s| failed(describe(&s)))
    }

    pub async fn close(&self) {
        let mut child = self.child.lock().await;
        // An error means it already left.
        let _ = child.kill().await;
        let _ = std::fs::remove_file(&self.socket);
    }
}

fn describe(status: &Status) -> String {
    format!("answered {:?}", status.code())
}

/// An mpsc receiver as a `Stream`, without pulling in `tokio-stream`.
fn receiver_stream<T: Send + 'static>(
    rx: tokio::sync::mpsc::Receiver<T>,
) -> impl tonic::codegen::tokio_stream::Stream<Item = T> + Send + 'static {
    struct Receive<T>(tokio::sync::mpsc::Receiver<T>);
    impl<T> tonic::codegen::tokio_stream::Stream for Receive<T> {
        type Item = T;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<T>> {
            self.0.poll_recv(cx)
        }
    }
    Receive(rx)
}
