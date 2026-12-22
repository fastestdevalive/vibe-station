#![forbid(unsafe_code)]

//! Thin compat entry point for the standalone `vst-daemon` binary.
//!
//! Kept for `cargo run -p vst-daemon` (dev scripts, Docker sandbox) and for
//! argv0 == `vst-daemon` compatibility — see `rust/vst-cli/src/dispatch.rs`
//! for the merged `vst` binary's own daemon-entry detection. This binary
//! unconditionally means "run the daemon"; all the actual startup logic
//! lives in `vst_daemon::run_daemon` (`src/run.rs`) so both entry points
//! share one implementation.

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Before `init_tracing`: it logs to stdout, which carries `ChildEvent` lines.
    if args.first().map(String::as_str) == Some(vst_types::mcp_internal::SERVE_SUBCOMMAND) {
        return vst_mcp::run_serve(&args[1..]).await;
    }
    vst_daemon::init_tracing();

    if let Err(e) = vst_daemon::run_daemon(vst_daemon::DaemonOptions::default()).await {
        eprintln!("{e:?}");
        std::process::exit(1);
    }
    std::process::ExitCode::SUCCESS
}
