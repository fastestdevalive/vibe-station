//! Bounded, kill-on-drop execution of a forge CLI.

use std::process::Output;
use std::time::Duration;

use tokio::process::Command;

/// Why one CLI exec produced no output.
pub(crate) enum CliFailure {
    /// The binary is not on PATH (`ErrorKind::NotFound`).
    NotFound,
    /// Timeout or any other spawn/IO error.
    Failed(String),
}

/// Run `cmd` to completion, killed on drop and bounded by `timeout`.
/// `label` names the command in the timeout message.
pub(crate) async fn run(
    mut cmd: Command,
    label: &str,
    timeout: Duration,
) -> Result<Output, CliFailure> {
    cmd.kill_on_drop(true);
    match tokio::time::timeout(timeout, cmd.output()).await {
        Err(_) => Err(CliFailure::Failed(format!(
            "`{label}` timed out after {timeout:?}"
        ))),
        Ok(Err(err)) if err.kind() == std::io::ErrorKind::NotFound => Err(CliFailure::NotFound),
        Ok(Err(err)) => Err(CliFailure::Failed(err.to_string())),
        Ok(Ok(output)) => Ok(output),
    }
}
