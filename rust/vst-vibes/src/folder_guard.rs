//! Working-folder creation and guarded deletion under `~/vibes/<slug>`.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

/// Slugify a Vibe name for `~/vibes/<slug>`.
#[must_use]
pub fn slugify_vibe_name(name: &str) -> String {
    let mut slug = String::with_capacity(name.len());
    let mut prev_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "vibe".to_string()
    } else if slug.len() > 64 {
        slug[..64].trim_end_matches('-').to_string()
    } else {
        slug
    }
}

/// Atomically create a new directory under `vibes_root` for `slug`, appending
/// `-2`, `-3`, … on `AlreadyExists` or if `taken_folders` already claims it.
pub fn create_unique_vibe_folder(
    vibes_root: &Path,
    slug: &str,
    taken_folders: &HashSet<String>,
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(vibes_root)?;
    for idx in 1..=1000u32 {
        let candidate_name = if idx == 1 {
            slug.to_string()
        } else {
            format!("{slug}-{idx}")
        };
        let candidate = vibes_root.join(&candidate_name);
        let candidate_str = candidate.to_string_lossy().to_string();
        if taken_folders.contains(&candidate_str) {
            continue;
        }
        match std::fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    // Fallback with a short random suffix if 1..1000 all collided.
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..6];
    let candidate = vibes_root.join(format!("{slug}-{suffix}"));
    std::fs::create_dir(&candidate)?;
    Ok(candidate)
}

/// Whether `folder` is a real (non-symlink) directory directly inside `vibes_root`. Reads no entries.
fn is_safe_direct_child(vibes_root: &Path, folder: &Path) -> bool {
    if !std::fs::symlink_metadata(folder).is_ok_and(|m| m.file_type().is_dir()) {
        return false;
    }
    let (Some(parent), Some(name)) = (folder.parent(), folder.file_name()) else {
        return false;
    };
    let (Ok(canon_root), Ok(canon_parent)) = (
        std::fs::canonicalize(vibes_root),
        std::fs::canonicalize(parent),
    ) else {
        return false;
    };
    canon_parent == canon_root
        && matches!(
            Path::new(name).components().collect::<Vec<_>>().as_slice(),
            [Component::Normal(_)]
        )
}

/// Result of inspecting a Vibe folder for `delete-preview` or guarded delete.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FolderInspection {
    pub exists: bool,
    pub is_symlink: bool,
    pub is_safe_direct_child: bool,
    pub file_count: usize,
}

/// Inspect `folder` against canonical `vibes_root` using `symlink_metadata`
/// (FA §10.14). Never follows symlinks.
#[must_use]
pub fn inspect_vibe_folder(vibes_root: &Path, folder: &Path, file_cap: usize) -> FolderInspection {
    let meta = match std::fs::symlink_metadata(folder) {
        Ok(m) => m,
        Err(_) => {
            return FolderInspection {
                exists: false,
                is_symlink: false,
                is_safe_direct_child: false,
                file_count: 0,
            };
        }
    };
    let is_symlink = meta.file_type().is_symlink();
    let is_dir = meta.file_type().is_dir();

    let is_safe_direct_child = is_safe_direct_child(vibes_root, folder);

    let file_count = if is_dir && !is_symlink {
        count_files_capped(folder, file_cap)
    } else {
        0
    };

    FolderInspection {
        exists: true,
        is_symlink,
        is_safe_direct_child,
        file_count,
    }
}

/// The canonical root a Vibe's working folder may be read from, or `None` when
/// the folder is not a real (non-symlink) direct child of `vibes_root`: an agent
/// could otherwise swap it for a link to anywhere. Blocking.
#[must_use]
pub fn canonical_vibe_root(vibes_root: &Path, folder: &Path) -> Option<PathBuf> {
    if !is_safe_direct_child(vibes_root, folder) {
        return None;
    }
    std::fs::canonicalize(folder).ok()
}

/// Whether the tree entry at `rel` is only the daemon's own hook plumbing: one
/// of its files, or a directory on the way to them holding no user file.
/// Blocking.
#[must_use]
pub fn is_daemon_only(root: &Path, rel: &str, is_dir: bool) -> bool {
    if !is_dir {
        return DAEMON_WRITTEN_FILES.contains(&rel);
    }
    let prefix = format!("{rel}/");
    if !DAEMON_WRITTEN_FILES.iter().any(|p| p.starts_with(&prefix)) {
        return false;
    }
    let dir = root.join(rel);
    // A link on the way would make the walk below read outside the folder.
    let Ok(real_root) = std::fs::canonicalize(root) else {
        return false;
    };
    std::fs::canonicalize(&dir).is_ok_and(|real| real == real_root.join(rel))
        && count_user_files(root, &dir, 1) == 0
}

