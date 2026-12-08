//! Opening the downloaded release package on the host
//! (`POST /api/update/downloaded/open`).
//!
//! The route acts ONLY on the file recorded in `update-state.json`
//! (`lastDownload`), never on a client-supplied path, and only after
//! [`verify`] re-checks it: still current, a regular file, inside a downloads
//! folder we save into, named like one of ours, and byte-identical (sha256)
//! to what was verified at download time. The opener is spawned with an argv
//! (no shell) by `exec::launch`, which waits a short grace period for a
//! failure and never kills a launcher that is still running.

use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use ring::digest::{Context, SHA256};
use vst_types::rest::update::{
    DownloadKind, DownloadedFile, OpenDownloadedAction, UpdateApiErrorCode,
};

use super::service::download_is_current;
use super::state::LatestSeen;

/// Why the downloaded package could not be opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum OpenError {
    /// No record, or it is no longer the current update.
    NoDownload,
    /// The file is gone, not a regular file, or not one of ours.
    Missing(String),
    /// The file's sha256 differs from the record.
    Changed,
    /// The host could not open it (no display, spawn error, exit, timeout).
    CannotOpen(String),
}

impl OpenError {
    pub(crate) fn code(&self) -> UpdateApiErrorCode {
        match self {
            OpenError::NoDownload => UpdateApiErrorCode::NoDownload,
            OpenError::Missing(_) => UpdateApiErrorCode::DownloadMissing,
            OpenError::Changed => UpdateApiErrorCode::DownloadChanged,
            OpenError::CannotOpen(_) => UpdateApiErrorCode::CannotOpenOnHost,
        }
    }

    pub(crate) fn status(&self) -> StatusCode {
        match self {
            OpenError::NoDownload => StatusCode::NOT_FOUND,
            OpenError::Missing(_) | OpenError::Changed => StatusCode::CONFLICT,
            OpenError::CannotOpen(_) => StatusCode::UNPROCESSABLE_ENTITY,
        }
    }

    pub(crate) fn message(&self) -> Option<String> {
        match self {
            OpenError::NoDownload => None,
            OpenError::Missing(m) | OpenError::CannotOpen(m) => Some(m.clone()),
            OpenError::Changed => {
                Some("the downloaded file changed after it was verified".to_string())
            }
        }
    }
}

/// The host OS family the opener argv is built for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HostOs {
    Macos,
    Linux,
    Other,
}

pub(crate) fn host_os() -> HostOs {
    if cfg!(target_os = "macos") {
        HostOs::Macos
    } else if cfg!(target_os = "linux") {
        HostOs::Linux
    } else {
        HostOs::Other
    }
}

fn missing(why: &str) -> OpenError {
    OpenError::Missing(format!("the downloaded file {why}"))
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut ctx = Context::new(&SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(super::install::download::hex(ctx.finish().as_ref()))
}

/// Check the recorded file before anything opens it (in this order):
/// current record of a known kind → regular file → inside an allowed dir →
/// our name → sha256. A kind this build does not know (`Unknown`, recorded
/// by a newer daemon) is never opened: `NoDownload`.
pub(crate) fn verify(
    rec: Option<&DownloadedFile>,
    current: &str,
    latest_seen: Option<&LatestSeen>,
    allowed_dirs: &[PathBuf],
) -> Result<PathBuf, OpenError> {
    let rec = rec
        .filter(|r| download_is_current(r, current, latest_seen))
        .ok_or(OpenError::NoDownload)?;
    let ext = match rec.kind {
        DownloadKind::Dmg => ".dmg",
        DownloadKind::Deb => ".deb",
        DownloadKind::Unknown => return Err(OpenError::NoDownload),
    };
    let path = PathBuf::from(&rec.path);
    let meta = std::fs::symlink_metadata(&path).map_err(|_| missing("was moved or deleted"))?;
    if !meta.file_type().is_file() {
        return Err(missing("is not a regular file"));
    }
    let parent = path
        .parent()
        .and_then(|p| std::fs::canonicalize(p).ok())
        .ok_or_else(|| missing("has no readable folder"))?;
    let inside = allowed_dirs
        .iter()
        .filter_map(|d| std::fs::canonicalize(d).ok())
        .any(|d| d == parent);
    if !inside {
        return Err(missing("is not in a downloads folder"));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| missing("has an unreadable name"))?;
    if !(name.starts_with(&format!("vibe-station-{}-", rec.version)) && name.ends_with(ext)) {
        return Err(missing("is not a vibe-station package"));
    }
    let actual = sha256_file(&path).map_err(|_| missing("could not be read"))?;
    if actual != rec.sha256 {
        return Err(OpenError::Changed);
    }
    Ok(path)
}

/// The Linux opener, by absolute path (never looked up on `PATH`).
pub(crate) const XDG_OPEN: &str = "/usr/bin/xdg-open";

/// The opener program and its args (absolute path, no shell, no `--`).
pub(crate) fn open_argv(
    action: OpenDownloadedAction,
    path: &Path,
    os: HostOs,
) -> Result<(PathBuf, Vec<OsString>), OpenError> {
    let p = path.as_os_str().to_os_string();
    match (os, action) {
        (HostOs::Macos, OpenDownloadedAction::Install) => {
            Ok((PathBuf::from("/usr/bin/open"), vec![p]))
        }
        (HostOs::Macos, OpenDownloadedAction::Reveal) => {
            Ok((PathBuf::from("/usr/bin/open"), vec!["-R".into(), p]))
        }
        (HostOs::Linux, OpenDownloadedAction::Install) => Ok((PathBuf::from(XDG_OPEN), vec![p])),
        (HostOs::Linux, OpenDownloadedAction::Reveal) => {
            let dir = path
                .parent()
                .ok_or_else(|| OpenError::CannotOpen("the file has no folder".into()))?;
            Ok((
                PathBuf::from(XDG_OPEN),
                vec![dir.as_os_str().to_os_string()],
            ))
        }
        (HostOs::Other, _) => Err(OpenError::CannotOpen(
            "opening files is not supported on this host".into(),
        )),
    }
}

/// Linux: whether a graphical session exists (`DISPLAY` or
/// `WAYLAND_DISPLAY` set and non-empty).
pub(crate) fn linux_has_display(var: &dyn Fn(&str) -> Option<String>) -> bool {
    ["DISPLAY", "WAYLAND_DISPLAY"]
        .iter()
        .any(|k| var(k).is_some_and(|v| !v.is_empty()))
}

/// Why `os` cannot open files at all (`None` = it can): no opener for the
/// OS, or Linux with no graphical session. `var` reads the daemon's env.
pub(crate) fn host_open_blocker(
    os: HostOs,
    var: &dyn Fn(&str) -> Option<String>,
) -> Option<OpenError> {
    match os {
        HostOs::Macos => None,
        HostOs::Linux if linux_has_display(var) => None,
        HostOs::Linux => Some(OpenError::CannotOpen(
            "no graphical session on the host".into(),
        )),
        HostOs::Other => Some(OpenError::CannotOpen(
            "opening files is not supported on this host".into(),
        )),
    }
}

#[cfg(test)]
#[path = "opener_tests.rs"]
mod tests;
