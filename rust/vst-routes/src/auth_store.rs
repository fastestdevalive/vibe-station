//! `auth-sessions.json`: the saved logins that outlive a daemon restart.
//!
//! Each row is a [`BrowserSession`] with a `token_hash`. The file holds no key
//! and no token. `AuthState` is its only writer.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::auth::{hex_encode, BrowserSession};

const FILE_NAME: &str = "auth-sessions.json";

/// SHA-256 hex of a full token: how a saved login is recognised once the key
/// that signed it is gone.
pub(crate) fn token_hash(token: &str) -> String {
    hex_encode(ring::digest::digest(&ring::digest::SHA256, token.as_bytes()).as_ref())
}

#[derive(Debug)]
pub(crate) struct SessionFile {
    path: PathBuf,
    /// Held from snapshot to rename, so a later write never loses to an earlier one.
    save: Mutex<()>,
}

impl SessionFile {
    pub(crate) fn new(vst_home: &Path) -> Arc<Self> {
        Arc::new(Self {
            path: vst_home.join(FILE_NAME),
            save: Mutex::new(()),
        })
    }

    /// The saved rows. A missing, unsafe or unparsable file reads as empty.
    pub(crate) fn read(&self) -> Vec<BrowserSession> {
        match read_rows(&self.path) {
            Ok(rows) => rows
                .into_iter()
                .filter(|s| s.scope == "browser" && s.token_hash.is_some())
                .collect(),
            Err(e) => {
                if e.kind() != io::ErrorKind::NotFound {
                    // The kind only: a parse error can quote the contents.
                    tracing::warn!("[auth] ignoring {FILE_NAME}: {}", e.kind());
                }
                Vec::new()
            }
        }
    }

    /// Writes what `snapshot` returns; a failure is logged. Blocks.
    /// `snapshot` must not be called with the auth lock held.
    pub(crate) fn save(&self, snapshot: impl FnOnce() -> Vec<BrowserSession>) -> io::Result<()> {
        let _saving = self.save.lock().unwrap_or_else(|e| e.into_inner());
        let rows = snapshot();
        // No saved login ever existed: don't create the file.
        if rows.is_empty() && !self.path.exists() {
            return Ok(());
        }
        write_rows(&self.path, &rows)
            .inspect_err(|e| tracing::warn!("[auth] could not write {FILE_NAME}: {e}"))
    }
}

/// Only a regular file of ours with mode 0600 is trusted.
fn read_rows(path: &Path) -> io::Result<Vec<BrowserSession>> {
    let file = OpenOptions::new()
        .read(true)
        // O_NONBLOCK: opening a FIFO must not hang the boot.
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.uid() != vst_proc::effective_uid()
        || meta.permissions().mode() & 0o777 != 0o600
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    serde_json::from_reader(io::BufReader::new(file)).map_err(|_| io::ErrorKind::InvalidData.into())
}

fn write_rows(path: &Path, rows: &[BrowserSession]) -> io::Result<()> {
    let json = serde_json::to_vec(rows).map_err(io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    // Left over from a crash; `create_new` refuses to reuse it.
    let _ = fs::remove_file(&tmp);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    // The umask can narrow the mode given at creation.
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(&json)?;
    file.sync_all()?;
    fs::rename(&tmp, path)?;
    // The rename itself has to reach the disk.
    if let Some(dir) = path.parent() {
        fs::File::open(dir)?.sync_all()?;
    }
    Ok(())
}
