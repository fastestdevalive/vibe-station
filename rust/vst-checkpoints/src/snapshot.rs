//! Turning a folder into a git tree.
//!
//! Each snapshotted root keeps its own index and exclude list inside the private
//! repository's folder, so a repeat snapshot only hashes what changed. Ignored
//! files are left out, and so are files too big or unreadable to keep: once
//! skipped, a file stays skipped for that root. Otherwise a file that shrank
//! would look newly created, and Revert would delete it.
//!
//! A file the user's repository tracks although an ignore rule matches it is
//! still their source, so it is added by name.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use vst_types::{CheckpointOff, CheckpointScope, TreeId};

use crate::repo::{clean_git, run, CheckpointRepo, WorkTree};
use crate::{CheckpointError, CheckpointService};

/// How much a snapshot may cost.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Larger files are left out.
    pub max_file_bytes: u64,
    /// A folder without git above either of these is refused.
    pub max_plain_files: usize,
    pub max_plain_bytes: u64,
    /// The first snapshot of a root hashes everything.
    pub first_timeout: Duration,
    pub later_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_file_bytes: 10 * 1024 * 1024,
            max_plain_files: 20_000,
            max_plain_bytes: 500 * 1024 * 1024,
            first_timeout: Duration::from_secs(30),
            later_timeout: Duration::from_secs(10),
        }
    }
}

/// The folder a scope snapshots: the git top level of its `cwd` when that lies
/// inside the scope root, else the scope root.
pub async fn resolve_root(scope: &CheckpointScope) -> PathBuf {
    let outer = canonical(&scope.root).await;
    let top = user_git(&scope.cwd, &["rev-parse", "--show-toplevel"]).await;
    match top {
        Some(top) => {
            let top = canonical(&top).await;
            if top.starts_with(&outer) {
                top
            } else {
                outer
            }
        }
        None => outer,
    }
}

async fn canonical(path: &Path) -> PathBuf {
    tokio::fs::canonicalize(path)
        .await
        .unwrap_or_else(|_| path.to_path_buf())
}

/// The files the user's repository tracks although an ignore rule matches them,
/// NUL separated. Read-only.
pub(crate) async fn tracked_ignored(dir: &Path) -> Result<Vec<u8>, CheckpointError> {
    let mut list = clean_git();
    list.arg("-C")
        .arg(dir)
        .args(["ls-files", "-z", "-ci", "--exclude-standard"]);
    run(list, "ls-files", None).await
}

/// Read one path-like answer from the **user's** repository. Read-only commands
/// only; `None` when `dir` is not in a repository or the value is unset.
pub(crate) async fn user_git(dir: &Path, args: &[&str]) -> Option<PathBuf> {
    let mut cmd = clean_git();
    cmd.arg("-C").arg(dir).args(args);
    let out = run(cmd, args[0], None).await.ok()?;
    let line = out.strip_suffix(b"\n").unwrap_or(&out);
    (!line.is_empty()).then(|| PathBuf::from(OsStr::from_bytes(line)))
}

impl CheckpointService {
    /// Snapshot the scope's folder.
    pub async fn snapshot(&self, scope: &CheckpointScope) -> Result<TreeId, CheckpointOff> {
        let root = resolve_root(scope).await;
        self.snapshot_root(&scope.repo_key, &root, &scope.excludes)
            .await
    }

    /// Snapshot an already resolved root.
    pub(crate) async fn snapshot_root(
        &self,
        repo_key: &str,
        root: &Path,
        excludes: &[String],
    ) -> Result<TreeId, CheckpointOff> {
        self.try_snapshot(repo_key, root, excludes)
            .await
            .map_err(|e| {
                tracing::warn!(repo_key, error = %e, "checkpoint snapshot failed");
                match e {
                    CheckpointError::GitMissing => CheckpointOff::GitMissing,
                    CheckpointError::TimedOut(_) => CheckpointOff::TimedOut,
                    CheckpointError::FolderTooLarge => CheckpointOff::FolderTooLarge,
                    _ => CheckpointOff::Failed,
                }
            })
    }

