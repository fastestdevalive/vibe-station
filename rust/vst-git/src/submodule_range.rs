//! Submodule status relative to the worktree's BASE branch pin.
//!
//! `git submodule status` only compares a checkout with the parent's recorded
//! pin (the legacy `status`). The VCS tab needs the question a reviewer asks:
//! "what changed in this submodule since the base branch?" — the checkout `C`
//! compared with the pin `P` that the merge-base tree records. This module owns
//! that comparison, the parent-side batch lookups (one `ls-tree`, one
//! `ls-files -s` per request, never per submodule) and the bounded per-submodule
//! probes.
//!
//! Every git call goes through the shared runner (timeout, kill-on-drop, the
//! process-global short-exec permit pool), so concurrency is capped there; a
//! per-submodule wall-clock budget bounds the whole probe on top.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use tokio::task::JoinSet;

use crate::git::{
    is_ancestor, parse_gitmodules_branches, parse_submodule_status_line, run_git, run_git_raw,
    GitError, SubmoduleInfo, SubmoduleStatus,
};

/// Wall-clock budget for all the probes of ONE submodule. Each submodule makes
/// about six git calls behind the global 4-permit pool that other pollers also
/// use, so this is generous on purpose: a timeout here shows as "unknown".
pub const SUBMODULE_PROBE_BUDGET: Duration = Duration::from_secs(20);

/// Cache bound; the cache is cleared when it grows past this.
const PROBE_CACHE_MAX: usize = 256;

/// What the parent's base is, for a range comparison.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BaseSpec<'a> {
    /// Project scope: there is no base, so no range status.
    None,
    /// A worktree whose base could not be resolved: no range status.
    Unresolved,
    /// A worktree with a resolved base revision (the merge-base sha).
    Rev(&'a str),
}

/// How a checkout relates to the base's pin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BaseKind {
    Same,
    Ahead,
    Differs,
    New,
    Missing,
}

/// The checkout compared with the base's pin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubmoduleBaseInfo {
    pub kind: BaseKind,
    /// Commits in `P..C` (kinds `Ahead` / `Differs`).
    pub ahead: Option<u32>,
    /// Commits in `C..P` (kind `Differs`).
    pub behind: Option<u32>,
    /// The base's pin, full sha (`None` for `New`).
    pub pin: Option<String>,
}

/// What the base says about one submodule's pin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinState {
    /// No base to look at.
    NoBase,
    /// The base tree has no gitlink at the path (submodule added later).
    NoPin,
    /// The base pins `sha` but the submodule's object store lacks it.
    Missing(String),
    /// The base pins `sha` and the submodule has it.
    Present(String),
}

/// The ONE pin classifier, shared by the batch listing and the commits route.
/// `pin` is the gitlink the base tree records for this submodule (from
/// [`submodule_pins_at`] or `submodule_pin_at`).
pub async fn classify_pin(sub_dir: &str, base_known: bool, pin: Option<String>) -> PinState {
    if !base_known {
        return PinState::NoBase;
    }
    match pin {
        None => PinState::NoPin,
        Some(p) => {
            if crate::git::commit_exists(sub_dir, &p).await {
                PinState::Present(p)
            } else {
                PinState::Missing(p)
            }
        }
    }
}

/// Gitlink pins of `rev`'s tree for `paths`, in ONE `git ls-tree -z`. Entries
/// that are not gitlinks (mode `160000`) are ignored.
pub async fn submodule_pins_at(repo: &str, rev: &str, paths: &[String]) -> HashMap<String, String> {
    if paths.is_empty() {
        return HashMap::new();
    }
    let mut args: Vec<&str> = vec!["-C", repo, "ls-tree", "-z", rev, "--"];
    args.extend(paths.iter().map(String::as_str));
    match run_git_raw(&args, Some(Path::new(repo))).await {
        // "<mode> <type> <sha>\t<path>"
        Ok(out) => parse_nul_records(&out, |meta| {
            let mut f = meta.split_whitespace();
            let mode = f.next()?;
            f.next()?;
            let sha = f.next()?;
            (mode == "160000").then(|| sha.to_string())
        }),
        Err(_) => HashMap::new(),
    }
}

