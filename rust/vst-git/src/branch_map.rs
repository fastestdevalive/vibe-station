//! Bulk per-worktree git facts for the project map (`ahead`/`behind`, fork point, stacking, main tip).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::git::{GitError, GitRunner};

const CACHE_MAX: usize = 1024;
const FANOUT_CONCURRENCY: usize = 2;
/// Upper bound on measuring all rows. It covers the wait for the shared fan-out
/// permits, so a slow project cannot hold up another project's map for long.
const MEASURE_DEADLINE: Duration = Duration::from_secs(30);

/// Limit for one command of one row. Well under the deadline, so a few worktrees that
/// always hang cannot use it all up and keep the others from ever being measured.
const ROW_COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const TIMED_OUT: &str = "timed out";

fn fanout_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(FANOUT_CONCURRENCY))
}

/// Input describing one worktree to inspect.
#[derive(Debug, Clone)]
pub struct WorktreeIn {
    pub id: String,
    pub path: PathBuf,
    pub base_branch: Option<String>,
    /// Recorded branch name from the store, used as fallback for stacking when the checkout is missing/detached.
    pub branch: Option<String>,
}

/// Git facts for a single worktree row.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BranchMapWorktree {
    pub id: String,
    pub branch: Option<String>,
    pub head_sha: Option<String>,
    /// Own commits: `base.head..head` when stacked, else `main..head`.
    pub ahead: Option<u32>,
    /// Commits behind main: `head..main` (always vs main).
    pub behind: Option<u32>,
    /// Merge-base with base head when stacked, else with main.
    pub fork_sha: Option<String>,
    pub base_worktree_id: Option<String>,
    pub error: Option<String>,
}

/// Bulk git facts for a project.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BranchMap {
    pub is_git: bool,
    pub main_branch: Option<String>,
    pub main_sha: Option<String>,
    pub worktrees: Vec<BranchMapWorktree>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    head_sha: String,
    main_sha: Option<String>,
    base_head_sha: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedFacts {
    ahead: Option<u32>,
    behind: Option<u32>,
    fork_sha: Option<String>,
}

/// One worktree's finished row: its place in the answer, the row, and what to cache (if anything).
type MeasuredRow = (usize, BranchMapWorktree, Option<(CacheKey, CachedFacts)>);

/// Bounded in-memory cache of per-worktree git facts, keyed by `(head_sha, main_sha, base_head_sha)`.
#[derive(Debug, Default)]
pub struct BranchMapCache {
    inner: Mutex<HashMap<CacheKey, CachedFacts>>,
}

impl BranchMapCache {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn get(&self, key: &CacheKey) -> Option<CachedFacts> {
        self.inner.lock().ok()?.get(key).cloned()
    }

    fn insert(&self, key: CacheKey, val: CachedFacts) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.len() >= CACHE_MAX {
                guard.clear();
            }
            guard.insert(key, val);
        }
    }
}

#[derive(Debug, Clone)]
struct PorcelainEntry {
    path: PathBuf,
    head_sha: Option<String>,
    branch: Option<String>,
}

fn canonical_or_raw(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn parse_porcelain(out: &str) -> Vec<PorcelainEntry> {
    let mut entries = Vec::new();
    let mut cur_path: Option<PathBuf> = None;
    let mut cur_head: Option<String> = None;
    let mut cur_branch: Option<String> = None;

    let flush = |entries: &mut Vec<PorcelainEntry>,
                 path: &mut Option<PathBuf>,
                 head: &mut Option<String>,
                 branch: &mut Option<String>| {
        if let Some(p) = path.take() {
            entries.push(PorcelainEntry {
                path: canonical_or_raw(&p),
                head_sha: head.take(),
                branch: branch.take(),
            });
        } else {
            *head = None;
            *branch = None;
        }
    };

    for line in out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            flush(&mut entries, &mut cur_path, &mut cur_head, &mut cur_branch);
            continue;
        }
        if let Some(p) = trimmed.strip_prefix("worktree ") {
            flush(&mut entries, &mut cur_path, &mut cur_head, &mut cur_branch);
            cur_path = Some(PathBuf::from(p));
        } else if let Some(h) = trimmed.strip_prefix("HEAD ") {
            if h.chars().all(|c| c == '0') {
                cur_head = None;
            } else {
                cur_head = Some(h.to_string());
            }
        } else if let Some(b) = trimmed.strip_prefix("branch refs/heads/") {
            cur_branch = Some(b.to_string());
        } else if trimmed == "detached" {
            cur_branch = None;
        }
    }
    flush(&mut entries, &mut cur_path, &mut cur_head, &mut cur_branch);
    entries
}

