//! Shared save path for release packages (`.dmg` on macOS, `.deb` on Linux).
//!
//! The daemon downloads the package itself into the host's downloads folder
//! (`$HOME/Downloads`, else `<vst_home>/downloads`) under a versioned name and
//! never overwrites an existing file. Order, per package:
//!
//! 1. sweep `.vibe-station-*.part` files older than an hour (a daemon killed
//!    mid-download leaves one behind);
//! 2. stream into the hidden `.<final-name>.<pid>.part` file while hashing
//!    ([`download::download_verified`]: https-only, bounded, cancellable);
//! 3. compare against the signed `SHA256SUMS` entry (the `.part` is deleted on
//!    any failure, so nothing unverified ever gets the final name);
//! 4. macOS: tag the `.part` with a `com.apple.quarantine` xattr (best effort)
//!    so Gatekeeper assesses the dmg on open, as for a browser download;
//! 5. publish without clobbering: hard-link the `.part` to the first free
//!    `name` / `<stem>-2.<ext>` … `<stem>-100.<ext>` (fails atomically on an
//!    existing name; the suffix has no shell-special characters, so the
//!    unquoted compat `sudo apt install <path>` step stays runnable),
//!    else reserve the name with an empty `create_new` placeholder and rename
//!    the `.part` over our own placeholder; then chmod 0644.
//!
//! Nothing here reads the process `HOME`: the caller injects
//! [`InstallCtx::downloads_dir`] (see [`downloads_dir`]).

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use vst_types::rest::update::{
    DownloadKind, DownloadedFile, InstallStage, ManualStep, ManualStepKind, UpdateError,
    UpdateReason,
};

use super::cancel::CancelToken;
use super::download;
use super::manifest::Manifest;
use super::{install_err, InstallCtx};
use crate::update::state::AssetRef;

/// The deb's relaunch line: the second compat step, and the line current
/// clients print after their own install command (mirrored by
/// `DEB_RELAUNCH_TEXT` in `web-ui/src/components/update/updateView.ts`).
pub const DEB_RELAUNCH_TEXT: &str = "Then quit and relaunch vibe-station.";

/// A `.part` this old cannot belong to a live download (its mtime would be
/// fresh), so the sweep may remove it.
const STALE_PART_AGE: Duration = Duration::from_secs(3600);

/// Collision copies tried (`-2` … `-100`) before giving up.
const MAX_COPIES: u32 = 99;

/// Where packages are saved: `home/Downloads` if it is a directory, else
/// `vst_home/downloads` (an empty `home` also falls back).
pub fn downloads_dir(home: &Path, vst_home: &Path) -> PathBuf {
    if !home.as_os_str().is_empty() {
        let d = home.join("Downloads");
        if d.is_dir() {
            return d;
        }
    }
    vst_home.join("downloads")
}

/// `vibe-station-<version>-<rest>` where `rest` is the asset name minus a
/// leading `vibe-station-`. Asset names come from the signed manifest, whose
/// charset excludes `/`.
pub(crate) fn versioned_name(asset_name: &str, version: &str) -> String {
    let rest = asset_name
        .strip_prefix("vibe-station-")
        .unwrap_or(asset_name);
    format!("vibe-station-{version}-{rest}")
}

/// `name` for `i == 0`, else `"<stem>-<i+1>.<ext>"` (ext = text after the
/// last `.`; a name without a `.` gets `-<i+1>` appended). Only `-` and
/// digits are added, so the name stays shell-safe unquoted (older clients
/// copy the compat `sudo apt install <path>` line as is) and still matches
/// `opener::verify`'s `vibe-station-<version>-…<ext>` check.
pub(crate) fn candidate_name(name: &str, i: u32) -> String {
    if i == 0 {
        return name.to_string();
    }
    let n = i + 1;
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem}-{n}.{ext}"),
        _ => format!("{name}-{n}"),
    }
}