    async fn try_snapshot(
        &self,
        repo_key: &str,
        root: &Path,
        excludes: &[String],
    ) -> Result<TreeId, CheckpointError> {
        let repo = self.repo(repo_key).await?;
        let _index_owner = self.lock_path(root).await;
        let hash: String = Sha256::digest(root.as_os_str().as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let state = self.0.dir.join(repo_key).join("roots").join(&hash);
        tokio::fs::create_dir_all(&state).await?;
        // Lets cleanup tell that this root's folder is gone.
        tokio::fs::write(state.join("path"), root.as_os_str().as_bytes()).await?;
        let index = state.join("index");
        // A killed git leaves its lock; we hold the only right to this index.
        let _ = tokio::fs::remove_file(state.join("index.lock")).await;
        let limit = if tokio::fs::try_exists(&index).await? {
            self.0.limits.later_timeout
        } else {
            self.0.limits.first_timeout
        };
        let tree = WorkTree {
            root,
            index: &index,
            exclude: &state.join("exclude"),
        };
        let id = tokio::time::timeout(limit, self.write_tree(&repo, &tree, &state, excludes))
            .await
            .map_err(|_| CheckpointError::TimedOut("snapshot".into()))??;
        // The index is not something git's gc looks at: this ref keeps the
        // objects it names, after the turns that used them are released.
        repo.update_ref(&format!("refs/vst-root/{hash}"), &id)
            .await?;
        Ok(id)
    }

    async fn write_tree(
        &self,
        repo: &CheckpointRepo,
        tree: &WorkTree<'_>,
        state: &Path,
        excludes: &[String],
    ) -> Result<TreeId, CheckpointError> {
        let git_dir = user_git(tree.root, &["rev-parse", "--git-common-dir"])
            .await
            .map(|dir| tree.root.join(dir));
        let base = self
            .base_excludes(tree.root, git_dir.as_deref(), excludes)
            .await;
        let skipped_file = state.join("skipped");
        let mut skipped = read_or_empty(&skipped_file).await?;
        tokio::fs::write(tree.exclude, [&base[..], &skipped].concat()).await?;

        let list = ["ls-files", "-z", "--others", "--exclude-standard"];
        let untracked = repo.git_in(tree, &list).await?;
        let (root, limits) = (tree.root.to_path_buf(), self.0.limits.clone());
        let (new_skips, untracked) =
            blocking(move || split_skipped(&root, &untracked, &limits)).await?;
        if !new_skips.is_empty() {
            skipped.extend(new_skips);
            tokio::fs::write(&skipped_file, &skipped).await?;
            tokio::fs::write(tree.exclude, [&base[..], &skipped].concat()).await?;
        }

        if git_dir.is_none() {
            let tracked = repo.git_in(tree, &["ls-files", "-z", "--cached"]).await?;
            let (root, limits) = (tree.root.to_path_buf(), self.0.limits.clone());
            blocking(move || check_plain_size(&root, &[tracked, untracked].concat(), &limits))
                .await??;
        }

        // A file that vanishes while being added fails the first try.
        if repo.git_in(tree, &["add", "-A"]).await.is_err() {
            repo.git_in(tree, &["add", "-A"]).await?;
        }
        if git_dir.is_some() {
            self.add_tracked_ignored(repo, tree, &skipped_file, skipped)
                .await?;
        }
        let id = repo.git_in(tree, &["write-tree"]).await?;
        Ok(TreeId::new(String::from_utf8_lossy(&id).trim()))
    }

    /// Add the files the user's repository tracks despite ignoring them, which
    /// `add -A` passes over. Size limits apply to them as to any other file.
    async fn add_tracked_ignored(
        &self,
        repo: &CheckpointRepo,
        tree: &WorkTree<'_>,
        skipped_file: &Path,
        mut skipped: Vec<u8>,
    ) -> Result<(), CheckpointError> {
        let listed = tracked_ignored(tree.root).await?;
        if listed.is_empty() {
            return Ok(());
        }
        let (root, limits) = (tree.root.to_path_buf(), self.0.limits.clone());
        let known = skipped.clone();
        let (new_skips, keep) = blocking(move || {
            let known: HashSet<&[u8]> = known.split_inclusive(|b| *b == b'\n').collect();
            let mut present = Vec::new();
            for path in listed.split(|b| *b == 0).filter(|p| !p.is_empty()) {
                let meta = std::fs::symlink_metadata(root.join(OsStr::from_bytes(path)));
                // Deleted files and submodule folders have nothing to add.
                if meta.is_ok_and(|m| !m.is_dir()) && !known.contains(&exclude_line(path)[..]) {
                    present.extend_from_slice(path);
                    present.push(0);
                }
            }
            split_skipped(&root, &present, &limits)
        })
        .await?;
        if !new_skips.is_empty() {
            skipped.extend(new_skips);
            tokio::fs::write(skipped_file, &skipped).await?;
        }
        if !keep.is_empty() {
            let add = [
                "--literal-pathspecs",
                "add",
                "-f",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ];
            repo.git_in_with(tree, &add, Some(&keep)).await?;
        }
        Ok(())
    }

    /// The exclude patterns that do not depend on what was skipped. Later lines
    /// win, so ours come after the user's.
    async fn base_excludes(
        &self,
        root: &Path,
        git_dir: Option<&Path>,
        scope_excludes: &[String],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        let mut files = Vec::new();
        files.extend(global_excludes_file(root).await);
        files.extend(git_dir.map(|dir| dir.join("info").join("exclude")));
        for file in files {
            if let Ok(bytes) = tokio::fs::read(&file).await {
                out.extend(bytes);
                out.push(b'\n');
            }
        }
        out.extend(b".vibe-station/\n");
        for pattern in scope_excludes {
            out.extend(pattern.as_bytes());
            out.push(b'\n');
        }
        // Never snapshot the snapshots (a home directory used as a project).
        if let Ok(own) = canonical(&self.0.dir).await.strip_prefix(root) {
            out.extend(exclude_line(own.as_os_str().as_bytes()));
        }
        out
    }
}

async fn global_excludes_file(root: &Path) -> Option<PathBuf> {
    let configured = ["config", "--type=path", "--get", "core.excludesFile"];
    if let Some(path) = user_git(root, &configured).await {
        return Some(root.join(path));
    }
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| Path::new(&home).join(".config")))?;
    Some(config.join("git").join("ignore"))
}