fn parse_refs(out: &str) -> HashMap<String, String> {
    let mut refs = HashMap::new();
    for line in out.lines() {
        if let Some((name, sha)) = line.split_once('\t') {
            if !name.is_empty() && !sha.is_empty() {
                refs.insert(name.to_string(), sha.to_string());
            }
        }
    }
    refs
}

fn error_kind(err: &GitError) -> &'static str {
    match err {
        GitError::Timeout { .. } => "timeout",
        GitError::Command { .. } => "command",
        GitError::Io(_) => "io",
    }
}

// Only ids and the failing step are logged: git's stderr can quote repository content.
fn warn_repo(repo_path: &Path, step: &str, err: &GitError) {
    tracing::warn!(
        repo = %repo_path.display(),
        step,
        kind = error_kind(err),
        "project map: git failed"
    );
}

fn warn_git(worktree_id: &str, step: &str, err: &GitError) {
    tracing::warn!(
        worktree = %worktree_id,
        step,
        kind = error_kind(err),
        "project map: git failed"
    );
}

async fn resolve_main_branch(
    runner: &GitRunner,
    repo_path: &Path,
    default_branch: Option<&str>,
    refs: &HashMap<String, String>,
) -> Option<String> {
    // A stored or remote default can outlive the branch it names.
    let exists = |b: &str| {
        refs.contains_key(&format!("refs/heads/{b}"))
            || refs.contains_key(&format!("refs/remotes/origin/{b}"))
    };
    if let Some(b) = default_branch
        .map(str::trim)
        .map(|b| b.strip_prefix("origin/").unwrap_or(b))
        .filter(|b| exists(b))
    {
        return Some(b.to_string());
    }
    // No origin/HEAD is a normal repository state, so a failure here is not logged.
    if let Ok(sym) = runner
        .run(
            &["symbolic-ref", "refs/remotes/origin/HEAD"],
            Some(repo_path),
        )
        .await
    {
        if let Some(b) = sym
            .trim()
            .strip_prefix("refs/remotes/origin/")
            .filter(|b| exists(b))
        {
            return Some(b.to_string());
        }
    }
    if let Some(b) = ["master", "main"].into_iter().find(|b| exists(b)) {
        return Some(b.to_string());
    }
    refs.keys()
        .filter_map(|k| k.strip_prefix("refs/heads/"))
        .min()
        .map(str::to_string)
}

/// The newer of the local and `origin/` tips; `origin/` when they diverged.
async fn resolve_main_sha(
    runner: &GitRunner,
    repo_path: &Path,
    main_branch: &str,
    refs: &HashMap<String, String>,
) -> Result<Option<String>, GitError> {
    let origin = refs.get(&format!("refs/remotes/origin/{main_branch}"));
    let local = refs.get(&format!("refs/heads/{main_branch}"));
    let common_dir = crate::ref_files::git_dirs(repo_path).map(|d| d.common_dir);
    Ok(match (origin, local) {
        (Some(o), Some(l)) if o != l => {
            if !crate::merge_base_cache::cached_is_ancestor(
                runner,
                common_dir.as_deref(),
                repo_path,
                l,
                o,
                &[],
            )
            .await?
            .0 && crate::merge_base_cache::cached_is_ancestor(
                runner,
                common_dir.as_deref(),
                repo_path,
                o,
                l,
                &[],
            )
            .await?
            .0
            {
                Some(l.clone())
            } else {
                Some(o.clone())
            }
        }
        (origin, local) => origin.or(local).cloned(),
    })
}

