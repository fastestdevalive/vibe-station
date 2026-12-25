//! Text of one file's diff and the rename map of a diff scope, for re-anchoring
//! review comments.
//!
//! Same git flags as the gutter diff in `vst-routes` (`color.diff=false`,
//! `core.quotepath=false`, `--no-color`) plus `GIT_TERMINAL_PROMPT=0`. Every call
//! is bounded: a timeout and `kill_on_drop`, so a hung git never pins a re-anchor
//! pass.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use tokio::process::Command;
use vst_types::comment_anchor::DiffScope;

/// Upper bound for one git invocation.
pub const GIT_TIMEOUT: Duration = Duration::from_secs(15);

/// Why a diff query failed. The caller keeps the last known anchor.
#[derive(Debug, thiserror::Error)]
pub enum DiffTextError {
    #[error("branch diff needs a base sha")]
    MissingBase,
    #[error("base sha is not a hex object id")]
    InvalidBase,
    #[error("git did not finish within {0:?}")]
    TimedOut(Duration),
    #[error("failed to run git: {0}")]
    Io(#[from] std::io::Error),
    #[error("git diff failed: {0}")]
    Git(String),
}

/// Whether `s` is a plain abbreviated or full object id: `^[0-9a-f]{7,64}$`.
/// Anything else (notably a leading `-`) must never reach git as a revision.
pub fn is_valid_base_sha(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn base_arg(scope: DiffScope, base_sha: Option<&str>) -> Result<String, DiffTextError> {
    match scope {
        DiffScope::Local => Ok("HEAD".to_string()),
        DiffScope::Branch => {
            let sha = base_sha
                .filter(|s| !s.is_empty())
                .ok_or(DiffTextError::MissingBase)?;
            if is_valid_base_sha(sha) {
                Ok(sha.to_string())
            } else {
                Err(DiffTextError::InvalidBase)
            }
        }
    }
}

/// Run git with the shared flags. `diff` exits 1 for "differences found" with
/// `--no-index`; `ok_codes` lists the accepted non-zero codes.
async fn run(root: &Path, args: &[&str], ok_codes: &[i32]) -> Result<Vec<u8>, DiffTextError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(root)
        .args(["-c", "color.diff=false", "-c", "core.quotepath=false"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("TZ", "UTC")
        .kill_on_drop(true);
    let out = tokio::time::timeout(GIT_TIMEOUT, cmd.output())
        .await
        .map_err(|_| DiffTextError::TimedOut(GIT_TIMEOUT))??;
    let code = out.status.code().unwrap_or(-1);
    if !out.status.success() && !ok_codes.contains(&code) {
        return Err(DiffTextError::Git(
            String::from_utf8_lossy(&out.stderr).trim().to_string(),
        ));
    }
    Ok(out.stdout)
}

/// Unified diff of `path` for a diff scope: working tree against `HEAD`
/// (`Local`) or against `base_sha` (`Branch`). `old_path` is the file's name at
/// the base when it was renamed (it is added to the pathspec so git pairs the
/// two). An untracked file in the local scope diffs against `/dev/null`.
///
/// # Errors
/// [`DiffTextError`] when git fails, hangs, or a branch diff has no base.
pub async fn file_diff(
    root: &Path,
    scope: DiffScope,
    base_sha: Option<&str>,
    path: &str,
    old_path: Option<&str>,
) -> Result<String, DiffTextError> {
    let base = base_arg(scope, base_sha)?;
    let mut args = vec![
        "diff",
        "--no-color",
        "--find-renames",
        "--end-of-options",
        base.as_str(),
        "--",
    ];
    if let Some(old) = old_path.filter(|o| *o != path) {
        args.push(old);
    }
    args.push(path);
    let out = run(root, &args, &[]).await?;
    if out.is_empty() && scope == DiffScope::Local {
        let tracked = run(root, &["ls-files", "--error-unmatch", "--", path], &[1])
            .await
            .map(|o| !o.is_empty())
            .unwrap_or(false);
        if !tracked && root.join(path).is_file() {
            let args = ["diff", "--no-color", "--no-index", "--", "/dev/null", path];
            let out = run(root, &args, &[1]).await?;
            return Ok(String::from_utf8_lossy(&out).into_owned());
        }
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Absolute git dir of the checkout at `root` (`git rev-parse --absolute-git-dir`).
/// For a linked worktree this is `<main>/.git/worktrees/<name>`, outside `root`.
///
/// # Errors
/// [`DiffTextError`] when `root` is not a git checkout, or git fails or hangs.
pub async fn git_dir(root: &Path) -> Result<std::path::PathBuf, DiffTextError> {
    let out = run(root, &["rev-parse", "--absolute-git-dir"], &[]).await?;
    let text = String::from_utf8_lossy(&out);
    let line = text.trim();
    if line.is_empty() {
        return Err(DiffTextError::Git("empty git dir".into()));
    }
    Ok(std::path::PathBuf::from(line))
}

/// Renames of a diff scope as `old path -> new path`
/// (`git diff -M --name-status -z`). Empty when there are none.
///
/// # Errors
/// [`DiffTextError`] when git fails, hangs, or a branch diff has no base.
pub async fn rename_map(
    root: &Path,
    scope: DiffScope,
    base_sha: Option<&str>,
) -> Result<HashMap<String, String>, DiffTextError> {
    let base = base_arg(scope, base_sha)?;
    let out = run(
        root,
        &[
            "diff",
            "-M",
            "--name-status",
            "-z",
            "--end-of-options",
            base.as_str(),
        ],
        &[],
    )
    .await?;
    Ok(parse_rename_map(&String::from_utf8_lossy(&out)))
}

/// The last two commits of `HEAD` that removed a path.
#[derive(Debug, Default)]
pub struct Removals {
    in_head: bool,
    /// `(authored, committed)`, newest first.
    dates: Vec<(String, String)>,
    /// What the newest one renamed the path to.
    target: Option<String>,
}

impl Removals {
    /// Whether any removal may be later than `after`.
    pub fn removed_after(&self, after: &str) -> bool {
        let after = after.get(..19).unwrap_or_default();
        self.dates
            .iter()
            .any(|(a, c)| a.as_str() > after || c.as_str() > after)
    }

    /// Where the path was renamed to after `after`
    /// (`YYYY-MM-DDTHH:MM:SS…`, UTC). `None` while `HEAD` has the path (an
    /// uncommitted delete has no history), when the newest removal was not both
    /// authored and committed later (a rebase renews only the commit date of an
    /// old rename), and when the one before may be later too: the name was
    /// reused, so which file the newest moved is unknown.
    pub fn rename_after(&self, after: &str) -> Option<&str> {
        let after = after.get(..19)?;
        let later = |d: &(String, String)| d.0.as_str() > after && d.1.as_str() > after;
        let reused = self
            .dates
            .get(1)
            .is_some_and(|(a, c)| a.as_str() > after || c.as_str() > after);
        if self.in_head || reused || !self.dates.first().is_some_and(later) {
            return None;
        }
        self.target.as_deref()
    }
}

async fn head_has(root: &Path, path: &str) -> Result<bool, DiffTextError> {
    let args = ["--literal-pathspecs", "ls-tree", "HEAD", "--", path];
    Ok(!run(root, &args, &[]).await?.is_empty())
}

/// The removals of `path` (relative to `root`) since `since`, where the history
/// walk stops.
///
/// # Errors
/// [`DiffTextError`] when git fails or hangs.
pub async fn path_removals(
    root: &Path,
    path: &str,
    since: &str,
) -> Result<Removals, DiffTextError> {
    let Some(since) = since.get(..19) else {
        return Ok(Removals::default());
    };
    let since = format!("--since={since}Z");
    let out = run(
        root,
        &[
            "--literal-pathspecs",
            "log",
            "-n2",
            "--no-show-signature",
            "--no-renames",
            "--diff-filter=D",
            &since,
            "--date=format-local:%Y-%m-%dT%H:%M:%S",
            "--format=%H %ad %cd",
            "HEAD",
            "--",
            path,
        ],
        &[],
    )
    .await?;
    let mut removals = Removals {
        in_head: head_has(root, path).await?,
        ..Removals::default()
    };
    let mut newest = None;
    for line in String::from_utf8_lossy(&out).lines() {
        let mut it = line.split_whitespace();
        if let (Some(commit), Some(a), Some(c)) = (it.next(), it.next(), it.next()) {
            if is_valid_base_sha(commit) {
                newest.get_or_insert_with(|| commit.to_string());
                removals.dates.push((a.to_string(), c.to_string()));
            }
        }
    }
    if let Some(commit) = newest.filter(|_| !removals.in_head) {
        let parent = format!("{commit}^");
        let args = [
            "diff",
            "-M",
            "--name-status",
            "-z",
            "--relative",
            "--end-of-options",
            &parent,
            &commit,
        ];
        let out = run(root, &args, &[]).await?;
        removals.target = parse_rename_map(&String::from_utf8_lossy(&out)).remove(path);
    }
    Ok(removals)
}

/// `HEAD` has `present` as it is now, and nothing in its history ever touched `absent`.
///
/// # Errors
/// [`DiffTextError`] when git fails or hangs.
pub async fn head_never_had(
    root: &Path,
    present: &str,
    absent: &str,
) -> Result<bool, DiffTextError> {
    if !head_has(root, present).await? {
        return Ok(false);
    }
    // A changed or re-created file is not the one `HEAD` has (exit 1: differs).
    let args = [
        "--literal-pathspecs",
        "diff",
        "--quiet",
        "HEAD",
        "--",
        present,
    ];
    match run(root, &args, &[]).await {
        Ok(_) => {}
        Err(DiffTextError::Git(_)) => return Ok(false),
        Err(e) => return Err(e),
    }
    let args = [
        "--literal-pathspecs",
        "log",
        "-n1",
        "--no-show-signature",
        "--format=%H",
        "HEAD",
        "--",
        absent,
    ];
    Ok(run(root, &args, &[]).await?.is_empty())
}

/// The untracked files of `root` that are not ignored, relative to it.
pub async fn untracked_files(root: &Path) -> Result<Vec<String>, DiffTextError> {
    let out = run(
        root,
        &["ls-files", "-z", "--others", "--exclude-standard"],
        &[],
    )
    .await?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect())
}

/// Parse `--name-status -z`: `R<score>\0old\0new\0`, `C<score>\0old\0new\0`
/// (copies are not moves and are skipped), `X\0path\0` for the rest.
pub fn parse_rename_map(stdout: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut it = stdout.split('\0').filter(|s| !s.is_empty());
    while let Some(status) = it.next() {
        match status.chars().next() {
            Some('R') => {
                if let (Some(old), Some(new)) = (it.next(), it.next()) {
                    map.insert(old.to_string(), new.to_string());
                }
            }
            Some('C') => {
                it.next();
                it.next();
            }
            _ => {
                it.next();
            }
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_renames_and_skips_copies_and_plain_entries() {
        let raw =
            "M\0a.rs\0R100\0old/x.rs\0new/x.rs\0C75\0c.rs\0c2.rs\0A\0b.rs\0R086\0q.md\0r.md\0";
        let m = parse_rename_map(raw);
        assert_eq!(m.len(), 2);
        assert_eq!(m["old/x.rs"], "new/x.rs");
        assert_eq!(m["q.md"], "r.md");
    }

    #[tokio::test]
    async fn a_branch_diff_without_a_base_is_refused() {
        let r = rename_map(Path::new("."), DiffScope::Branch, None).await;
        assert!(matches!(r, Err(DiffTextError::MissingBase)));
    }
}
