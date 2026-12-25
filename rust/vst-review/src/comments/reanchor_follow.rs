//! Following a commented file that was renamed. In order: the very same file
//! (inode and content) under another name; git's rename pairing, which compares
//! content only and so may pair a copy (first of a diff against `HEAD` or a
//! branch base, then of the commit that removed the path); the path the comment
//! came from, if it holds that content again. Never a guess: no match, two
//! matches or a candidate list that could not be read in full means the comment
//! stays.
//!
//! Commented files are fingerprinted while they exist, in memory only, so a
//! rename made while the daemon is down is followed only if git pairs it.

use std::collections::{BTreeSet, HashMap};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use sha2::{Digest, Sha256};
use vst_types::artifacts::ScopeKind;
use vst_types::comment_anchor::{DiffScope, PathKind};

use crate::comments::handle::{lock, ReviewHandle};
use crate::comments::reanchor::{Base, PassCtx, MAX_RENAME_HOPS};

/// Larger files (and empty ones) are not followed by content.
const MAX_FOLLOW_BYTES: u64 = 64 * 1024 * 1024;
/// Entries of the old directory, or untracked files, that are still all checked.
const MAX_LISTED: usize = 2000;

/// Which file it is: a plain rename keeps all of these.
#[derive(Clone, Copy, PartialEq)]
struct Stat {
    dev: u64,
    ino: u64,
    size: u64,
    modified: Option<SystemTime>,
}

#[derive(Clone, Copy)]
struct Print {
    stat: Stat,
    sha: [u8; 32],
}

/// Fingerprints of the commented files, by absolute path.
#[derive(Default)]
pub(crate) struct Prints(Mutex<HashMap<PathBuf, Print>>);

/// Of a regular file (not a symlink).
fn stat(path: &Path) -> Option<Stat> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    meta.is_file().then(|| Stat {
        dev: meta.dev(),
        ino: meta.ino(),
        size: meta.len(),
        modified: meta.modified().ok(),
    })
}

fn followable(size: u64) -> bool {
    size > 0 && size <= MAX_FOLLOW_BYTES
}

fn hash(path: &Path) -> Option<[u8; 32]> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?.take(MAX_FOLLOW_BYTES);
    let mut sha = Sha256::new();
    let mut buf = vec![0; 64 * 1024];
    loop {
        match file.read(&mut buf).ok()? {
            0 => return Some(sha.finalize().into()),
            n => sha.update(&buf[..n]),
        }
    }
}

impl Prints {
    /// Fingerprint `path` if it changed since the last look. A missing file
    /// keeps what it had: that is what a rename is matched against.
    fn record(&self, path: &Path) {
        let Some(now) = stat(path) else {
            return;
        };
        if !followable(now.size) {
            lock(&self.0).remove(path);
            return;
        }
        if self.get(path).is_some_and(|p| p.stat == now) {
            return;
        }
        // A read that fails (the file just moved on) keeps the old print.
        if let Some(sha) = hash(path) {
            lock(&self.0).insert(path.to_path_buf(), Print { stat: now, sha });
        }
    }

    fn get(&self, path: &Path) -> Option<Print> {
        lock(&self.0).get(path).copied()
    }

    /// `other` holds what `old` last held.
    fn same_content(&self, old: &Path, other: &Path) -> bool {
        let Some(want) = self.get(old) else {
            return false;
        };
        stat(other).is_some_and(|s| s.size == want.stat.size) && hash(other) == Some(want.sha)
    }

    /// The one candidate that is the file `old` was, unchanged.
    fn find(&self, old: &Path, root: Option<&Path>, listed: BTreeSet<PathBuf>) -> Option<PathBuf> {
        let want = self.get(old)?;
        let root = root.map(std::fs::canonicalize).transpose().ok()?;
        let mut found = None;
        for p in listed {
            // An identical file that already existed has its own inode.
            let same_file = stat(&p).is_some_and(|s| {
                (s.dev, s.ino, s.size) == (want.stat.dev, want.stat.ino, want.stat.size)
            });
            if p == old || !same_file {
                continue;
            }
            // A symlinked directory must not lead the read out of the checkout.
            let inside = match &root {
                Some(r) => std::fs::canonicalize(&p).is_ok_and(|c| c.starts_with(r)),
                None => true,
            };
            if inside && hash(&p) == Some(want.sha) && found.replace(p).is_some() {
                return None;
            }
        }
        found
    }
}

/// The files next to `old`, plus `more`; `None` when there are too many to check.
fn candidates(old: &Path, more: &[PathBuf]) -> Option<BTreeSet<PathBuf>> {
    let mut out: BTreeSet<PathBuf> = more.iter().cloned().collect();
    // The old directory may be gone with the file.
    if let Some(entries) = old.parent().and_then(|d| std::fs::read_dir(d).ok()) {
        for (n, entry) in entries.enumerate() {
            if n >= MAX_LISTED {
                return None;
            }
            out.insert(entry.ok()?.path());
        }
    }
    Some(out)
}

/// A rename already committed, which no diff against `HEAD` shows: the pairing
/// of the commit that removed the path, if made after the comment. A later
/// hop may also be an uncommitted rename. A name that was reused is not
/// followed.
async fn find_committed_move(ctx: &mut PassCtx, key: &str) -> Option<String> {
    let after = ctx.commented_at.clone();
    let head = ctx.renames(&(DiffScope::Local, None)).await?;
    let mut cur = key.to_string();
    for hop in 0..MAX_RENAME_HOPS {
        let removals = ctx.removals(&cur).await?;
        cur = match head.get(&cur) {
            Some(next) if hop > 0 && !removals.removed_after(&after) => next.clone(),
            _ => removals.rename_after(&after)?.to_string(),
        };
        if ctx.root.join(&cur).is_file() {
            // Removed since: what is there now may be another file.
            let reused = ctx.removals(&cur).await?.removed_after(&after);
            return (!reused).then_some(cur);
        }
    }
    None
}