fn not_a_repo_or_failed(is_git: bool, wanted: &[WorktreeIn], msg: &str) -> BranchMap {
    BranchMap {
        is_git,
        main_branch: None,
        main_sha: None,
        worktrees: wanted
            .iter()
            .map(|w| BranchMapWorktree {
                id: w.id.clone(),
                error: Some(msg.to_string()),
                ..Default::default()
            })
            .collect(),
    }
}

fn repo_failure(
    repo_path: &Path,
    wanted: &[WorktreeIn],
    step: &str,
    msg: &str,
    err: &GitError,
) -> BranchMap {
    warn_repo(repo_path, step, err);
    not_a_repo_or_failed(true, wanted, msg)
}

/// One row per wanted worktree, in order, carrying what `git worktree list` says about it.
fn match_checkouts(wanted: &[WorktreeIn], porcelain: &[PorcelainEntry]) -> Vec<BranchMapWorktree> {
    let by_path: HashMap<&Path, &PorcelainEntry> =
        porcelain.iter().map(|e| (e.path.as_path(), e)).collect();

    wanted
        .iter()
        .map(|w| {
            let mut row = BranchMapWorktree {
                id: w.id.clone(),
                ..Default::default()
            };
            if !w.path.exists() {
                row.error = Some("missing checkout".to_string());
            } else if let Some(entry) = by_path.get(canonical_or_raw(&w.path).as_path()) {
                row.branch = entry.branch.clone();
                row.head_sha = entry.head_sha.clone();
                if entry.head_sha.is_none() {
                    row.error = Some("unborn HEAD".to_string());
                }
            } else {
                row.error = Some("not a git worktree".to_string());
            }
            row
        })
        .collect()
}

fn base_branch_name(w: &WorktreeIn) -> Option<&str> {
    w.base_branch
        .as_deref()
        .map(|b| b.strip_prefix("origin/").unwrap_or(b))
}

/// Point each row at the worktree that owns its base branch, if that is not main.
fn resolve_stacking(
    rows: &mut [BranchMapWorktree],
    wanted: &[WorktreeIn],
    main_branch: Option<&str>,
) {
    // The checked-out branch wins over the recorded one.
    let mut owners: HashMap<&str, &str> = HashMap::new();
    for row in rows.iter() {
        if let Some(b) = &row.branch {
            owners.insert(b, &row.id);
        }
    }
    for w in wanted {
        if let Some(b) = &w.branch {
            owners.entry(b).or_insert(&w.id);
        }
    }

    let parents: HashMap<String, String> = wanted
        .iter()
        .filter_map(|w| {
            let base = base_branch_name(w).filter(|b| main_branch != Some(*b))?;
            let owner = owners.get(base).filter(|o| **o != w.id)?;
            Some((w.id.clone(), (*owner).to_string()))
        })
        .collect();

    // A cycle has no bottom: unstack only the rows whose walk returns to themselves.
    for row in rows {
        let mut seen = HashSet::new();
        let mut cur = parents.get(&row.id);
        while let Some(next) = cur {
            if *next == row.id || !seen.insert(next) {
                break;
            }
            cur = parents.get(next);
        }
        if cur != Some(&row.id) {
            row.base_worktree_id = parents.get(&row.id).cloned();
        }
    }
}

/// Tip of the branch a stacked row sits on; the owner's HEAD if the ref is gone.
fn base_head_sha(
    w: &WorktreeIn,
    base_worktree_id: Option<&str>,
    refs: &HashMap<String, String>,
    head_by_id: &HashMap<String, String>,
) -> Option<String> {
    let owner = base_worktree_id?;
    base_branch_name(w)
        .and_then(|b| {
            refs.get(&format!("refs/heads/{b}"))
                .or_else(|| refs.get(&format!("refs/remotes/origin/{b}")))
        })
        .or_else(|| head_by_id.get(owner))
        .cloned()
}

fn parse_left_right(out: &str) -> (Option<u32>, Option<u32>) {
    let mut parts = out.split_whitespace().map(|n| n.parse::<u32>().ok());
    (parts.next().flatten(), parts.next().flatten())
}

