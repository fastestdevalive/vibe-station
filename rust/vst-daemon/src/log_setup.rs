//! The daemon's log subscriber.
//!
//! Chat messages and comments are never logged. Some libraries log whole
//! payloads, so they are capped by a filter of its own, which applies on top of
//! `RUST_LOG`, so it cannot lift it:
//! - the ACP libraries below ERROR (`debug` / `trace` lines, and `warn` lines
//!   whose error carries the params);
//! - `tungstenite` at `trace` (every WebSocket message and handshake request).

use tracing::{Level, Metadata, Subscriber};
use tracing_subscriber::filter::filter_fn;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::EnvFilter;

fn carries_no_bodies(meta: &Metadata<'_>) -> bool {
    // A crate's name also covers its modules (`tungstenite::protocol`).
    match meta.target().split("::").next().unwrap_or_default() {
        "agent_client_protocol" | "agent_client_protocol_schema" => {
            *meta.level() == Level::ERROR
                // The connection-name span around the library's tasks.
                || (meta.is_span() && *meta.level() <= Level::INFO)
        }
        "tungstenite" => *meta.level() != Level::TRACE,
        _ => true,
    }
}

/// `env`, minus what would carry a body, written to `writer`.
pub fn subscriber<W>(env: EnvFilter, writer: W) -> impl Subscriber + Send + Sync
where
    W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
    tracing_subscriber::fmt()
        .with_env_filter(env)
        .with_writer(writer)
        .finish()
        .with(filter_fn(carries_no_bodies))
}

#[cfg(test)]
mod tests_support {
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    pub(super) struct Buf(Arc<Mutex<Vec<u8>>>);

    impl Buf {
        pub(super) fn text(&self) -> String {
            String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
        }
    }

    impl Write for Buf {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::tests_support::Buf;
    use super::*;

    #[test]
    fn rust_log_cannot_make_the_acp_library_log_a_body() {
        for directives in [
            "trace",
            "info,agent_client_protocol=trace",
            "trace,agent_client_protocol::jsonrpc=trace",
            "trace,agent_client_protocol::jsonrpc::outgoing_actor=trace",
        ] {
            let buf = Buf::default();
            let out = buf.clone();
            let sub = subscriber(EnvFilter::new(directives), move || out.clone());
            tracing::subscriber::with_default(sub, || {
                tracing::trace!(target: "agent_client_protocol::jsonrpc", message = "BODY-1");
                tracing::debug!(target: "agent_client_protocol::jsonrpc::outgoing_actor", "BODY-2");
                tracing::warn!(target: "agent_client_protocol::jsonrpc", error = "BODY-3");
                tracing::warn!(target: "agent_client_protocol_schema::serde_util", "BODY-4");
                tracing::error!(target: "agent_client_protocol::jsonrpc", "library error");
                tracing::debug!(target: "agent_client_protocol::jsonrpc", "BODY-5");
                tracing::error!("own line");
            });
            let log = buf.text();
            assert!(!log.contains("BODY"), "{directives}: {log}");
            // The capture works, and errors still get through.
            assert!(
                log.contains("library error") && log.contains("own line"),
                "{log}"
            );
        }
    }
}

#[cfg(test)]
mod websocket_tests {
    use super::tests_support::Buf;
    use super::*;

    #[test]
    fn rust_log_cannot_make_the_websocket_library_log_a_body() {
        // tungstenite logs through `log`; this is the bridge `try_init` installs.
        let _ = tracing_log::LogTracer::init();
        for directives in ["trace", "info,tungstenite::protocol=trace"] {
            let buf = Buf::default();
            let out = buf.clone();
            let sub = subscriber(EnvFilter::new(directives), move || out.clone());
            tracing::subscriber::with_default(sub, || {
                tracing::trace!(target: "tungstenite::protocol", "BODY-1");
                log::trace!(target: "tungstenite::protocol", "BODY-2");
                log::debug!(target: "tungstenite::protocol", "close frame");
            });
            let log = buf.text();
            assert!(!log.contains("BODY"), "{directives}: {log}");
            assert!(log.contains("close frame"), "{directives}: {log}");
        }
    }
}
