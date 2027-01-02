//! The private bare repository that holds snapshots, and the only place git is
//! run on it.
//!
//! Every call starts from a clean git environment (no inherited `GIT_*`, no
//! system or global config) so snapshots are raw bytes and no user hook,
//! filter or line-ending rule touches them.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use vst_types::{FileEntry, TreeId};

use crate::CheckpointError;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const GC_TIMEOUT: Duration = Duration::from_secs(600);
/// Paths per `hash-object` call, well under the argument length limit.
const HASH_BATCH: usize = 200;
/// Mode of a nested repository entry; submodule contents are out of scope.
const GITLINK_MODE: u32 = 0o160_000;
const ATTRIBUTES: &str = "* -text -filter -ident -working-tree-encoding\n";
const CONFIG: &[(&str, &str)] = &[
    ("core.autocrlf", "false"),
    ("core.safecrlf", "false"),
    ("core.fsmonitor", "false"),
    ("core.hooksPath", "/dev/null"),
    ("gc.auto", "0"),
];

/// One path that differs between two trees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreeChange {
    pub path: String,
    /// Set for a rename.
    pub old_path: Option<String>,
    pub before: Option<FileEntry>,
    pub after: Option<FileEntry>,
}

/// A `git` command that ignores whatever `GIT_*` the daemon inherited.
pub(crate) fn clean_git() -> Command {
    clean(Command::new(vst_proc::path_lookup::tool_program("git")))
}

fn clean(mut cmd: Command) -> Command {
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(name);
        }
    }
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd
}

/// Run to completion and return stdout. Dropping the future kills git.
pub(crate) async fn run(
    cmd: Command,
    what: &str,
    stdin: Option<&[u8]>,
) -> Result<Vec<u8>, CheckpointError> {
    let output = output(cmd, what, stdin, COMMAND_TIMEOUT).await?;
    if !output.status.success() {
        return Err(failed(what, &output.stderr));
    }
    Ok(output.stdout)
}

fn failed(what: &str, stderr: &[u8]) -> CheckpointError {
    CheckpointError::Git {
        command: what.to_string(),
        stderr: String::from_utf8_lossy(stderr).chars().take(500).collect(),
    }
}

/// [`run`] for callers that read the exit status themselves.
async fn output(
    mut cmd: Command,
    what: &str,
    stdin: Option<&[u8]>,
    timeout: Duration,
) -> Result<Output, CheckpointError> {
    cmd.stdin(if stdin.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => CheckpointError::GitMissing,
        _ => CheckpointError::Io(e),
    })?;
    let pipe = child.stdin.take();
    // Feed stdin while reading stdout, or a large batch fills both pipes.
    let feed = async {
        match (pipe, stdin) {
            (Some(mut pipe), Some(bytes)) => pipe.write_all(bytes).await,
            _ => Ok(()),
        }
    };
    let (fed, output) = tokio::time::timeout(timeout, async {
        tokio::join!(feed, child.wait_with_output())
    })
    .await
    .map_err(|_| CheckpointError::TimedOut(what.to_string()))?;
    let output = output?;
    // A git that failed explains more than the pipe it closed on us.
    if output.status.success() {
        fed?;
    }
    Ok(output)
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_string()
}

/// The work tree, index and exclude list of one snapshotted root.
pub(crate) struct WorkTree<'a> {
    pub root: &'a Path,
    pub index: &'a Path,
    pub exclude: &'a Path,
}

/// A private bare repository.
#[derive(Clone, Debug)]
pub struct CheckpointRepo {
    dir: PathBuf,
}

impl CheckpointRepo {
    /// Open the repository at `dir`, creating it on first use.
    pub async fn open(dir: PathBuf) -> Result<Self, CheckpointError> {
        let repo = Self { dir };
        let attributes = repo.dir.join("info").join("attributes");
        // Written last, so a creation cut short is finished next time.
        if tokio::fs::try_exists(&attributes).await? {
            return Ok(repo);
        }
        tokio::fs::create_dir_all(&repo.dir).await?;
        repo.git(&["init", "--bare", "--quiet", "--template="])
            .await?;
        for (key, value) in CONFIG {
            repo.git(&["config", key, value]).await?;
        }
        tokio::fs::create_dir_all(repo.dir.join("info")).await?;
        tokio::fs::write(&attributes, ATTRIBUTES).await?;
        Ok(repo)
    }

    fn command(&self) -> Command {
        self.on_repo(clean_git())
    }

