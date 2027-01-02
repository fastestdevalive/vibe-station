//! A tiny `which`-equivalent over `PATH` (std only), with a process-wide
//! cache keyed on the full `PATH` string so repeated spawns do not re-walk
//! every `PATH` directory.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(5);

#[derive(Default)]
struct ToolCache {
    path_env: Option<OsString>,
    entries: HashMap<String, CachedTool>,
}

enum CachedTool {
    Found(PathBuf),
    Missing(Instant),
}

impl ToolCache {
    fn resolve_at(
        &mut self,
        name: &str,
        current_path: Option<&OsStr>,
        now: Instant,
    ) -> Option<PathBuf> {
        if self.path_env.as_deref() != current_path {
            self.path_env = current_path.map(OsStr::to_os_string);
            self.entries.clear();
        }

        if let Some(entry) = self.entries.get(name) {
            match entry {
                CachedTool::Found(p) => {
                    if p.is_file() && is_executable(p) {
                        return Some(p.clone());
                    }
                }
                CachedTool::Missing(checked_at) => {
                    if now.saturating_duration_since(*checked_at) < NEGATIVE_CACHE_TTL {
                        return None;
                    }
                }
            }
        }

        let probed = which_in(name, current_path);
        match &probed {
            Some(p) => {
                self.entries
                    .insert(name.to_string(), CachedTool::Found(p.clone()));
            }
            None => {
                self.entries
                    .insert(name.to_string(), CachedTool::Missing(now));
            }
        }
        probed
    }
}

fn tool_cache() -> &'static Mutex<ToolCache> {
    static CACHE: OnceLock<Mutex<ToolCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ToolCache::default()))
}

fn which_in(name: &str, path: Option<&OsStr>) -> Option<PathBuf> {
    let path = path?;
    for dir in std::env::split_paths(path) {
        if !dir.is_absolute() {
            continue;
        }
        let cand = dir.join(name);
        if cand.is_file() && is_executable(&cand) {
            return Some(cand);
        }
    }
    None
}

/// Resolve `name` against `PATH`: the first directory holding a regular,
/// executable file of that name. `None` when `PATH` is unset or nothing matches.
pub fn which(name: &str) -> Option<PathBuf> {
    which_in(name, std::env::var_os("PATH").as_deref())
}

/// Cached version of [`which`], keyed on the full `PATH` string.
///
/// Revalidates cached paths with `is_executable` on every hit and retries
/// negative cache entries after 5 seconds so tools installed after daemon boot
/// are picked up automatically.
pub fn resolve_tool(name: &str) -> Option<PathBuf> {
    if name.contains('/') || name.contains(std::path::MAIN_SEPARATOR) {
        let p = PathBuf::from(name);
        return (p.is_file() && is_executable(&p)).then_some(p);
    }
    let current_path = std::env::var_os("PATH");
    let now = Instant::now();
    let mut cache = tool_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    cache.resolve_at(name, current_path.as_deref(), now)
}

/// Return the resolved executable path for `name`, falling back to the bare
/// `name` when not found on `PATH` so `Command::new` surfaces a normal
/// `NotFound` error.
#[must_use]
pub fn tool_program(name: &str) -> OsString {
    resolve_tool(name)
        .map(PathBuf::into_os_string)
        .unwrap_or_else(|| OsString::from(name))
}

#[cfg(unix)]
fn is_executable(p: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p)
        .map(|m| m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(_p: &std::path::Path) -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn write_exec(dir: &std::path::Path, name: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join(name);
        std::fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
        let mut perms = std::fs::metadata(&p).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&p, perms).unwrap();
        p
    }

    #[test]
    fn finds_a_binary_every_unix_has() {
        #[cfg(unix)]
        assert!(which("sh").is_some());
    }

    #[test]
    fn missing_binary_is_none() {
        assert_eq!(which("definitely-not-a-real-binary-xyz"), None);
    }

    #[test]
    fn skips_relative_and_empty_path_entries() {
        let rel_only = OsStr::new("relative_dir::./bin");
        assert_eq!(which_in("sh", Some(rel_only)), None);
    }

    #[test]
    fn missing_tool_fallback_returns_bare_name() {
        let name = "definitely-not-a-real-binary-xyz";
        assert_eq!(resolve_tool(name), None);
        assert_eq!(tool_program(name), OsString::from(name));
    }

    #[cfg(unix)]
    #[test]
    fn cache_reuses_valid_entry_and_invalidates_on_delete_or_path_change() {
        let dir1 = tempfile::tempdir().unwrap();
        let dir2 = tempfile::tempdir().unwrap();
        let bin1 = write_exec(dir1.path(), "mytool");
        let bin2 = write_exec(dir2.path(), "mytool");

        let path_1_2 = std::env::join_paths([dir1.path(), dir2.path()]).unwrap();
        let path_2_only = std::env::join_paths([dir2.path()]).unwrap();
        let t0 = Instant::now();

        let mut cache = ToolCache::default();
        assert_eq!(
            cache.resolve_at("mytool", Some(&path_1_2), t0),
            Some(bin1.clone())
        );

        // Removing bin1 fails is_executable revalidation and falls through to bin2.
        std::fs::remove_file(&bin1).unwrap();
        assert_eq!(
            cache.resolve_at("mytool", Some(&path_1_2), t0 + Duration::from_secs(1)),
            Some(bin2.clone())
        );

        // Re-creating bin1 is not picked up while bin2 is still valid and PATH is unchanged.
        let bin1_recreated = write_exec(dir1.path(), "mytool");
        assert_eq!(
            cache.resolve_at("mytool", Some(&path_1_2), t0 + Duration::from_secs(2)),
            Some(bin2.clone())
        );

        // Changing PATH invalidates the cache and resolves bin1 again.
        assert_eq!(
            cache.resolve_at("mytool", Some(&path_2_only), t0 + Duration::from_secs(2)),
            Some(bin2)
        );
        assert_eq!(
            cache.resolve_at("mytool", Some(&path_1_2), t0 + Duration::from_secs(2)),
            Some(bin1_recreated)
        );
    }

    #[cfg(unix)]
    #[test]
    fn cache_picks_up_post_boot_install_after_negative_ttl() {
        let dir = tempfile::tempdir().unwrap();
        let path = std::env::join_paths([dir.path()]).unwrap();
        let t0 = Instant::now();

        let mut cache = ToolCache::default();
        assert_eq!(cache.resolve_at("late-tool", Some(&path), t0), None);

        // Install tool after boot; within 5s TTL negative cache still returns None.
        let bin = write_exec(dir.path(), "late-tool");
        assert_eq!(
            cache.resolve_at("late-tool", Some(&path), t0 + Duration::from_secs(2)),
            None
        );

        // Once 5s TTL expires, re-probe picks up the newly installed binary.
        assert_eq!(
            cache.resolve_at("late-tool", Some(&path), t0 + NEGATIVE_CACHE_TTL),
            Some(bin)
        );
    }
}
