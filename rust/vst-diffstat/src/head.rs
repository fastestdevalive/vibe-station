//! Worktree head/base observation and the bounded background base refresh
//! (plan `tools-pane-rework` Decisions 1-2). `DiffStatPollerHandle` is the
//! single writer of `worktree:head`: it observes after every compute, and its
//! background `git fetch origin <base>` is never run from a request. The
//! project's default branch, when it differs from the base, is watched and
//! fetched the same way, on one schedule per (repo, default branch).

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::{unix_ms_now, BoxFuture, DiffStatPollerHandle, WorktreeMeta};
use vst_git::git::GitService;
use vst_git::ref_files::{git_dirs, read_head_file, read_ref_file, RefLookup};
use vst_types::ServerEvent;

/// Background fetch seam: `(repo_path, base_branch) -> fetched ok`. Tests
/// replace it so no `git` process is spawned.
pub type FetchFn = Arc<dyn Fn(String, String) -> BoxFuture<'static, bool> + Send + Sync>;

/// Seconds between background base fetches after a success.
const FETCH_OK_SPACING_SECS: u64 = 120;
/// Base of the failure backoff (`30 s * 2^(failures-1)`).
const FETCH_BACKOFF_BASE_SECS: u64 = 30;
/// Failure backoff cap.
const FETCH_BACKOFF_CAP_SECS: u64 = 900;

/// What one observation saw: the checked-out head, the base-branch tip and
/// (when watched) the default-branch tip.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct HeadObservation {
    pub(crate) head: Option<String>,
    pub(crate) base: Option<String>,
    /// `None` unless the default branch differs from the base branch. Not part
    /// of the `worktree:head` payload; its movement only triggers the event.
    pub(crate) default_tip: Option<String>,
}

/// Per-worktree head tracker state (lives on the poller handle).
#[derive(Debug, Default)]
pub(crate) struct HeadState {
    /// The previous observation; the default (`None`, `None`) means "nothing
    /// known yet", so a first observation that knows nothing emits nothing.
    pub(crate) last: HeadObservation,
    pub(crate) rev: u64,
    pub(crate) base_fetch: FetchSchedule,
}

/// Default-branch fetch schedules, keyed `(repo_path, branch)`: shared by every
/// worktree of a repo, fresh when the default changes, and apart from the base
/// schedules so a failing default fetch never delays a base fetch.
pub(crate) type DefaultFetches = HashMap<(String, String), FetchSchedule>;

/// Spacing/backoff state of one branch's background fetch.
#[derive(Debug, Default)]
pub(crate) struct FetchSchedule {
    failures: u32,
    next_fetch_at: Option<Instant>,
    fetching: bool,
}

impl FetchSchedule {
    /// Claim an attempt if one is due (marks it in flight).
    fn claim(&mut self, now: Instant) -> bool {
        let due = !self.fetching && self.next_fetch_at.map_or(true, |at| now >= at);
        if due {
            self.fetching = true;
        }
        due
    }

    fn finish(&mut self, ok: bool, now: Instant) {
        self.fetching = false;
        self.next_fetch_at = Some(next_allowed_after(ok, &mut self.failures, now));
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FetchTarget {
    Base,
    Default,
}

fn strip_origin(branch: &str) -> &str {
    branch.strip_prefix("origin/").unwrap_or(branch)
}

/// The default branch to watch besides the base: `None` when it is unknown or
/// names the same branch as the base (ignoring an `origin/` prefix).
fn watched_default<'a>(base_branch: &str, default_branch: Option<&'a str>) -> Option<&'a str> {
    default_branch
        .map(strip_origin)
        .filter(|d| !d.is_empty() && *d != strip_origin(base_branch))
}

/// Read the head sha, the base-branch tip and the watched default-branch tip
/// from the ref files (no git exec). Tips prefer `refs/remotes/origin/<b>` over
/// `refs/heads/<b>`.
pub(crate) fn observe_refs(
    worktree: &Path,
    base_branch: &str,
    default_branch: Option<&str>,
) -> HeadObservation {
    let Some(dirs) = git_dirs(worktree) else {
        return HeadObservation::default();
    };
    let head = read_head_file(&dirs.gitdir, &dirs.common_dir);
    let tip = |branch: &str| {
        if branch.is_empty() {
            return None;
        }
        [
            format!("refs/remotes/origin/{branch}"),
            format!("refs/heads/{branch}"),
        ]
        .iter()
        .find_map(|name| match read_ref_file(&dirs.common_dir, name) {
            RefLookup::Found(sha) => Some(sha),
            RefLookup::Absent | RefLookup::Unreadable => None,
        })
    };
    HeadObservation {
        head,
        base: tip(strip_origin(base_branch)),
        default_tip: watched_default(base_branch, default_branch).and_then(tip),
    }
}

