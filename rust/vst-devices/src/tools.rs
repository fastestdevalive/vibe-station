//! Finding and running the user's tools (adb, emulator, xcrun, idb_companion).
//! The daemon adopts the login shell's `PATH` at boot, so `PATH` comes first,
//! then SDK defaults, then Homebrew.

use std::ffi::OsStr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::error::{DeviceError, Result};

pub const QUICK: Duration = Duration::from_secs(15);

pub fn is_executable(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| is_executable(p))
}

fn sdk_roots() -> Vec<PathBuf> {
    let env = |name| std::env::var_os(name).map(PathBuf::from);
    let mut roots: Vec<PathBuf> = [env("ANDROID_HOME"), env("ANDROID_SDK_ROOT")]
        .into_iter()
        .flatten()
        .collect();
    if let Some(home) = env("HOME") {
        roots.push(home.join("Library/Android/sdk"));
        roots.push(home.join("Android/Sdk"));
    }
    roots.push("/opt/homebrew/share/android-commandlinetools".into());
    roots
}

/// `name`'s path, or `None` when it is not installed.
pub fn find(name: &str) -> Option<PathBuf> {
    let sdk_dir = match name {
        "adb" => Some("platform-tools"),
        "emulator" => Some("emulator"),
        _ => None,
    };
    on_path(name).or_else(|| {
        let sdk = sdk_dir
            .into_iter()
            .flat_map(|d| sdk_roots().into_iter().map(move |r| r.join(d)));
        sdk.chain(["/opt/homebrew/bin".into(), "/usr/local/bin".into()])
            .map(|dir| dir.join(name))
            .find(|p| is_executable(p))
    })
}

/// Runs a tool to completion and returns its stdout. The child is killed when
/// the timeout passes. Errors name the program and its stderr, never its input.
pub async fn run<S: AsRef<OsStr>>(
    program: &Path,
    args: &[S],
    timeout: Duration,
) -> Result<Vec<u8>> {
    let name = program
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(timeout, child)
        .await
        .map_err(|_| DeviceError::Failed(format!("{name} did not answer")))?
        .map_err(|e| DeviceError::Failed(format!("{name}: {e}")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let why: String = stderr.trim().chars().take(300).collect();
        return Err(DeviceError::Failed(format!("{name} failed: {why}")));
    }
    Ok(out.stdout)
}