async fn read_or_empty(path: &Path) -> Result<Vec<u8>, CheckpointError> {
    match tokio::fs::read(path).await {
        Ok(bytes) => Ok(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}

pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, CheckpointError> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| CheckpointError::Io(std::io::Error::other(e)))
}

/// An exclude line matching exactly the root-relative `path`.
fn exclude_line(path: &[u8]) -> Vec<u8> {
    let mut line = vec![b'/'];
    for &b in path {
        match b {
            b'\\' | b'*' | b'?' | b'[' | b' ' => line.extend([b'\\', b]),
            // A pattern cannot hold a line break.
            b'\n' | b'\r' => line.push(b'?'),
            _ => line.push(b),
        }
    }
    line.push(b'\n');
    line
}

/// Split untracked paths (NUL separated) into exclude lines for those we will
/// not keep and the NUL separated rest.
fn split_skipped(root: &Path, untracked: &[u8], limits: &Limits) -> (Vec<u8>, Vec<u8>) {
    let (mut skip, mut keep) = (Vec::new(), Vec::new());
    for path in untracked.split(|b| *b == 0).filter(|p| !p.is_empty()) {
        let file = root.join(OsStr::from_bytes(path));
        let too_big_or_unreadable = std::fs::symlink_metadata(&file).is_ok_and(|meta| {
            // Only regular files are opened: a pipe would block.
            meta.is_file()
                && (meta.len() > limits.max_file_bytes || std::fs::File::open(&file).is_err())
        });
        // A trailing slash is a nested repository, which git cannot snapshot.
        if too_big_or_unreadable || path.ends_with(b"/") {
            skip.extend(exclude_line(path));
        } else {
            keep.extend_from_slice(path);
            keep.push(0);
        }
    }
    (skip, keep)
}

fn check_plain_size(root: &Path, paths: &[u8], limits: &Limits) -> Result<(), CheckpointError> {
    let (mut files, mut bytes) = (0usize, 0u64);
    for path in paths.split(|b| *b == 0).filter(|p| !p.is_empty()) {
        let Ok(meta) = std::fs::symlink_metadata(root.join(OsStr::from_bytes(path))) else {
            continue;
        };
        files += 1;
        bytes += meta.len();
        if files > limits.max_plain_files || bytes > limits.max_plain_bytes {
            return Err(CheckpointError::FolderTooLarge);
        }
    }
    Ok(())
}