    fn on_repo(&self, mut cmd: Command) -> Command {
        cmd.env("GIT_DIR", &self.dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .current_dir(&self.dir);
        cmd
    }

    /// Run git on the repository alone (no work tree).
    pub async fn git(&self, args: &[&str]) -> Result<Vec<u8>, CheckpointError> {
        let mut cmd = self.command();
        cmd.args(args);
        run(cmd, args[0], None).await
    }

    /// Run git with `tree` as the work tree.
    pub(crate) async fn git_in(
        &self,
        tree: &WorkTree<'_>,
        args: &[&str],
    ) -> Result<Vec<u8>, CheckpointError> {
        self.git_in_with(tree, args, None).await
    }

    pub(crate) async fn git_in_with(
        &self,
        tree: &WorkTree<'_>,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> Result<Vec<u8>, CheckpointError> {
        let mut cmd = self.command();
        let mut exclude = std::ffi::OsString::from("core.excludesFile=");
        exclude.push(tree.exclude);
        cmd.env("GIT_WORK_TREE", tree.root)
            .env("GIT_INDEX_FILE", tree.index)
            .current_dir(tree.root)
            .arg("-c")
            .arg(exclude)
            .args(args);
        run(cmd, args[0], stdin).await
    }

    pub async fn update_ref(&self, name: &str, tree: &TreeId) -> Result<(), CheckpointError> {
        self.git(&["update-ref", name, tree.as_str()]).await?;
        Ok(())
    }

    /// Store `bytes` as they are and return the blob id.
    pub async fn write_blob(&self, bytes: &[u8]) -> Result<String, CheckpointError> {
        let mut cmd = self.command();
        cmd.args(["hash-object", "-w", "--no-filters", "--stdin"]);
        Ok(text(&run(cmd, "hash-object", Some(bytes)).await?))
    }

    /// Store the bytes of regular files as blobs; ids in the same order.
    pub(crate) async fn write_files(
        &self,
        paths: &[PathBuf],
    ) -> Result<Vec<String>, CheckpointError> {
        let mut ids = Vec::new();
        for batch in paths.chunks(HASH_BATCH) {
            let mut cmd = self.command();
            cmd.args(["hash-object", "-w", "--no-filters", "--"])
                .args(batch);
            let out = run(cmd, "hash-object", None).await?;
            ids.extend(text(&out).lines().map(str::to_string));
        }
        Ok(ids)
    }

    /// A flat tree of `(name, blob)`; used to compare or pin many blobs at once.
    pub(crate) async fn flat_tree(
        &self,
        entries: &[(String, &str)],
    ) -> Result<TreeId, CheckpointError> {
        let listing: String = entries
            .iter()
            .map(|(name, blob)| format!("100644 blob {blob}\t{name}\n"))
            .collect();
        let mut cmd = self.command();
        cmd.arg("mktree");
        Ok(TreeId::new(text(
            &run(cmd, "mktree", Some(listing.as_bytes())).await?,
        )))
    }

    /// Lines added and removed per name between two flat trees; `None` for a
    /// binary file. Names whose blobs are equal are absent.
    pub(crate) async fn numstat(
        &self,
        a: &TreeId,
        b: &TreeId,
    ) -> Result<HashMap<String, Option<(u32, u32)>>, CheckpointError> {
        let out = self
            .git(&[
                "diff-tree",
                "-r",
                "--no-renames",
                "--numstat",
                a.as_str(),
                b.as_str(),
            ])
            .await?;
        Ok(text(&out)
            .lines()
            .filter_map(|line| {
                let mut fields = line.split('\t');
                let (added, removed, name) = (fields.next()?, fields.next()?, fields.next()?);
                let counts = added.parse().ok().zip(removed.parse().ok());
                Some((name.to_string(), counts))
            })
            .collect())
    }

    /// Three-way text merge: apply the change from `base` to `theirs` onto
    /// `ours`. `None` when the two sides touch the same lines.
    pub(crate) async fn merge_file(
        &self,
        ours: &[u8],
        base: &[u8],
        theirs: &[u8],
    ) -> Result<Option<Vec<u8>>, CheckpointError> {
        let dir = tempfile::tempdir_in(&self.dir)?;
        let mut cmd = self.command();
        cmd.args(["merge-file", "-p", "-q"]);
        for (name, bytes) in [("ours", ours), ("base", base), ("theirs", theirs)] {
            let file = dir.path().join(name);
            tokio::fs::write(&file, bytes).await?;
            cmd.arg(file);
        }
        let out = output(cmd, "merge-file", None, COMMAND_TIMEOUT).await?;
        match out.status.code() {
            Some(0) => Ok(Some(out.stdout)),
            // The exit status is the number of conflicts.
            Some(1..=127) => Ok(None),
            _ => Err(failed("merge-file", &out.stderr)),
        }
    }

    pub(crate) async fn delete_refs(&self, prefix: &str) -> Result<(), CheckpointError> {
        let out = self
            .git(&["for-each-ref", "--format=delete %(refname)", prefix])
            .await?;
        let mut cmd = self.command();
        cmd.args(["update-ref", "--stdin"]);
        run(cmd, "update-ref", Some(&out)).await?;
        Ok(())
    }

    /// Drop unreferenced objects older than a day, at low priority.
    pub(crate) async fn gc(&self) -> Result<(), CheckpointError> {
        let mut cmd = self.on_repo(clean(Command::new(vst_proc::path_lookup::tool_program(
            "nice",
        ))));
        cmd.arg(vst_proc::path_lookup::tool_program("git")).args([
            "gc",
            "--quiet",
            "--prune=1.day.ago",
        ]);
        let out = output(cmd, "gc", None, GC_TIMEOUT).await?;
        if !out.status.success() {
            return Err(failed("gc", &out.stderr));
        }
        Ok(())
    }

    pub async fn read_blob(&self, id: &str) -> Result<Vec<u8>, CheckpointError> {
        self.git(&["cat-file", "blob", id]).await
    }

    /// Many blobs through one git process.
    pub async fn read_blobs(
        &self,
        ids: &[&str],
    ) -> Result<HashMap<String, Vec<u8>>, CheckpointError> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut cmd = self.command();
        cmd.args(["cat-file", "--batch"]);
        let request: String = ids.iter().map(|id| format!("{id}\n")).collect();
        let out = run(cmd, "cat-file", Some(request.as_bytes())).await?;
        parse_batch(&out).ok_or_else(|| CheckpointError::Git {
            command: "cat-file".into(),
            stderr: "unexpected batch output".into(),
        })
    }