/// Fill `row`'s fork point and counts. On an error, returns the failing step and
/// leaves whatever was already measured.
async fn fill_facts(
    runner: &GitRunner,
    repo_path: &Path,
    row: &mut BranchMapWorktree,
    head: &str,
    compare: &str,
    main: Option<&str>,
) -> Result<(), (&'static str, GitError)> {
    let repo = Some(repo_path);
    let common_dir = crate::ref_files::git_dirs(repo_path).map(|d| d.common_dir);
    let merge_base = |other: &str| {
        let other = other.to_string();
        let common_dir = common_dir.clone();
        async move {
            crate::merge_base_cache::cached_merge_base(
                runner,
                common_dir.as_deref(),
                repo_path,
                head,
                &other,
                &[],
            )
            .await
            .map(|(sha, _)| sha)
            .map_err(|e| ("merge-base", e))
        }
    };

    // No common history: any count would only be the size of one side.
    let Some(fork) = merge_base(compare).await? else {
        return Ok(());
    };
    row.fork_sha = Some(fork);

    let stacked_main = main.filter(|m| *m != compare);
    if let Some(main) = main {
        if stacked_main.is_none() || merge_base(main).await?.is_some() {
            let range = format!("{main}...{head}");
            let out = runner
                .run(&["rev-list", "--left-right", "--count", &range], repo)
                .await
                .map_err(|e| ("rev-list", e))?;
            let (behind, ahead) = parse_left_right(&out);
            row.behind = behind;
            if stacked_main.is_none() {
                row.ahead = ahead;
                return Ok(());
            }
        }
    }
    let range = format!("{compare}..{head}");
    let out = runner
        .run(&["rev-list", "--count", &range], repo)
        .await
        .map_err(|e| ("rev-list", e))?;
    row.ahead = out.trim().parse().ok();
    Ok(())
}

/// Measure one row and say whether the result may be cached.
async fn measure_row(
    runner: &GitRunner,
    repo_path: &Path,
    mut row: BranchMapWorktree,
    head: &str,
    compare: &str,
    main: Option<&str>,
    shallow: bool,
) -> (BranchMapWorktree, Option<CachedFacts>) {
    if let Err((step, err)) = fill_facts(runner, repo_path, &mut row, head, compare, main).await {
        warn_git(&row.id, step, &err);
        row.error = Some(match err {
            GitError::Timeout { .. } => TIMED_OUT.to_string(),
            _ => format!("{step} failed"),
        });
        return (row, None);
    }
    // A shallow clone can gain missing history later without any tip moving.
    let facts = (!shallow).then(|| CachedFacts {
        ahead: row.ahead,
        behind: row.behind,
        fork_sha: row.fork_sha.clone(),
    });
    (row, facts)
}

