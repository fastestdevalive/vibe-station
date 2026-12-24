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

    let is_safe_direct_child = if is_symlink || !is_dir {
        false
    } else if let (Ok(canon_root), Some(parent), Some(name)) = (
        std::fs::canonicalize(vibes_root),
        folder.parent(),
        folder.file_name(),
    ) {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            canon_parent == canon_root
                && matches!(
                    Path::new(name).components().collect::<Vec<_>>().as_slice(),
                    [Component::Normal(_)]
                )
        } else {
            false
        }
    } else {
        false
    };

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
    let mut count = 0usize;
    let mut stack = vec![root.to_path_buf()];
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
