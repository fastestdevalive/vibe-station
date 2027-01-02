//! SHA-keyed cache for `git merge-base` and `git merge-base --is-ancestor`,
//! and `resolve_base_sha`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::git::{is_ancestor_with_env, rev_parse, run_git, GitError, GitRunner};
use crate::ref_files::{git_dirs, is_sha, read_head_file, read_ref_file, RefLookup};

const MAX_CACHE_ENTRIES: usize = 2048;

#[derive(Default)]
struct CacheInner {
    merge_base: HashMap<(PathBuf, String, String), Option<String>>,
    is_ancestor: HashMap<(PathBuf, String, String), bool>,
}

/// Bounded in-memory cache of `merge-base` and `is-ancestor` answers keyed by
/// `(canonical_common_dir, sha_a, sha_b)`.
#[derive(Default)]
pub struct MergeBaseCache {
    inner: Mutex<CacheInner>,
}

impl MergeBaseCache {
    #[must_use]
    pub fn global() -> &'static Self {
        static CACHE: OnceLock<MergeBaseCache> = OnceLock::new();
        CACHE.get_or_init(MergeBaseCache::default)
    }

    fn canonical_repo_key(common_dir: &Path) -> PathBuf {
        std::fs::canonicalize(common_dir).unwrap_or_else(|_| common_dir.to_path_buf())
    }

    fn get_merge_base(&self, key: &(PathBuf, String, String)) -> Option<Option<String>> {
        self.inner.lock().ok()?.merge_base.get(key).cloned()
    }

    fn insert_merge_base(&self, key: (PathBuf, String, String), val: Option<String>) {
        if let Ok(mut g) = self.inner.lock() {
            if g.merge_base.len() >= MAX_CACHE_ENTRIES {
                g.merge_base.clear();
            }
            g.merge_base.insert(key, val);
        }
    }

    fn get_is_ancestor(&self, key: &(PathBuf, String, String)) -> Option<bool> {
        self.inner.lock().ok()?.is_ancestor.get(key).copied()
    }

    fn insert_is_ancestor(&self, key: (PathBuf, String, String), val: bool) {
        if let Ok(mut g) = self.inner.lock() {
            if g.is_ancestor.len() >= MAX_CACHE_ENTRIES {
                g.is_ancestor.clear();
            }
            g.is_ancestor.insert(key, val);
        }
    }
}

fn cache_eligible(common_dir: Option<&Path>, sha_a: &str, sha_b: &str) -> Option<PathBuf> {
    let cd = common_dir?;
    if cd.join("shallow").exists() || !is_sha(sha_a) || !is_sha(sha_b) {
        return None;
    }
    Some(MergeBaseCache::canonical_repo_key(cd))
}

/// Run `git merge-base <sha_a> <sha_b>` with SHA-keyed caching.
///
/// Returns `(result, cache_hit)`. Exit 1 ("no merge base") returns
/// `Ok((None, ...))` and IS cached. Shallow clones, missing `.git`, non-SHA
/// inputs, and transient errors bypass the cache.
pub async fn cached_merge_base(
    runner: &GitRunner,
    common_dir: Option<&Path>,
    repo_path: &Path,
    sha_a: &str,
    sha_b: &str,
    envs: &[(&str, &str)],
) -> Result<(Option<String>, bool), GitError> {
    let repo_key = cache_eligible(common_dir, sha_a, sha_b);
    if let Some(ref rk) = repo_key {
        let key = (rk.clone(), sha_a.to_string(), sha_b.to_string());
        if let Some(hit) = MergeBaseCache::global().get_merge_base(&key) {
            return Ok((hit, true));
        }
    }

    let repo_str = repo_path.to_string_lossy();
    let res = runner
        .run_optional_with_env(
            &["-C", &repo_str, "merge-base", sha_a, sha_b],
            Some(repo_path),
            envs,
        )
        .await?;
    let val = res.filter(|s| !s.is_empty());

    if let Some(rk) = repo_key {
        MergeBaseCache::global()
            .insert_merge_base((rk, sha_a.to_string(), sha_b.to_string()), val.clone());
    }
    Ok((val, false))
}

/// Run `git merge-base --is-ancestor <ancestor> <descendant>` with SHA-keyed caching.
///
/// Returns `(is_ancestor, cache_hit)`.
pub async fn cached_is_ancestor(
    runner: &GitRunner,
    common_dir: Option<&Path>,
    repo_path: &Path,
    ancestor: &str,
    descendant: &str,
    envs: &[(&str, &str)],
) -> Result<(bool, bool), GitError> {
    let repo_key = cache_eligible(common_dir, ancestor, descendant);
    if let Some(ref rk) = repo_key {
        let key = (rk.clone(), ancestor.to_string(), descendant.to_string());
        if let Some(hit) = MergeBaseCache::global().get_is_ancestor(&key) {
            return Ok((hit, true));
        }
    }

    let is_anc = is_ancestor_with_env(runner, repo_path, ancestor, descendant, envs).await?;

    if let Some(rk) = repo_key {
        MergeBaseCache::global()
            .insert_is_ancestor((rk, ancestor.to_string(), descendant.to_string()), is_anc);
    }
    Ok((is_anc, false))
}