/// The parent's INDEX gitlinks for `paths` (stage 0, so a staged pointer
/// counts), in ONE `git ls-files -s -z`.
pub async fn recorded_pins(repo: &str, paths: &[String]) -> HashMap<String, String> {
    if paths.is_empty() {
        return HashMap::new();
    }
    let mut args: Vec<&str> = vec!["-C", repo, "ls-files", "-s", "-z", "--"];
    args.extend(paths.iter().map(String::as_str));
    match run_git_raw(&args, Some(Path::new(repo))).await {
        // "<mode> <sha> <stage>\t<path>"
        Ok(out) => parse_nul_records(&out, |meta| {
            let mut f = meta.split_whitespace();
            let mode = f.next()?;
            let sha = f.next()?;
            let stage = f.next()?;
            (mode == "160000" && stage == "0").then(|| sha.to_string())
        }),
        Err(_) => HashMap::new(),
    }
}

fn parse_nul_records(out: &str, pick: impl Fn(&str) -> Option<String>) -> HashMap<String, String> {
    out.split('\0')
        .filter_map(|rec| {
            let (meta, path) = rec.split_once('\t')?;
            Some((path.to_string(), pick(meta)?))
        })
        .collect()
}

/// What one submodule's probes found (also the cached value).
#[derive(Debug, Clone)]
struct Probe {
    /// The checkout sha this was computed for; a cached value is only reused
    /// while it is unchanged.
    checkout: String,
    subject: Option<String>,
    head_branch: Option<String>,
    dirty: u32,
    base: Option<SubmoduleBaseInfo>,
}

type ProbeKey = (String, String, String);

fn probe_cache() -> &'static Mutex<HashMap<ProbeKey, Probe>> {
    static CACHE: OnceLock<Mutex<HashMap<ProbeKey, Probe>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(key: &ProbeKey) -> Option<Probe> {
    probe_cache().lock().ok()?.get(key).cloned()
}

fn cache_put(key: ProbeKey, probe: Probe) {
    if let Ok(mut map) = probe_cache().lock() {
        if map.len() >= PROBE_CACHE_MAX {
            map.clear();
        }
        map.insert(key, probe);
    }
}

fn count_lines(s: &str) -> u32 {
    s.lines().filter(|l| !l.trim().is_empty()).count() as u32
}

fn parse_count(s: &str) -> Option<u32> {
    s.trim().parse().ok()
}

/// Run every probe for one initialized submodule. `Err(())` = a probe timed out
/// or errored (the caller falls back to the cached value / `probe_failed`).
async fn probe_one(
    dir: &str,
    checkout: &str,
    classify_range: bool,
    base_known: bool,
    pin: Option<String>,
) -> Result<Probe, ()> {
    let cwd = Path::new(dir);
    let subject = run_git(&["-C", dir, "log", "-1", "--format=%s"], Some(cwd))
        .await
        .ok()
        .filter(|s| !s.is_empty());

    // `symbolic-ref -q` exits 1 when HEAD is detached: that is a real answer
    // (`None`); a timeout or spawn failure is a failed probe.
    let head_branch = match run_git(
        &["-C", dir, "symbolic-ref", "--short", "-q", "HEAD"],
        Some(cwd),
    )
    .await
    {
        Ok(b) => Some(b).filter(|b| !b.is_empty()),
        Err(GitError::Command { .. }) => None,
        Err(_) => return Err(()),
    };

    let porcelain = run_git(&["-C", dir, "status", "--porcelain"], Some(cwd))
        .await
        .map_err(|_| ())?;
    let dirty = count_lines(&porcelain);

    let base = if classify_range && base_known {
        match classify_pin(dir, true, pin).await {
            PinState::NoBase => None,
            PinState::NoPin => Some(SubmoduleBaseInfo {
                kind: BaseKind::New,
                ahead: None,
                behind: None,
                pin: None,
            }),
            PinState::Missing(p) => Some(SubmoduleBaseInfo {
                kind: BaseKind::Missing,
                ahead: None,
                behind: None,
                pin: Some(p),
            }),
            PinState::Present(p) => Some(range_to_pin(dir, &p, checkout).await?),
        }
    } else {
        None
    };

    Ok(Probe {
        checkout: checkout.to_string(),
        subject,
        head_branch,
        dirty,
        base,
    })
}

