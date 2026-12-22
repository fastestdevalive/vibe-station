//! The process side: one config line on stdin, listen on loopback only, report
//! on stdout, log to stderr, and leave when the daemon closes stdin.

use std::io::{BufRead, Read, Write};
use std::net::{Ipv4Addr, SocketAddr};
use std::process::ExitCode;
use std::time::Duration;

use axum::extract::ConnectInfo;
use axum::{Extension, Router};
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use hyper_util::service::TowerToHyperService;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tracing_subscriber::filter::{LevelFilter, Targets};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use vst_types::mcp_internal::{
    ChildEvent, ServeStdinConfig, CHILD_ERROR_INTERNAL, CHILD_ERROR_PORT_IN_USE,
};

use crate::ServeConfig;

const MAX_CONFIG_LINE: u64 = 16 * 1024;

/// How long a connection may take to send a request's headers (also the longest
/// an idle connection is kept).
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Run the public server. `args` is everything after `mcp-serve` (the marker only
/// identifies the process). Reads one `ServeStdinConfig` line from stdin, writes
/// `ChildEvent` lines to stdout, logs to stderr only and exits when stdin closes.
pub async fn run_serve(args: &[String]) -> ExitCode {
    let _ = args;
    init_logging();
    let (config, parent_gone) = watch_stdin();
    let Ok(Some(config)) = config.await else {
        tracing::error!("no valid configuration on stdin");
        emit(&error_event(CHILD_ERROR_INTERNAL));
        return ExitCode::FAILURE;
    };
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, config.port));
    let listener = match tokio::net::TcpListener::bind(address).await {
        Ok(listener) => listener,
        Err(error) => {
            tracing::error!(%error, "cannot listen");
            let code = if error.kind() == std::io::ErrorKind::AddrInUse {
                CHILD_ERROR_PORT_IN_USE
            } else {
                CHILD_ERROR_INTERNAL
            };
            emit(&error_event(code));
            return ExitCode::FAILURE;
        }
    };
    let router = crate::router(ServeConfig {
        daemon_url: config.daemon_url,
        secret: config.secret,
        client_ip_header: config.client_ip_header,
    });
    emit(&ChildEvent::Listening);
    tokio::select! {
        _ = parent_gone => ExitCode::SUCCESS,
        () = serve(listener, router, HEADER_READ_TIMEOUT) => ExitCode::FAILURE,
    }
}

/// HTTP/1 only (every front end speaks it to loopback), so a silent connection
/// is under the header timeout from its first byte.
async fn serve(listener: TcpListener, router: Router, header_read_timeout: Duration) {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(error) => {
                // Usually out of file descriptors: back off instead of spinning.
                tracing::warn!(%error, "cannot accept");
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        let service = TowerToHyperService::new(router.clone().layer(Extension(ConnectInfo(peer))));
        tokio::spawn(async move {
            let mut builder = auto::Builder::new(TokioExecutor::new()).http1_only();
            builder
                .http1()
                .timer(TokioTimer::new())
                .header_read_timeout(header_read_timeout);
            // An error here is the client's: a dropped or too slow connection.
            let _ = builder
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

/// Stdin is read on a plain thread, so a pending read never delays process exit.
/// Yields the parsed first line, then fires when stdin closes.
fn watch_stdin() -> (
    oneshot::Receiver<Option<ServeStdinConfig>>,
    oneshot::Receiver<()>,
) {
    let (config_tx, config_rx) = oneshot::channel();
    let (gone_tx, gone_rx) = oneshot::channel();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut line = String::new();
        let config = (&mut stdin)
            .take(MAX_CONFIG_LINE)
            .read_line(&mut line)
            .ok()
            .and_then(|_| serde_json::from_str(&line).ok());
        // A send fails only when the process is already leaving.
        let _ = config_tx.send(config);
        let mut buffer = [0u8; 256];
        while matches!(stdin.read(&mut buffer), Ok(n) if n > 0) {}
        let _ = gone_tx.send(());
    });
    (config_rx, gone_rx)
}

fn error_event(code: &str) -> ChildEvent {
    ChildEvent::Error {
        code: code.to_string(),
    }
}

fn emit(event: &ChildEvent) {
    let Ok(line) = serde_json::to_string(event) else {
        return;
    };
    let mut stdout = std::io::stdout().lock();
    // A closed pipe means the daemon is gone; stdin EOF ends the process.
    let _ = writeln!(stdout, "{line}").and_then(|()| stdout.flush());
}

/// Only this crate's own events: dependencies log request contents.
fn init_logging() {
    let filter = Targets::new().with_target("vst_mcp", LevelFilter::INFO);
    // Fails only if a subscriber is already installed.
    let _ = tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .with(filter)
        .try_init();
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, SocketAddr};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    use super::*;

    #[tokio::test]
    async fn a_client_that_never_finishes_its_headers_is_dropped() {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(serve(listener, Router::new(), Duration::from_millis(200)));
        for sent in ["", "POST /mcp HTTP/1.1\r\nhost: x\r\n"] {
            let mut client = TcpStream::connect(address).await.unwrap();
            client.write_all(sent.as_bytes()).await.unwrap();
            let mut reply = Vec::new();
            tokio::time::timeout(Duration::from_secs(10), client.read_to_end(&mut reply))
                .await
                .expect("the server kept the connection open")
                .unwrap();
        }
    }
}