/// Earliest instant of the next background fetch: success spaces it by
/// [`FETCH_OK_SPACING_SECS`]; failure backs off `30 s * 2^(failures-1)`,
/// capped at 900 s.
pub(crate) fn next_allowed_after(ok: bool, failures: &mut u32, now: Instant) -> Instant {
    if ok {
        *failures = 0;
        now + Duration::from_secs(FETCH_OK_SPACING_SECS)
    } else {
        *failures = failures.saturating_add(1);
        let shift = (*failures - 1).min(5);
        let secs = (FETCH_BACKOFF_BASE_SECS << shift).min(FETCH_BACKOFF_CAP_SECS);
        now + Duration::from_secs(secs)
    }
}

/// The production fetch: bounded, kill-on-drop `git fetch origin <base>`.
pub(crate) fn production_fetch() -> FetchFn {
    let git = GitService::new();
    Arc::new(move |repo: String, base: String| {
        let git = git.clone();
        Box::pin(async move { git.fetch_origin_ok(&repo, &base).await })
    })
}

/// A fetch seam that never runs git and always reports failure (the test default).
pub(crate) fn inert_fetch() -> FetchFn {
    Arc::new(|_repo: String, _base: String| Box::pin(async { false }))
}

impl DiffStatPollerHandle {
    /// Observe the worktree's head/base/default tips: emit `worktree:head` on
    /// any change (including the first observation), and start the background
    /// fetches that are due. Never holds a lock across an await.
    pub(crate) fn observe_head(&self, worktree_id: &str, path: &Path, meta: &WorktreeMeta) {
        if !self.announce_head(worktree_id, path, meta) {
            return;
        }
        let now = crate::now();
        let base = strip_origin(&meta.base_branch);
        let base_due = !base.is_empty()
            && self.heads.lock().is_ok_and(|mut heads| {
                heads
                    .get_mut(worktree_id)
                    .is_some_and(|state| state.base_fetch.claim(now))
            });
        if base_due {
            self.spawn_fetch(worktree_id, path, &meta.repo_path, base, FetchTarget::Base);
        }
        let Some(default) = watched_default(&meta.base_branch, meta.default_branch.as_deref())
        else {
            return;
        };
        let default_due = self.default_fetches.lock().is_ok_and(|mut fetches| {
            fetches
                .entry((meta.repo_path.clone(), default.to_string()))
                .or_default()
                .claim(now)
        });
        if default_due {
            self.spawn_fetch(
                worktree_id,
                path,
                &meta.repo_path,
                default,
                FetchTarget::Default,
            );
        }
    }

    /// Emit `worktree:head` if the observation changed. `false` when the
    /// worktree is no longer known (nothing was read into the state).
    fn announce_head(&self, worktree_id: &str, path: &Path, meta: &WorktreeMeta) -> bool {
        let observation = observe_refs(path, &meta.base_branch, meta.default_branch.as_deref());
        let announce = {
            let Ok(mut heads) = self.heads.lock() else {
                return false;
            };
            // (0) `forget` removes the index entry before the heads entry. A
            // compute that finished after that must not re-create state.
            let known = self
                .index
                .lock()
                .is_ok_and(|index| index.worktrees.contains_key(worktree_id));
            if !known {
                return false;
            }
            let state = heads.entry(worktree_id.to_string()).or_default();
            if state.last == observation {
                None
            } else {
                // `rev = max(prev + 1, unix_ms_now)` — monotonic and restart-safe.
                state.rev = state.rev.saturating_add(1).max(unix_ms_now());
                state.last = observation.clone();
                Some(state.rev)
            }
        };

        if let Some(rev) = announce {
            self.broadcaster.send(ServerEvent::WorktreeHead {
                worktree_id: worktree_id.to_string(),
                head_sha: observation.head,
                base_sha: observation.base,
                rev,
            });
        }
        true
    }

    fn spawn_fetch(
        &self,
        worktree_id: &str,
        path: &Path,
        repo_path: &str,
        branch: &str,
        target: FetchTarget,
    ) {
        let this = self.clone();
        let fetch = self.fetch.clone();
        let worktree_id = worktree_id.to_string();
        let path = path.to_path_buf();
        let repo_path = repo_path.to_string();
        let branch = branch.to_string();
        tokio::spawn(async move {
            let ok = fetch(repo_path.clone(), branch.clone()).await;
            // Re-announce: a moved tip is reported now, without starting fetches.
            if target == FetchTarget::Base {
                if let Ok(mut heads) = this.heads.lock() {
                    if let Some(state) = heads.get_mut(&worktree_id) {
                        state.base_fetch.finish(ok, crate::now());
                    }
                }
                if let Some(meta) = this.meta(&worktree_id) {
                    this.announce_head(&worktree_id, &path, &meta);
                }
                return;
            }
            let key = (repo_path, branch);
            if let Ok(mut fetches) = this.default_fetches.lock() {
                if let Some(schedule) = fetches.get_mut(&key) {
                    schedule.finish(ok, crate::now());
                }
            }
            this.announce_watchers(&key.0, &key.1);
        });
    }