/// Compare checkout `c` with a present pin `p`.
async fn range_to_pin(dir: &str, p: &str, c: &str) -> Result<SubmoduleBaseInfo, ()> {
    let pin = Some(p.to_string());
    if p == c {
        return Ok(SubmoduleBaseInfo {
            kind: BaseKind::Same,
            ahead: None,
            behind: None,
            pin,
        });
    }
    let cwd = Path::new(dir);
    if is_ancestor(dir, p, c).await.map_err(|_| ())? {
        let n = run_git(
            &["-C", dir, "rev-list", "--count", &format!("{p}..{c}")],
            Some(cwd),
        )
        .await
        .map_err(|_| ())?;
        return Ok(SubmoduleBaseInfo {
            kind: BaseKind::Ahead,
            ahead: Some(parse_count(&n).ok_or(())?),
            behind: None,
            pin,
        });
    }
    // `P...C` with `--left-right --count` prints "<only in P>\t<only in C>":
    // the first number is how far the checkout is BEHIND the pin.
    let out = run_git(
        &[
            "-C",
            dir,
            "rev-list",
            "--left-right",
            "--count",
            &format!("{p}...{c}"),
        ],
        Some(cwd),
    )
    .await
    .map_err(|_| ())?;
    let mut parts = out.split_whitespace();
    let behind = parts.next().and_then(parse_count).ok_or(())?;
    let ahead = parts.next().and_then(parse_count).ok_or(())?;
    Ok(SubmoduleBaseInfo {
        kind: BaseKind::Differs,
        ahead: Some(ahead),
        behind: Some(behind),
        pin,
    })
}

/// Lists this repo's top-level submodules with the base comparison.
///
/// Legacy fields (`status`, `branch`, `subject`) keep their meaning. A
/// transient probe error reuses the last value for the same
/// `(repo, path, base)` and checkout sha; with none, the row carries
/// `probe_failed` and no `base` — never a guess.
pub async fn list_submodules_ranged(repo_path: &str, base: BaseSpec<'_>) -> Vec<SubmoduleInfo> {
    list_submodules_ranged_with_budget(repo_path, base, SUBMODULE_PROBE_BUDGET).await
}