impl ReviewHandle {
    /// Fingerprint a commented file as it is now.
    pub(crate) async fn remember_file(&self, path: PathBuf) {
        let me = self.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(w) = me.watching() {
                w.prints.record(&path);
            }
        })
        .await;
    }

    /// Where the vanished file `key` went (the new key), if that is certain.
    pub(crate) async fn follow_file(
        &self,
        ctx: &mut PassCtx,
        key: &str,
        kind: PathKind,
        moved_from: Option<&str>,
        base_sha: Option<String>,
    ) -> Option<String> {
        if let Some(to) = self.find_by_content(ctx, key, kind).await {
            return Some(to);
        }
        if kind == PathKind::Repo {
            if let Some(to) = self.find_move(ctx, key, base_sha).await {
                return Some(to);
            }
            if let Some(to) = find_committed_move(ctx, key).await {
                return Some(to);
            }
        }
        self.find_home(ctx, key, kind, moved_from?).await
    }

    /// A file moved back to where the comment came from, when nothing else says
    /// where it went: only if that path holds the same content, or is unchanged
    /// from a `HEAD` that never had `key` (another branch renamed it).
    async fn find_home(
        &self,
        ctx: &mut PassCtx,
        key: &str,
        kind: PathKind,
        prev: &str,
    ) -> Option<String> {
        if prev == key {
            return None;
        }
        // `join` keeps an artifact's absolute path as it is.
        let (old, home) = (ctx.root.join(key), ctx.root.join(prev));
        let (me, path) = (self.clone(), home.clone());
        let same = tokio::task::spawn_blocking(move || {
            me.watching()
                .is_some_and(|w| w.prints.same_content(&old, &path))
        })
        .await
        .ok()?;
        let other_branch = !same
            && kind == PathKind::Repo
            && home.is_file()
            && ctx.head_never_had(prev, key).await;
        if !same && !other_branch {
            return None;
        }
        if kind == PathKind::Artifact {
            self.0.artifacts.authorize_read(&ctx.scope, &home).await?;
        }
        Some(prev.to_string())
    }

    async fn find_by_content(
        &self,
        ctx: &mut PassCtx,
        key: &str,
        kind: PathKind,
    ) -> Option<String> {
        let (old, root) = match kind {
            PathKind::Repo => (ctx.root.join(key), Some(ctx.root.clone())),
            PathKind::Artifact => (PathBuf::from(key), None),
        };
        // Nothing to match against: list nothing.
        self.watching()?.prints.get(&old)?;
        let found = match ctx.followed.get(&(old.clone(), kind)) {
            Some(found) => found.clone(),
            None => {
                let untracked = match kind {
                    PathKind::Repo => ctx.untracked().await?,
                    PathKind::Artifact => Arc::default(),
                };
                if untracked.len() > MAX_LISTED {
                    return None;
                }
                let (me, path) = (self.clone(), old.clone());
                let found = tokio::task::spawn_blocking(move || {
                    let listed = candidates(&path, &untracked)?;
                    me.watching()?.prints.find(&path, root.as_deref(), listed)
                })
                .await
                .ok()?;
                ctx.followed.insert((old, kind), found.clone());
                found
            }
        }?;
        match kind {
            PathKind::Repo => Some(found.strip_prefix(&ctx.root).ok()?.to_str()?.to_string()),
            // Only a path the artifacts owner lets the user open.
            PathKind::Artifact => {
                self.0.artifacts.authorize_read(&ctx.scope, &found).await?;
                Some(found.to_str()?.to_string())
            }
        }
    }

    /// Where git says a vanished repo file went (a path relative to the root).
    /// A git failure counts as "no rename": the file IS gone, and the next
    /// change re-checks it.
    async fn find_move(
        &self,
        ctx: &mut PassCtx,
        key: &str,
        base_sha: Option<String>,
    ) -> Option<String> {
        let mut bases: Vec<Base> = vec![(DiffScope::Local, None)];
        if let Some(sha) = base_sha.filter(|s| !s.is_empty()) {
            bases.push((DiffScope::Branch, Some(sha)));
        }
        if ctx.worktree_base.is_none() {
            let sha = match ctx.scope.scope_kind {
                ScopeKind::Worktree => self
                    .0
                    .store
                    .get_all_projects()
                    .await
                    .into_iter()
                    .flat_map(|p| p.worktrees)
                    .find(|wt| wt.id == ctx.scope.scope_id)
                    .map(|wt| wt.base_sha)
                    .filter(|s| !s.is_empty()),
                ScopeKind::Project | ScopeKind::Vibe => None,
            };
            ctx.worktree_base = Some(sha);
        }
        if let Some(Some(sha)) = &ctx.worktree_base {
            let b = (DiffScope::Branch, Some(sha.clone()));
            if !bases.contains(&b) {
                bases.push(b);
            }
        }
        for base in &bases {
            let Some(map) = ctx.renames(base).await else {
                continue;
            };
            let mut cur = key.to_string();
            for _ in 0..MAX_RENAME_HOPS {
                match map.get(&cur) {
                    Some(next) => cur.clone_from(next),
                    None => break,
                }
            }
            if cur != key && ctx.root.join(&cur).is_file() {
                return Some(cur);
            }
        }
        None
    }
}