    /// Re-announce every already-observed worktree of `repo_path` that watches
    /// `default` (one shared fetch moves the tip for all of them).
    fn announce_watchers(&self, repo_path: &str, default: &str) {
        let observed: Vec<String> = self
            .heads
            .lock()
            .map(|heads| heads.keys().cloned().collect())
            .unwrap_or_default();
        for id in observed {
            let Some(meta) = self.meta(&id) else {
                continue;
            };
            if meta.repo_path != repo_path
                || watched_default(&meta.base_branch, meta.default_branch.as_deref())
                    != Some(default)
            {
                continue;
            }
            let path = self.paths.worktree_path(&meta.project_id, &id);
            self.announce_head(&id, &path, &meta);
        }
    }

    /// Test hook: whether head state is tracked for `worktree_id`.
    #[doc(hidden)]
    #[must_use]
    pub fn head_state_tracked(&self, worktree_id: &str) -> bool {
        self.heads
            .lock()
            .is_ok_and(|heads| heads.contains_key(worktree_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_allowed_after_success_spaces_two_minutes_and_resets() {
        let now = Instant::now();
        let mut failures = 3;
        let at = next_allowed_after(true, &mut failures, now);
        assert_eq!(failures, 0);
        assert_eq!(at - now, Duration::from_secs(120));
    }

    #[test]
    fn next_allowed_after_failure_backs_off_then_caps() {
        let now = Instant::now();
        let mut failures = 0;
        let gaps: Vec<u64> = (0..3)
            .map(|_| (next_allowed_after(false, &mut failures, now) - now).as_secs())
            .collect();
        assert_eq!(gaps, vec![30, 60, 120]);
        let mut many = 0;
        let mut last = now;
        for _ in 0..19 {
            last = next_allowed_after(false, &mut many, now);
        }
        assert_eq!(many, 19);
        assert_eq!((last - now).as_secs(), 900, "failure 20 caps at 900 s");
    }

    #[test]
    fn observe_refs_reads_head_and_base_from_loose_refs() {
        let dir = tempfile::tempdir().unwrap();
        let git = dir.path().join(".git");
        std::fs::create_dir_all(git.join("refs/heads")).unwrap();
        std::fs::create_dir_all(git.join("refs/remotes/origin")).unwrap();
        let head = "a".repeat(40);
        let base = "b".repeat(40);
        std::fs::write(git.join("HEAD"), "ref: refs/heads/feat\n").unwrap();
        std::fs::write(git.join("refs/heads/feat"), format!("{head}\n")).unwrap();
        std::fs::write(git.join("refs/remotes/origin/main"), format!("{base}\n")).unwrap();

        let want = HeadObservation {
            head: Some(head.clone()),
            base: Some(base.clone()),
            default_tip: None,
        };
        assert_eq!(observe_refs(dir.path(), "main", None), want);
        assert_eq!(observe_refs(dir.path(), "origin/main", Some("main")), want);
    }

    #[test]
    fn observe_refs_missing_base_ref_is_none() {
        let dir = tempfile::tempdir().unwrap();
        let git = dir.path().join(".git");
        std::fs::create_dir_all(git.join("refs/heads")).unwrap();
        let head = "c".repeat(40);
        std::fs::write(git.join("HEAD"), "ref: refs/heads/feat\n").unwrap();
        std::fs::write(git.join("refs/heads/feat"), format!("{head}\n")).unwrap();
        let obs = observe_refs(dir.path(), "main", None);
        assert_eq!(obs.head, Some(head));
        assert_eq!(obs.base, None);
    }

    #[test]
    fn observe_refs_resolves_packed_refs_only_repo() {
        let dir = tempfile::tempdir().unwrap();
        let git = dir.path().join(".git");
        std::fs::create_dir_all(&git).unwrap();
        let head = "d".repeat(40);
        let base = "e".repeat(40);
        std::fs::write(git.join("HEAD"), format!("{head}\n")).unwrap();
        std::fs::write(
            git.join("packed-refs"),
            format!(
                "# pack-refs with: peeled\n{base} refs/remotes/origin/main\n{head} refs/heads/feat\n"
            ),
        )
        .unwrap();
        let obs = observe_refs(dir.path(), "main", None);
        assert_eq!(obs.head, Some(head));
        assert_eq!(obs.base, Some(base));
    }
}