/// Fallback publish for one candidate: reserve it with an empty
/// `create_new` file, then rename `part` over that placeholder.
/// `Ok(false)` = the name is taken (nothing touched). On a rename failure the
/// placeholder we created is removed, so no empty file is left behind.
fn publish_via_placeholder(part: &Path, candidate: &Path) -> io::Result<bool> {
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(candidate)
    {
        Ok(f) => drop(f),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(false),
        Err(e) => return Err(e),
    }
    match std::fs::rename(part, candidate) {
        Ok(()) => Ok(true),
        Err(e) => {
            let _ = std::fs::remove_file(candidate); // our own empty placeholder
            Err(e)
        }
    }
}

/// Publish `part` under the first free candidate of `name` in `dir`; never
/// replaces an existing file. Returns the published path. The caller removes
/// `part` on `Err`.
pub(crate) fn publish_no_clobber(
    part: &Path,
    dir: &Path,
    name: &str,
) -> Result<PathBuf, UpdateError> {
    let werr = |e: io::Error| {
        install_err(
            super::replace::io_reason(&e),
            format!("cannot save the download: {e}"),
        )
    };
    for i in 0..=MAX_COPIES {
        let candidate = dir.join(candidate_name(name, i));
        match std::fs::hard_link(part, &candidate) {
            Ok(()) => {
                // The data now lives under the final name; the part is just a
                // second link to it.
                let _ = std::fs::remove_file(part);
                return Ok(candidate);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            // No hard links on this filesystem (EPERM, EXDEV, unsupported…).
            Err(_) => match publish_via_placeholder(part, &candidate) {
                Ok(true) => return Ok(candidate),
                Ok(false) => continue,
                Err(e) => return Err(werr(e)),
            },
        }
    }
    Err(install_err(
        UpdateReason::WriteFailed,
        format!("too many copies of {name} in {}", dir.display()),
    ))
}

/// The hidden in-progress name for `final_name`. The pid keeps two daemons
/// (different vst homes, one Downloads folder) from sharing a part; the stale
/// sweep still matches it (`.vibe-station-*.part`).
fn part_name(final_name: &str, pid: u32) -> String {
    format!(".{final_name}.{pid}.part")
}

/// Remove `.vibe-station-*.part` regular files in `dir` older than
/// [`STALE_PART_AGE`]. Symlinks, dirs, fresh or future-dated parts are kept.
fn sweep_stale_parts(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for e in entries.flatten() {
        let name = e.file_name();
        let Some(name) = name.to_str() else { continue };
        if !(name.starts_with(".vibe-station-") && name.ends_with(".part")) {
            continue;
        }
        let path = e.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let old = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age >= STALE_PART_AGE);
        if old {
            tracing::debug!(name, "removing stale update download part");
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// The deb install command (unquoted: the historical compat wire form; the
/// CLI passes an already shell-quoted path for its own line).
pub fn deb_install_command(path: &str) -> String {
    format!("sudo apt install {path}")
}

/// The dmg compat text step, so an older client shows where the file went.
pub(crate) fn dmg_downloaded_text(path: &str) -> String {
    format!("Downloaded and verified {path}")
}

fn compat_step(kind: ManualStepKind, text: String) -> ManualStep {
    ManualStep {
        kind,
        text,
        url: None,
        compat: true,
    }
}

/// The one compat step a saved dmg emits (`compat: true`): older CLIs / web
/// bundles render it; current clients drop it and render
/// `InstallResult.downloaded` themselves.
pub(crate) fn dmg_steps(path: &str) -> Vec<ManualStep> {
    vec![compat_step(ManualStepKind::Text, dmg_downloaded_text(path))]
}

/// The two compat steps a deb install has always emitted (`compat: true`;
/// same text as before, so older clients are unchanged).
pub(crate) fn deb_steps(path: &str) -> Vec<ManualStep> {
    vec![
        compat_step(ManualStepKind::Command, deb_install_command(path)),
        compat_step(ManualStepKind::Text, DEB_RELAUNCH_TEXT.to_string()),
    ]
}

/// The `com.apple.quarantine` value: flags 0081, unix secs as 8 hex digits,
/// agent name.
fn quarantine_value(now: SystemTime) -> String {
    let secs = now
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("0081;{secs:08x};vibe-station;")
}

/// macOS only, best effort: tag `path` with a quarantine xattr so Gatekeeper
/// assesses the dmg on open. A failure is logged, never fatal (the file is
/// already signature-verified).
fn quarantine(path: &Path) {
    if !cfg!(target_os = "macos") {
        return;
    }
    let args = [
        "-w".into(),
        "com.apple.quarantine".into(),
        quarantine_value(SystemTime::now()).into(),
        path.as_os_str().to_os_string(),
    ];
    if let Err(e) =
        crate::update::exec::run_status(Path::new("/usr/bin/xattr"), &args, Duration::from_secs(5))
    {
        tracing::warn!(err = %e, "quarantine xattr failed");
    }
}

fn set_mode_0644(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Err(e) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o644)) {
        tracing::warn!(err = %e, "could not chmod the saved update to 0644");
    }
}

/// Blocking tail of [`save_package`]: quarantine, publish, chmod, measure.
fn finish_blocking(
    part: &Path,
    dir: &Path,
    final_name: &str,
    kind: DownloadKind,
) -> Result<(PathBuf, u64), UpdateError> {
    if kind == DownloadKind::Dmg {
        quarantine(part);
    }
    let dest = publish_no_clobber(part, dir, final_name).inspect_err(|_| {
        let _ = std::fs::remove_file(part);
    })?;
    set_mode_0644(&dest);
    let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    let abs = std::fs::canonicalize(&dest).unwrap_or(dest);
    Ok((abs, size))
}

fn create_dir_0700(dir: &Path) -> Result<(), UpdateError> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .map_err(|e| {
            install_err(
                UpdateReason::WriteFailed,
                format!("cannot create downloads directory {}: {e}", dir.display()),
            )
        })
}

