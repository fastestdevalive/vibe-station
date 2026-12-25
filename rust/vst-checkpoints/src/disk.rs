//! Reading and replacing single files in the agent's folder. Nothing here
//! follows a path out of that folder.

use std::collections::{BTreeSet, HashMap};
use std::fs::Permissions;
use std::io::Write;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};

use vst_types::FileEntry;

use crate::repo::CheckpointRepo;
use crate::snapshot::blocking;
use crate::CheckpointError;

pub(crate) const PLAIN: u32 = 0o100_644;
pub(crate) const EXECUTABLE: u32 = 0o100_755;
const SYMLINK: u32 = 0o120_000;

/// What is at a path now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Disk {
    Absent,
    File(FileEntry),
    /// A folder, an unreadable file, or a path leading outside: left alone.
    Blocked,
}

impl Disk {
    pub fn is(&self, expected: &Option<FileEntry>) -> bool {
        match (self, expected) {
            (Disk::Absent, None) => true,
            (Disk::File(entry), Some(expected)) => entry == expected,
            _ => false,
        }
    }
}

/// The full path of the root-relative `path`; `None` when its parent folders
/// resolve outside `root`.
pub(crate) fn resolve(root: &Path, path: &str) -> Option<PathBuf> {
    let relative = Path::new(path);
    if !relative
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let real_root = std::fs::canonicalize(root).ok()?;
    let full = real_root.join(relative);
    let mut parent = full.parent()?;
    loop {
        match std::fs::canonicalize(parent) {
            Ok(real) => return real.starts_with(&real_root).then_some(full),
            // Not there yet: judge the folder above it.
            Err(_) => parent = parent.parent()?,
        }
    }
}

/// What a path holds before its blob is known.
enum Found {
    Absent,
    File(PathBuf, u32),
    Link(Vec<u8>),
    Blocked,
}

fn look(root: &Path, path: &str) -> Found {
    let Some(full) = resolve(root, path) else {
        return Found::Blocked;
    };
    let meta = match std::fs::symlink_metadata(&full) {
        Ok(meta) => meta,
        Err(e) => {
            return match e.kind() {
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => Found::Absent,
                _ => Found::Blocked,
            }
        }
    };
    if meta.is_symlink() {
        match std::fs::read_link(&full) {
            Ok(target) => Found::Link(target.as_os_str().as_bytes().to_vec()),
            Err(_) => Found::Blocked,
        }
    } else if meta.is_file() && std::fs::File::open(&full).is_ok() {
        let executable = meta.permissions().mode() & 0o100 != 0;
        Found::File(full, if executable { EXECUTABLE } else { PLAIN })
    } else {
        Found::Blocked
    }
}

/// The state of every path, with the bytes of each file stored as a blob.
pub(crate) async fn read(
    repo: &CheckpointRepo,
    root: &Path,
    paths: BTreeSet<String>,
) -> Result<HashMap<String, Disk>, CheckpointError> {
    let root = root.to_path_buf();
    let found: Vec<(String, Found)> = blocking(move || {
        paths
            .into_iter()
            .map(|path| {
                let found = look(&root, &path);
                (path, found)
            })
            .collect()
    })
    .await?;

    let mut states = HashMap::new();
    let (mut names, mut files, mut modes) = (Vec::new(), Vec::new(), Vec::new());
    for (path, found) in found {
        let state = match found {
            Found::File(full, mode) => {
                names.push(path);
                files.push(full);
                modes.push(mode);
                continue;
            }
            Found::Link(target) => Disk::File(FileEntry {
                mode: SYMLINK,
                blob: repo.write_blob(&target).await?,
            }),
            Found::Absent => Disk::Absent,
            Found::Blocked => Disk::Blocked,
        };
        states.insert(path, state);
    }
    let blobs = repo.write_files(&files).await?;
    for ((path, mode), blob) in names.into_iter().zip(modes).zip(blobs) {
        states.insert(path, Disk::File(FileEntry { mode, blob }));
    }
    Ok(states)
}

pub(crate) async fn read_one(
    repo: &CheckpointRepo,
    root: &Path,
    path: &str,
) -> Result<Disk, CheckpointError> {
    let mut states = read(repo, root, BTreeSet::from([path.to_string()])).await?;
    Ok(states.remove(path).unwrap_or(Disk::Blocked))
}

/// Write the new content of `target` to a temporary file next to it, ready to
/// be renamed over it. Dropping the result removes the temporary file.
pub(crate) fn stage(target: &Path, mode: u32, bytes: &[u8]) -> std::io::Result<tempfile::TempPath> {
    let parent = target
        .parent()
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    std::fs::create_dir_all(parent)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".vst-revert-");
    if mode == SYMLINK {
        let link_to = std::ffi::OsStr::from_bytes(bytes);
        let link = builder.make_in(parent, |at| std::os::unix::fs::symlink(link_to, at))?;
        return Ok(link.into_temp_path());
    }
    let mut file = builder.tempfile_in(parent)?;
    file.write_all(bytes)?;
    // Keep the permissions of the file being replaced, except for "executable".
    let kept = std::fs::symlink_metadata(target)
        .ok()
        .filter(|meta| meta.is_file())
        .map_or(0o644, |meta| meta.permissions().mode() & 0o7777);
    let permissions = if mode == EXECUTABLE {
        kept | ((kept & 0o444) >> 2)
    } else {
        kept & !0o111
    };
    file.as_file()
        .set_permissions(Permissions::from_mode(permissions))?;
    Ok(file.into_temp_path())
}