/// Remove `folder` ONLY if it is a real, non-symlink direct child of canonical
/// `vibes_root`. Returns `Ok(true)` if removed, `Ok(false)` if absent, or `Err`
/// if the guard rejects it (e.g. symlink or outside `vibes_root`).
pub fn remove_vibe_folder_guarded(vibes_root: &Path, folder: &Path) -> Result<bool, String> {
    let insp = inspect_vibe_folder(vibes_root, folder, 1);
    if !insp.exists {
        return Ok(false);
    }
    if !insp.is_safe_direct_child {
        return Err(format!(
            "refusing to delete {}: not a real direct child of {}",
            folder.display(),
            vibes_root.display()
        ));
    }
    std::fs::remove_dir_all(folder).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Files the daemon's hook installer writes into a Vibe working folder;
/// excluded from `folderFileCount` so a fresh Vibe reports 0 user files.
const DAEMON_WRITTEN_FILES: &[&str] = &[
    ".claude/vst-hooks.json",
    ".claude/commands/vst.md",
    ".claude/vibe-recorder.sh",
    ".claude/vibe-uploads.sh",
    ".opencode/plugins/vst-recorder.ts",
    ".opencode/commands/vst.md",
    ".codex/vibe-recorder.sh",
    ".codex/vibe-uploads.sh",
    ".cursor/commands/vst.md",
];

fn count_files_capped(root: &Path, cap: usize) -> usize {
    count_user_files(root, root, cap)
}

/// User files under `start`, a directory inside the Vibe folder `root`.
fn count_user_files(root: &Path, start: &Path, cap: usize) -> usize {
    let mut count = 0usize;
    let mut stack = vec![start.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() && !ft.is_symlink() {
                stack.push(path);
                continue;
            }
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = rel.to_string_lossy();
                if DAEMON_WRITTEN_FILES.iter().any(|p| *p == rel_str.as_ref()) {
                    continue;
                }
            }
            count += 1;
            if count >= cap {
                return cap;
            }
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daemon_written_files_are_not_counted_as_user_files() {
        let tmp = tempfile::tempdir().unwrap();
        for rel in DAEMON_WRITTEN_FILES.iter().chain(&["notes.md"]) {
            let path = tmp.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "x").unwrap();
        }
        assert_eq!(count_files_capped(tmp.path(), 100), 1);
    }

    #[test]
    fn atomic_folder_creation_handles_collisions() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vibes");
        let taken = HashSet::new();

        let p1 = create_unique_vibe_folder(&root, "scout", &taken).unwrap();
        assert_eq!(p1.file_name().unwrap(), "scout");

        let p2 = create_unique_vibe_folder(&root, "scout", &taken).unwrap();
        assert_eq!(p2.file_name().unwrap(), "scout-2");

        let mut taken2 = HashSet::new();
        taken2.insert(root.join("scout-3").to_string_lossy().to_string());
        let p3 = create_unique_vibe_folder(&root, "scout", &taken2).unwrap();
        assert_eq!(p3.file_name().unwrap(), "scout-4");
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_plumbing_directory_is_listed_not_walked() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vibe");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join(".claude")).unwrap();
        // Walked, the empty target would count as plumbing and be hidden.
        assert!(!is_daemon_only(&root, ".claude", true));
    }

    #[test]
    fn daemon_plumbing_is_hidden_until_a_user_file_joins_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join(".claude/commands")).unwrap();
        std::fs::write(root.join(".claude/commands/vst.md"), "x").unwrap();
        assert!(is_daemon_only(root, ".claude", true));
        assert!(is_daemon_only(root, ".claude/commands/vst.md", false));

        std::fs::write(root.join(".claude/commands/mine.md"), "x").unwrap();
        assert!(!is_daemon_only(root, ".claude", true));
        assert!(!is_daemon_only(root, "notes", true));
    }

    #[cfg(unix)]
    #[test]
    fn vibe_root_refuses_a_symlinked_or_outside_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let vibes = tmp.path().join("vibes");
        let outside = tmp.path().join("precious");
        std::fs::create_dir_all(vibes.join("real")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, vibes.join("sneaky")).unwrap();

        assert!(canonical_vibe_root(&vibes, &vibes.join("real")).is_some());
        assert_eq!(canonical_vibe_root(&vibes, &vibes.join("sneaky")), None);
        assert_eq!(canonical_vibe_root(&vibes, &outside), None);
        assert_eq!(canonical_vibe_root(&vibes, &vibes.join("real/..")), None);
    }

    #[cfg(unix)]
    #[test]
    fn delete_guard_rejects_symlink_and_outside_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("vibes");
        std::fs::create_dir_all(&root).unwrap();

        let outside = tmp.path().join("precious");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep.txt"), "hi").unwrap();

        let link = root.join("sneaky");
        std::os::unix::fs::symlink(&outside, &link).unwrap();

        let res = remove_vibe_folder_guarded(&root, &link);
        assert!(res.is_err());
        assert!(outside.join("keep.txt").exists());

        let res_outside = remove_vibe_folder_guarded(&root, &outside);
        assert!(res_outside.is_err());
        assert!(outside.join("keep.txt").exists());

        let real_child = root.join("real");
        std::fs::create_dir_all(&real_child).unwrap();
        std::fs::write(real_child.join("a.txt"), "1").unwrap();
        assert_eq!(remove_vibe_folder_guarded(&root, &real_child), Ok(true));
        assert!(!real_child.exists());
    }
}