    /// The file at `path` in `tree`, if there is one.
    pub async fn entry(
        &self,
        tree: &TreeId,
        path: &str,
    ) -> Result<Option<FileEntry>, CheckpointError> {
        let out = self
            .git(&[
                "--literal-pathspecs",
                "ls-tree",
                "-z",
                tree.as_str(),
                "--",
                path,
            ])
            .await?;
        // `<mode> <type> <id>\t<path>\0`
        let line = String::from_utf8_lossy(&out);
        let mut fields = line.split_ascii_whitespace();
        Ok(match (fields.next(), fields.next(), fields.next()) {
            (Some(mode), Some("blob"), Some(blob)) => file_entry(mode, blob),
            _ => None,
        })
    }

    /// What changed from tree `a` to tree `b`, renames detected. Paths that are
    /// not UTF-8 and nested repositories are left out.
    pub async fn diff_trees(
        &self,
        a: &TreeId,
        b: &TreeId,
    ) -> Result<Vec<TreeChange>, CheckpointError> {
        let out = self
            .git(&[
                "diff-tree",
                "-r",
                "-z",
                "-M",
                "--no-abbrev",
                a.as_str(),
                b.as_str(),
            ])
            .await?;
        Ok(parse_raw_diff(&out))
    }
}

/// `None` for "no file here" (mode 0) and for nested repositories.
fn file_entry(mode: &str, blob: &str) -> Option<FileEntry> {
    let mode = u32::from_str_radix(mode, 8).ok()?;
    (mode != 0 && mode != GITLINK_MODE).then(|| FileEntry {
        mode,
        blob: blob.to_string(),
    })
}

/// `diff-tree -r -z` raw records: `:<mode> <mode> <id> <id> <status>\0<path>\0`,
/// with a second path for renames.
fn parse_raw_diff(out: &[u8]) -> Vec<TreeChange> {
    let mut fields = out.split(|b| *b == 0);
    let mut changes = Vec::new();
    while let Some(header) = fields.next().filter(|h| h.starts_with(b":")) {
        let header = String::from_utf8_lossy(&header[1..]);
        let parts: Vec<&str> = header.split(' ').collect();
        let [old_mode, new_mode, old_id, new_id, status] = parts[..] else {
            break;
        };
        let Some(first) = fields.next() else { break };
        let (old_path, path) = if status.starts_with('R') {
            let Some(second) = fields.next() else { break };
            (Some(first), second)
        } else {
            (None, first)
        };
        if old_mode == "160000" || new_mode == "160000" {
            continue;
        }
        let Ok(path) = std::str::from_utf8(path) else {
            continue;
        };
        changes.push(TreeChange {
            path: path.to_string(),
            old_path: old_path.map(|p| String::from_utf8_lossy(p).into_owned()),
            before: file_entry(old_mode, old_id),
            after: file_entry(new_mode, new_id),
        });
    }
    changes
}

/// `cat-file --batch` output: `<id> <type> <size>\n<bytes>\n` per object.
fn parse_batch(mut out: &[u8]) -> Option<HashMap<String, Vec<u8>>> {
    let mut blobs = HashMap::new();
    while !out.is_empty() {
        let end = out.iter().position(|b| *b == b'\n')?;
        let header = std::str::from_utf8(&out[..end]).ok()?;
        let mut parts = header.split(' ');
        let (id, _, size) = (parts.next()?, parts.next()?, parts.next()?);
        let size: usize = size.parse().ok()?;
        let body = out.get(end + 1..end + 1 + size)?;
        blobs.insert(id.to_string(), body.to_vec());
        out = out.get(end + 2 + size..)?;
    }
    Some(blobs)
}
