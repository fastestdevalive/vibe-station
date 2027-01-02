//! Zero-exec gitdir, ref, and HEAD file readers.

use std::path::{Path, PathBuf};

/// The resolved git directories of a worktree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitDirs {
    /// The worktree's private gitdir (`<common>/worktrees/<id>`), whose `HEAD`
    /// points at the worktree's own branch.
    pub gitdir: PathBuf,
    /// The repository's shared gitdir (`<repo>/.git`) — holds `refs/`.
    pub common_dir: PathBuf,
}

/// Outcome of reading one ref straight from the ref files.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RefLookup {
    Found(String),
    /// Definitely not there (no loose file, no `packed-refs` entry).
    Absent,
    /// Cannot be decided from files (reftable, symbolic ref, IO error): the
    /// caller must ask git.
    Unreadable,
}

#[must_use]
pub fn is_sha(text: &str) -> bool {
    text.len() >= 7 && text.chars().all(|c| c.is_ascii_hexdigit())
}

/// Resolve a worktree's gitdir + the repository's common gitdir from `.git`
/// alone (no exec). `None` when `.git` is missing or points at a missing
/// gitdir.
#[must_use]
pub fn git_dirs(worktree: &Path) -> Option<GitDirs> {
    let dot_git = worktree.join(".git");
    let meta = std::fs::metadata(&dot_git).ok()?;
    if meta.is_dir() {
        return Some(GitDirs {
            gitdir: dot_git.clone(),
            common_dir: dot_git,
        });
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let target = text.trim().strip_prefix("gitdir:")?.trim().to_string();
    if target.is_empty() {
        return None;
    }
    let gitdir = PathBuf::from(&target);
    let gitdir = if gitdir.is_absolute() {
        gitdir
    } else {
        worktree.join(gitdir)
    };
    if !gitdir.exists() {
        return None;
    }
    // A linked worktree's gitdir carries a `commondir` file (usually
    // `../..`); a gitdir without one (a submodule checkout) is its own common
    // dir. Absence of a ref is authoritative, so a wrong path is not allowed.
    let common_dir = match std::fs::read_to_string(gitdir.join("commondir")) {
        Ok(text) => {
            let common = gitdir.join(text.trim());
            if !common.exists() {
                return None;
            }
            common
        }
        Err(_) => gitdir.clone(),
    };
    Some(GitDirs { gitdir, common_dir })
}

/// Read one ref from `<common>/<name>`, then `<common>/packed-refs`.
#[must_use]
pub fn read_ref_file(common_dir: &Path, name: &str) -> RefLookup {
    if common_dir.join("reftable").exists() {
        return RefLookup::Unreadable;
    }
    match std::fs::read_to_string(common_dir.join(name)) {
        Ok(text) => {
            let text = text.trim();
            return if is_sha(text) {
                RefLookup::Found(text.to_string())
            } else {
                RefLookup::Unreadable
            };
        }
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::IsADirectory
            ) => {}
        Err(_) => return RefLookup::Unreadable,
    }
    let packed = match std::fs::read_to_string(common_dir.join("packed-refs")) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return RefLookup::Absent,
        Err(_) => return RefLookup::Unreadable,
    };
    for line in packed.lines() {
        if line.starts_with('#') || line.starts_with('^') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let (Some(sha), Some(refname)) = (parts.next(), parts.next()) else {
            continue;
        };
        if refname == name && is_sha(sha) {
            return RefLookup::Found(sha.to_string());
        }
    }
    RefLookup::Absent
}

/// Read `<gitdir>/HEAD` (a symbolic ref into the common dir, or a raw SHA).
#[must_use]
pub fn read_head_file(gitdir: &Path, common_dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(gitdir.join("HEAD")).ok()?;
    let text = text.trim();
    if let Some(refname) = text.strip_prefix("ref:") {
        return match read_ref_file(common_dir, refname.trim()) {
            RefLookup::Found(sha) => Some(sha),
            RefLookup::Absent | RefLookup::Unreadable => None,
        };
    }
    is_sha(text).then(|| text.to_string())
}