/// [`list_submodules_ranged`] with an explicit per-submodule budget (test seam
/// for the timeout path).
pub async fn list_submodules_ranged_with_budget(
    repo_path: &str,
    base: BaseSpec<'_>,
    budget: Duration,
) -> Vec<SubmoduleInfo> {
    let branch_by_path = parse_gitmodules_branches(repo_path).await;
    if branch_by_path.is_empty() {
        return Vec::new();
    }
    let Ok(stdout) = run_git_raw(
        &["-C", repo_path, "submodule", "status"],
        Some(Path::new(repo_path)),
    )
    .await
    else {
        return Vec::new();
    };

    let entries: Vec<(char, String, String)> = stdout
        .split('\n')
        .map(str::trim_end)
        .filter(|l| !l.trim().is_empty())
        .filter_map(parse_submodule_status_line)
        .collect();

    // Parent-side batch lookups: one call each for every initialized row.
    let live_paths: Vec<String> = entries
        .iter()
        .filter(|(flag, _, _)| *flag != '-')
        .map(|(_, _, p)| p.clone())
        .collect();
    let recorded = recorded_pins(repo_path, &live_paths).await;
    let (base_known, base_key, pins) = match base {
        BaseSpec::Rev(rev) => {
            let range_paths: Vec<String> = entries
                .iter()
                .filter(|(flag, _, _)| *flag != '-' && *flag != 'U')
                .map(|(_, _, p)| p.clone())
                .collect();
            (
                true,
                rev.to_string(),
                submodule_pins_at(repo_path, rev, &range_paths).await,
            )
        }
        BaseSpec::None | BaseSpec::Unresolved => (false, String::new(), HashMap::new()),
    };

    // Every initialized row is probed (dirty / branch / subject); a conflicted
    // (`U`) row only skips the range part.
    let mut tasks: JoinSet<(usize, Result<Probe, ()>)> = JoinSet::new();
    for (idx, (flag, sha, path)) in entries.iter().enumerate() {
        if *flag == '-' {
            continue;
        }
        let dir = Path::new(repo_path)
            .join(path)
            .to_string_lossy()
            .into_owned();
        let classify_range = *flag != 'U';
        let pin = pins.get(path).cloned();
        let sha = sha.clone();
        tasks.spawn(async move {
            let res = tokio::time::timeout(
                budget,
                probe_one(&dir, &sha, classify_range, base_known, pin),
            )
            .await
            .unwrap_or(Err(()));
            (idx, res)
        });
    }
    let mut probes: HashMap<usize, Result<Probe, ()>> = HashMap::new();
    while let Some(joined) = tasks.join_next().await {
        if let Ok((idx, res)) = joined {
            probes.insert(idx, res);
        }
    }

    let mut result = Vec::with_capacity(entries.len());
    for (idx, (flag, sha, path)) in entries.into_iter().enumerate() {
        let short_sha = sha.chars().take(7).collect::<String>();
        let branch = branch_by_path.get(&path).cloned().flatten();

        if flag == '-' {
            result.push(SubmoduleInfo {
                path,
                sha: Some(sha),
                short_sha: Some(short_sha),
                branch,
                subject: None,
                status: SubmoduleStatus::Uninitialized,
                head_branch: None,
                recorded: true,
                recorded_sha: None,
                dirty: 0,
                base: None,
                probe_failed: false,
            });
            continue;
        }

        let key: ProbeKey = (repo_path.to_string(), path.clone(), base_key.clone());
        let (probe, probe_failed) = match probes.remove(&idx) {
            Some(Ok(p)) => {
                if flag != 'U' {
                    cache_put(key, p.clone());
                }
                (Some(p), false)
            }
            _ => match cache_get(&key).filter(|c| c.checkout == sha) {
                Some(cached) => (Some(cached), false),
                None => (None, true),
            },
        };

        let recorded_sha = recorded.get(&path).cloned();
        let is_recorded = recorded_sha.as_deref().map_or(true, |r| r == sha);
        let dirty = probe.as_ref().map_or(0, |p| p.dirty);
        // Legacy status, unchanged: `U` and a dirty tree read modified, `+`
        // out-of-date (and wins over dirty), else clean.
        let status = if flag == 'U' {
            SubmoduleStatus::Modified
        } else if flag == '+' {
            SubmoduleStatus::OutOfDate
        } else if dirty > 0 {
            SubmoduleStatus::Modified
        } else {
            SubmoduleStatus::Clean
        };
        result.push(SubmoduleInfo {
            path,
            sha: Some(sha),
            short_sha: Some(short_sha),
            branch,
            subject: probe.as_ref().and_then(|p| p.subject.clone()),
            status,
            head_branch: probe.as_ref().and_then(|p| p.head_branch.clone()),
            recorded: is_recorded,
            recorded_sha,
            dirty,
            base: probe.and_then(|p| p.base),
            probe_failed,
        });
    }
    result
}