/// Download, verify and publish one release package into
/// `ctx.downloads_dir`. See the module docs for the order of operations.
pub async fn save_package(
    ctx: &InstallCtx,
    asset: &AssetRef,
    kind: DownloadKind,
    manifest: &Manifest,
    client: &reqwest::Client,
    progress: &(dyn Fn(InstallStage, u8) + Send + Sync),
    cancel: Arc<CancelToken>,
) -> Result<DownloadedFile, UpdateError> {
    let dir = ctx.downloads_dir.clone();
    create_dir_0700(&dir)?;
    // Installs are serialized by `.update.lock`, so no live part of ours is
    // here; the age floor guards a second daemon sharing the folder.
    {
        let dir = dir.clone();
        let _ = tokio::task::spawn_blocking(move || sweep_stale_parts(&dir)).await;
    }
    let final_name = versioned_name(&asset.name, &ctx.latest);
    let part = dir.join(part_name(&final_name, std::process::id()));
    let sha = manifest
        .sha256_of(&asset.name)
        .ok_or_else(|| {
            install_err(
                UpdateReason::MissingChecksum,
                format!("{} is not listed in the signed manifest", asset.name),
            )
        })?
        .to_string();
    progress(InstallStage::Downloading, 0);
    let cb = |p: u8| progress(InstallStage::Downloading, p);
    // Removes a stale part first and deletes the part on any failure.
    download::download_verified(
        client,
        &asset.url,
        &sha,
        asset.size.saturating_add(1_000_000),
        &part,
        &cancel,
        &cb,
    )
    .await?;
    progress(InstallStage::Verifying, 100);
    let (dest, size) = {
        let (p, d, name) = (part.clone(), dir.clone(), final_name.clone());
        tokio::task::spawn_blocking(move || finish_blocking(&p, &d, &name, kind))
            .await
            .map_err(|e| {
                let _ = std::fs::remove_file(&part);
                install_err(UpdateReason::WriteFailed, format!("save task failed: {e}"))
            })??
    };
    Ok(DownloadedFile {
        version: ctx.latest.clone(),
        kind,
        path: dest.to_string_lossy().into_owned(),
        sha256: sha,
        size,
    })
}

#[cfg(test)]
#[path = "save_tests.rs"]
mod tests;