/// Compute per-worktree git facts for a project repository.
pub async fn branch_map(
    runner: &GitRunner,
    repo_path: &Path,
    default_branch: Option<&str>,
    wanted: &[WorktreeIn],
    cache: &BranchMapCache,
) -> BranchMap {
    if !repo_path.exists() {
        return not_a_repo_or_failed(false, wanted, "not a git repository");
    }
    let shallow = match runner
        .run(
            &["rev-parse", "--git-dir", "--is-shallow-repository"],
            Some(repo_path),
        )
        .await
    {
        Ok(out) => out.lines().last() == Some("true"),
        Err(err @ GitError::Command { .. }) => {
            warn_repo(repo_path, "rev-parse", &err);
            return not_a_repo_or_failed(false, wanted, "not a git repository");
        }
        Err(err) => return repo_failure(repo_path, wanted, "rev-parse", "git unavailable", &err),
    };

    let (porcelain_res, refs_res) = tokio::join!(
        runner.run(&["worktree", "list", "--porcelain"], Some(repo_path)),
        runner.run(
            &[
                "for-each-ref",
                "--format=%(refname)\t%(objectname)",
                "refs/heads",
                "refs/remotes/origin",
            ],
            Some(repo_path)
        ),
    );
    let porcelain = match porcelain_res {
        Ok(out) => parse_porcelain(&out),
        Err(err) => {
            return repo_failure(
                repo_path,
                wanted,
                "worktree list",
                "failed to list worktrees",
                &err,
            )
        }
    };
    let refs = match refs_res {
        Ok(out) => parse_refs(&out),
        Err(err) => {
            return repo_failure(
                repo_path,
                wanted,
                "for-each-ref",
                "failed to list refs",
                &err,
            )
        }
    };

    let main_branch = resolve_main_branch(runner, repo_path, default_branch, &refs).await;
    let main_sha = match main_branch.as_deref() {
        Some(b) => match resolve_main_sha(runner, repo_path, b, &refs).await {
            Ok(sha) => sha,
            Err(err) => {
                // Without a trusted main tip, stacking and heads are still worth showing.
                warn_repo(repo_path, "is-ancestor", &err);
                None
            }
        },
        None => None,
    };

    let mut rows = match_checkouts(wanted, &porcelain);
    resolve_stacking(&mut rows, wanted, main_branch.as_deref());
    let head_by_id: HashMap<String, String> = rows
        .iter()
        .filter_map(|r| r.head_sha.as_ref().map(|h| (r.id.clone(), h.clone())))
        .collect();

    let row_runner = runner.clone().with_timeout(ROW_COMMAND_TIMEOUT);
    let mut pending: HashSet<usize> = HashSet::new();
    let mut join_set: JoinSet<MeasuredRow> = JoinSet::new();
    for (idx, (w, row)) in wanted.iter().zip(rows.iter_mut()).enumerate() {
        if row.error.is_some() {
            continue;
        }
        // Every row without an error has a HEAD.
        let Some(head) = row.head_sha.clone() else {
            continue;
        };
        let base_head = base_head_sha(w, row.base_worktree_id.as_deref(), &refs, &head_by_id);
        let Some(compare) = base_head.clone().or_else(|| main_sha.clone()) else {
            row.error = Some("missing main ref".to_string());
            continue;
        };
        let key = CacheKey {
            head_sha: head.clone(),
            main_sha: main_sha.clone(),
            base_head_sha: base_head,
        };
        if let Some(hit) = cache.get(&key) {
            row.ahead = hit.ahead;
            row.behind = hit.behind;
            row.fork_sha = hit.fork_sha;
            continue;
        }

        pending.insert(idx);
        let runner = row_runner.clone();
        let repo = repo_path.to_path_buf();
        let main = main_sha.clone();
        let row = row.clone();
        join_set.spawn(async move {
            // The semaphore is never closed, so this always holds a permit.
            let _permit = fanout_semaphore().acquire().await;
            let (row, facts) = measure_row(
                &runner,
                &repo,
                row,
                &head,
                &compare,
                main.as_deref(),
                shallow,
            )
            .await;
            (idx, row, facts.map(|f| (key, f)))
        });
    }

    let collect = async {
        while let Some(joined) = join_set.join_next().await {
            if let Ok((idx, row, cache_entry)) = joined {
                if let Some((k, v)) = cache_entry {
                    cache.insert(k, v);
                }
                pending.remove(&idx);
                rows[idx] = row;
            }
        }
    };
    let expired = tokio::time::timeout(MEASURE_DEADLINE, collect)
        .await
        .is_err();
    join_set.abort_all();
    let unfinished = if expired { TIMED_OUT } else { "task failed" };
    for idx in pending {
        let row = &mut rows[idx];
        tracing::warn!(worktree = %row.id, kind = unfinished, "project map: row not measured");
        row.error = Some(unfinished.to_string());
    }

    BranchMap {
        is_git: true,
        main_branch,
        main_sha,
        worktrees: rows,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use tempfile::TempDir;

    fn git(cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git spawn");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn init_repo() -> (TempDir, PathBuf) {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        std::fs::write(repo.join("README.md"), "init\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "init"]);
        (tmp, repo)
    }

    #[tokio::test]
    async fn branch_map_ahead_behind_and_stacked() {
        let (tmp, repo) = init_repo();
        let wt1_dir = tmp.path().join("wt1");
        let wt2_dir = tmp.path().join("wt2");

        // wt1 off main with 2 commits
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/a",
                wt1_dir.to_str().unwrap(),
                "main",
            ],
        );
        std::fs::write(wt1_dir.join("a1.txt"), "1\n").unwrap();
        git(&wt1_dir, &["add", "."]);
        git(&wt1_dir, &["commit", "-m", "a1"]);
        std::fs::write(wt1_dir.join("a2.txt"), "2\n").unwrap();
        git(&wt1_dir, &["add", "."]);
        git(&wt1_dir, &["commit", "-m", "a2"]);
        let wt1_head = git(&wt1_dir, &["rev-parse", "HEAD"]);

        // wt2 stacked on feat/a with 1 own commit
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/b",
                wt2_dir.to_str().unwrap(),
                "feat/a",
            ],
        );
        std::fs::write(wt2_dir.join("b1.txt"), "1\n").unwrap();
        git(&wt2_dir, &["add", "."]);
        git(&wt2_dir, &["commit", "-m", "b1"]);

        // Advance main by 1 commit so both wt1 and wt2 are 1 behind main
        std::fs::write(repo.join("m2.txt"), "m2\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "m2"]);
        let main_sha = git(&repo, &["rev-parse", "main"]);

        let runner = GitRunner::new();
        let cache = BranchMapCache::new();
        let wanted = vec![
            WorktreeIn {
                id: "wt-1".into(),
                path: wt1_dir,
                base_branch: Some("main".into()),
                branch: Some("feat/a".into()),
            },
            WorktreeIn {
                id: "wt-2".into(),
                path: wt2_dir,
                base_branch: Some("origin/feat/a".into()),
                branch: Some("feat/b".into()),
            },
        ];

        let res = branch_map(&runner, &repo, Some("main"), &wanted, &cache).await;
        assert!(res.is_git);
        assert_eq!(res.main_branch.as_deref(), Some("main"));
        assert_eq!(res.main_sha.as_deref(), Some(main_sha.as_str()));

        let r1 = &res.worktrees[0];
        assert_eq!(r1.branch.as_deref(), Some("feat/a"));
        assert_eq!(r1.ahead, Some(2));
        assert_eq!(r1.behind, Some(1));
        assert_eq!(r1.base_worktree_id, None);
        assert!(r1.fork_sha.is_some());
        assert_eq!(r1.error, None);

        let r2 = &res.worktrees[1];
        assert_eq!(r2.branch.as_deref(), Some("feat/b"));
        assert_eq!(r2.ahead, Some(1));
        assert_eq!(r2.behind, Some(1));
        assert_eq!(r2.base_worktree_id.as_deref(), Some("wt-1"));
        assert_eq!(r2.fork_sha.as_deref(), Some(wt1_head.as_str()));
        assert_eq!(r2.error, None);
    }

    #[tokio::test]
    async fn branch_map_detached_and_missing_checkout() {
        let (tmp, repo) = init_repo();
        let wt_det = tmp.path().join("wt_det");
        git(
            &repo,
            &[
                "worktree",
                "add",
                "--detach",
                wt_det.to_str().unwrap(),
                "main",
            ],
        );
        std::fs::write(wt_det.join("d.txt"), "d\n").unwrap();
        git(&wt_det, &["add", "."]);
        git(&wt_det, &["commit", "-m", "det"]);

        let wt_orphan = tmp.path().join("wt_orphan");
        git(
            &repo,
            &[
                "worktree",
                "add",
                "--detach",
                wt_orphan.to_str().unwrap(),
                "main",
            ],
        );
        git(&wt_orphan, &["checkout", "--orphan", "unrelated"]);
        git(&wt_orphan, &["commit", "-m", "orphan"]);

        let missing = tmp.path().join("does-not-exist");
        let runner = GitRunner::new();
        let cache = BranchMapCache::new();
        let wanted = vec![
            WorktreeIn {
                id: "wt-det".into(),
                path: wt_det,
                base_branch: Some("main".into()),
                branch: None,
            },
            WorktreeIn {
                id: "wt-miss".into(),
                path: missing,
                base_branch: Some("main".into()),
                branch: Some("feat/missing".into()),
            },
            WorktreeIn {
                id: "wt-orphan".into(),
                path: wt_orphan,
                base_branch: Some("main".into()),
                branch: Some("unrelated".into()),
            },
        ];

        let res = branch_map(&runner, &repo, Some("main"), &wanted, &cache).await;
        assert!(res.is_git);

        let det = &res.worktrees[0];
        assert_eq!(det.branch, None);
        assert!(det.head_sha.is_some());
        assert_eq!(det.ahead, Some(1));
        assert_eq!(det.behind, Some(0));
        assert_eq!(det.error, None);

        let miss = &res.worktrees[1];
        assert_eq!(miss.head_sha, None);
        assert_eq!(miss.ahead, None);
        assert!(miss.error.is_some());

        let orphan = &res.worktrees[2];
        assert!(orphan.head_sha.is_some());
        assert_eq!(
            (orphan.ahead, orphan.behind, &orphan.fork_sha, &orphan.error),
            (None, None, &None, &None)
        );
    }

    #[tokio::test]
    async fn main_branch_skips_stale_default_and_keeps_slashes() {
        let (_tmp, repo) = init_repo();
        git(
            &repo,
            &["update-ref", "refs/remotes/origin/release/v1", "HEAD"],
        );
        git(
            &repo,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/release/v1",
            ],
        );
        let refs = parse_refs(&git(
            &repo,
            &["for-each-ref", "--format=%(refname)\t%(objectname)"],
        ));

        let main = resolve_main_branch(&GitRunner::new(), &repo, Some("origin/gone"), &refs).await;
        assert_eq!(main.as_deref(), Some("release/v1"));
        let detected = crate::git::detect_default_branch(repo.to_str().unwrap()).await;
        assert_eq!(detected.as_deref(), Some("release/v1"));
    }

    #[tokio::test]
    async fn branch_map_non_git_repo() {
        let tmp = TempDir::new().unwrap();
        let runner = GitRunner::new();
        let cache = BranchMapCache::new();
        let wanted = vec![WorktreeIn {
            id: "wt-1".into(),
            path: tmp.path().join("wt1"),
            base_branch: None,
            branch: None,
        }];
        let res = branch_map(&runner, tmp.path(), None, &wanted, &cache).await;
        assert!(!res.is_git);
        assert_eq!(res.main_sha, None);
        assert_eq!(res.worktrees.len(), 1);
        assert!(res.worktrees[0].error.is_some());
    }

    #[tokio::test]
    async fn branch_map_origin_ahead_of_local() {
        let tmp = TempDir::new().unwrap();
        let bare = tmp.path().join("origin.git");
        Command::new("git")
            .args(["init", "--bare", "-b", "main", bare.to_str().unwrap()])
            .output()
            .unwrap();

        // Seed bare remote via a temp clone
        let seed = tmp.path().join("seed");
        git(
            tmp.path(),
            &["clone", bare.to_str().unwrap(), seed.to_str().unwrap()],
        );
        git(&seed, &["checkout", "-B", "main"]);
        std::fs::write(seed.join("a.txt"), "a\n").unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["commit", "-m", "c1"]);
        git(&seed, &["push", "-u", "origin", "main"]);

        // Clone into repo (local main at c1)
        let repo = tmp.path().join("repo");
        git(
            tmp.path(),
            &["clone", bare.to_str().unwrap(), repo.to_str().unwrap()],
        );

        // Push c2 from seed, then fetch in repo (origin/main is ahead of local main)
        std::fs::write(seed.join("b.txt"), "b\n").unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["commit", "-m", "c2"]);
        git(&seed, &["push", "origin", "main"]);
        let c2_sha = git(&seed, &["rev-parse", "HEAD"]);
        git(&repo, &["fetch", "origin"]);

        let wt1 = tmp.path().join("wt1");
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/x",
                wt1.to_str().unwrap(),
                "origin/main",
            ],
        );

        let runner = GitRunner::new();
        let cache = BranchMapCache::new();
        let wanted = vec![WorktreeIn {
            id: "wt-1".into(),
            path: wt1,
            base_branch: Some("main".into()),
            branch: Some("feat/x".into()),
        }];

        let res = branch_map(&runner, &repo, Some("main"), &wanted, &cache).await;
        assert!(res.is_git);
        assert_eq!(res.main_sha.as_deref(), Some(c2_sha.as_str()));
        assert_eq!(res.worktrees[0].ahead, Some(0));
        assert_eq!(res.worktrees[0].behind, Some(0));
    }

    #[tokio::test]
    async fn branch_map_stacked_missing_base_checkout_uses_ref() {
        let (tmp, repo) = init_repo();
        let wt1_dir = tmp.path().join("wt1");
        let wt2_dir = tmp.path().join("wt2");

        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/a",
                wt1_dir.to_str().unwrap(),
                "main",
            ],
        );
        std::fs::write(wt1_dir.join("a1.txt"), "1\n").unwrap();
        git(&wt1_dir, &["add", "."]);
        git(&wt1_dir, &["commit", "-m", "a1"]);
        std::fs::write(wt1_dir.join("a2.txt"), "2\n").unwrap();
        git(&wt1_dir, &["add", "."]);
        git(&wt1_dir, &["commit", "-m", "a2"]);

        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/b",
                wt2_dir.to_str().unwrap(),
                "feat/a",
            ],
        );
        std::fs::write(wt2_dir.join("b1.txt"), "1\n").unwrap();
        git(&wt2_dir, &["add", "."]);
        git(&wt2_dir, &["commit", "-m", "b1"]);

        // Remove wt1 checkout on disk while leaving refs/heads/feat/a intact.
        std::fs::remove_dir_all(&wt1_dir).unwrap();

        let runner = GitRunner::new();
        let cache = BranchMapCache::new();
        let wanted = vec![
            WorktreeIn {
                id: "wt-1".into(),
                path: wt1_dir,
                base_branch: Some("main".into()),
                branch: Some("feat/a".into()),
            },
            WorktreeIn {
                id: "wt-2".into(),
                path: wt2_dir,
                base_branch: Some("feat/a".into()),
                branch: Some("feat/b".into()),
            },
        ];

        let res = branch_map(&runner, &repo, Some("main"), &wanted, &cache).await;
        assert!(res.worktrees[0].error.is_some());
        assert_eq!(res.worktrees[1].base_worktree_id.as_deref(), Some("wt-1"));
        assert_eq!(res.worktrees[1].ahead, Some(1));
    }

    #[tokio::test]
    async fn branch_map_cycle_keeps_feeder_stacked() {
        let (tmp, repo) = init_repo();
        let wt_a = tmp.path().join("wt_a");
        let wt_b = tmp.path().join("wt_b");
        let wt_c = tmp.path().join("wt_c");

        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/b",
                wt_b.to_str().unwrap(),
                "main",
            ],
        );
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/c",
                wt_c.to_str().unwrap(),
                "main",
            ],
        );
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/a",
                wt_a.to_str().unwrap(),
                "feat/b",
            ],
        );

        let runner = GitRunner::new();
        let cache = BranchMapCache::new();
        let wanted = vec![
            WorktreeIn {
                id: "wt-a".into(),
                path: wt_a,
                base_branch: Some("feat/b".into()),
                branch: Some("feat/a".into()),
            },
            WorktreeIn {
                id: "wt-b".into(),
                path: wt_b,
                base_branch: Some("feat/c".into()),
                branch: Some("feat/b".into()),
            },
            WorktreeIn {
                id: "wt-c".into(),
                path: wt_c,
                base_branch: Some("feat/b".into()),
                branch: Some("feat/c".into()),
            },
        ];

        let res = branch_map(&runner, &repo, Some("main"), &wanted, &cache).await;
        assert_eq!(res.worktrees[0].base_worktree_id.as_deref(), Some("wt-b"));
        assert_eq!(res.worktrees[1].base_worktree_id, None);
        assert_eq!(res.worktrees[2].base_worktree_id, None);
    }
}