async fn resolve_ref_git_order(
    common_dir: &Path,
    repo_path: &str,
    candidates: &[String],
    rev_parse_name: &str,
) -> Option<String> {
    for full_ref in candidates {
        match read_ref_file(common_dir, full_ref) {
            RefLookup::Found(sha) => return Some(sha),
            RefLookup::Absent => continue,
            RefLookup::Unreadable => {
                return rev_parse(repo_path, rev_parse_name)
                    .await
                    .ok()
                    .filter(|s| is_sha(s));
            }
        }
    }
    None
}

/// Resolve the *current* fork point between `HEAD` and `baseBranch`, preferring
/// `origin/<baseBranch>` over the local `baseBranch`, falling back to
/// `fallback_base_sha`. Returns `Ok(None)` if nothing resolves.
pub async fn resolve_base_sha(
    repo_path: &str,
    base_branch: Option<&str>,
    fallback_base_sha: Option<&str>,
) -> Result<Option<String>, GitError> {
    let repo = Path::new(repo_path);
    let dirs = git_dirs(repo);
    let common_dir = dirs.as_ref().map(|d| d.common_dir.as_path());

    if let Some(base_branch) = base_branch {
        let runner = GitRunner::new();
        let (head_ref, origin_ref, local_ref) = if let Some(d) = dirs.as_ref() {
            let head = match read_head_file(&d.gitdir, &d.common_dir) {
                Some(sha) => Some(sha),
                None => rev_parse(repo_path, "HEAD")
                    .await
                    .ok()
                    .filter(|s| is_sha(s)),
            };
            let origin_name = format!("origin/{base_branch}");
            let origin = resolve_ref_git_order(
                &d.common_dir,
                repo_path,
                &[format!("refs/remotes/{origin_name}")],
                &origin_name,
            )
            .await;
            // Git's own rev-parse order checks tags before heads, then remotes.
            let local = resolve_ref_git_order(
                &d.common_dir,
                repo_path,
                &[
                    format!("refs/tags/{base_branch}"),
                    format!("refs/heads/{base_branch}"),
                    format!("refs/remotes/{base_branch}"),
                ],
                base_branch,
            )
            .await;
            (head, origin, local)
        } else {
            (
                Some("HEAD".to_string()),
                Some(format!("origin/{base_branch}")),
                Some(base_branch.to_string()),
            )
        };

        let origin_merge_base = match (&head_ref, &origin_ref) {
            (Some(h), Some(o)) => cached_merge_base(&runner, common_dir, repo, h, o, &[])
                .await
                .ok()
                .and_then(|(sha, _)| sha),
            _ => None,
        };
        let local_merge_base = match (&head_ref, &local_ref) {
            (Some(h), Some(l)) => cached_merge_base(&runner, common_dir, repo, h, l, &[])
                .await
                .ok()
                .and_then(|(sha, _)| sha),
            _ => None,
        };

        match (origin_merge_base, local_merge_base) {
            (Some(o), Some(l)) if o == l => return Ok(Some(o)),
            (Some(o), Some(l)) => {
                // The more-advanced fork point is the one that is NOT an
                // ancestor of the other. Check both directions explicitly.
                if let Ok((true, _)) =
                    cached_is_ancestor(&runner, common_dir, repo, &l, &o, &[]).await
                {
                    return Ok(Some(o));
                }
                if let Ok((true, _)) =
                    cached_is_ancestor(&runner, common_dir, repo, &o, &l, &[]).await
                {
                    return Ok(Some(l));
                }
                // Divergent histories with no ancestor relationship — fall
                // back to origin defensively.
                return Ok(Some(o));
            }
            (Some(o), None) => return Ok(Some(o)),
            (None, Some(l)) => return Ok(Some(l)),
            (None, None) => {}
        }
    }

    if let Some(fallback) = fallback_base_sha {
        if run_git(&["-C", repo_path, "cat-file", "-e", fallback], Some(repo))
            .await
            .is_ok()
        {
            return Ok(Some(fallback.to_string()));
        }
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {:?} failed: {:?}", args, out);
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn cached_merge_base_hits_for_same_shas_and_bypasses_shallow() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();
        git(d, &["init", "-b", "main"]);
        std::fs::write(d.join("a"), "1\n").unwrap();
        git(d, &["add", "."]);
        git(d, &["commit", "-m", "c1"]);
        let c1 = git(d, &["rev-parse", "HEAD"]);
        git(d, &["checkout", "-b", "feat"]);
        std::fs::write(d.join("b"), "2\n").unwrap();
        git(d, &["add", "."]);
        git(d, &["commit", "-m", "c2"]);
        let c2 = git(d, &["rev-parse", "HEAD"]);

        let dirs = git_dirs(d).unwrap();
        let runner = GitRunner::new();

        let (mb1, hit1) = cached_merge_base(&runner, Some(&dirs.common_dir), d, &c2, &c1, &[])
            .await
            .unwrap();
        assert_eq!(mb1.as_deref(), Some(c1.as_str()));
        assert!(!hit1);

        let (mb2, hit2) = cached_merge_base(&runner, Some(&dirs.common_dir), d, &c2, &c1, &[])
            .await
            .unwrap();
        assert_eq!(mb2, mb1);
        assert!(
            hit2,
            "second call with identical SHAs should be a cache hit"
        );

        // Shallow marker bypasses the cache.
        std::fs::write(dirs.common_dir.join("shallow"), format!("{c1}\n")).unwrap();
        let (mb3, hit3) = cached_merge_base(&runner, Some(&dirs.common_dir), d, &c2, &c1, &[])
            .await
            .unwrap();
        assert_eq!(mb3, mb1);
        assert!(!hit3, "shallow repos must bypass MergeBaseCache");
    }
}
