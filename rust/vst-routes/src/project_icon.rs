//! Project icon validation, mutation, and hardened reading.

use std::path::{Component, Path};

use vst_types::rest::projects::is_valid_project_icon_placeholder;

use crate::projects::ProjectRouteError;

/// Maximum allowed project icon file size (512 KiB).
pub const MAX_PROJECT_ICON_BYTES: u64 = 512 * 1024;

/// Map an allowed icon file extension (lowercase) to its MIME type.
pub fn icon_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn check_clean_relative(rel: &str) -> Result<(), ProjectRouteError> {
    if rel.is_empty() || rel.contains('\0') || rel.contains('\\') {
        return Err(ProjectRouteError::Validation(
            "icon_not_in_project_root".into(),
        ));
    }
    let path = Path::new(rel);
    if path.is_absolute() {
        return Err(ProjectRouteError::Validation(
            "icon_not_in_project_root".into(),
        ));
    }
    for comp in path.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ProjectRouteError::Validation(
                    "icon_not_in_project_root".into(),
                ));
            }
        }
    }
    Ok(())
}

/// Validate a project icon path against `project_root`.
///
/// When `require_file_prefix` is `true` (used by `PATCH /projects/:id`),
/// `raw` must begin with `"file:"`. When `false` (`POST /projects/:id/icon`),
/// `raw` may be relative to `project_root` or an absolute path inside it.
///
/// Returns the canonical stored `file:<rel>` value.
pub async fn validate_icon_path(
    project_root: &str,
    raw: &str,
    require_file_prefix: bool,
) -> Result<String, ProjectRouteError> {
    let inner = if require_file_prefix {
        raw.strip_prefix("file:")
            .ok_or_else(|| ProjectRouteError::Validation("icon_invalid".into()))?
    } else {
        raw.strip_prefix("file:").unwrap_or(raw)
    };

    if inner.is_empty() || inner.contains('\0') || inner.contains('\\') {
        return Err(ProjectRouteError::Validation("icon_invalid".into()));
    }

    let canon_root = tokio::fs::canonicalize(project_root)
        .await
        .map_err(|_| ProjectRouteError::Validation("icon_not_in_project_root".into()))?;

    let candidate_path = Path::new(inner);
    let canon_file = if candidate_path.is_absolute() {
        if require_file_prefix {
            return Err(ProjectRouteError::Validation("icon_invalid".into()));
        }
        tokio::fs::canonicalize(candidate_path)
            .await
            .map_err(|_| ProjectRouteError::Validation("icon_not_in_project_root".into()))?
    } else {
        check_clean_relative(inner)?;
        tokio::fs::canonicalize(canon_root.join(candidate_path))
            .await
            .map_err(|_| ProjectRouteError::Validation("icon_not_in_project_root".into()))?
    };

    if !canon_file.starts_with(&canon_root) {
        return Err(ProjectRouteError::Validation(
            "icon_not_in_project_root".into(),
        ));
    }

    let meta = tokio::fs::metadata(&canon_file)
        .await
        .map_err(|_| ProjectRouteError::Validation("icon_invalid".into()))?;
    if !meta.is_file() || meta.len() > MAX_PROJECT_ICON_BYTES {
        return Err(ProjectRouteError::Validation("icon_invalid".into()));
    }

    let ext = canon_file
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    if icon_mime_for_ext(ext).is_none() {
        return Err(ProjectRouteError::Validation("icon_invalid".into()));
    }

    let rel = canon_file
        .strip_prefix(&canon_root)
        .map_err(|_| ProjectRouteError::Validation("icon_not_in_project_root".into()))?;
    let rel_str = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if rel_str.is_empty() {
        return Err(ProjectRouteError::Validation("icon_invalid".into()));
    }

    Ok(format!("file:{rel_str}"))
}

/// Folders of a repo that commonly hold its app, tried in this order.
const APP_DIRS: &[&str] = &[
    "", "web", "web-ui", "app", "frontend", "client", "desktop", "website", "apps/web",
];

/// Well-known icon paths, best first: a square app icon beats a logo, which beats a favicon.
const ICON_FILES: &[&str] = &[
    "public/icons/icon-192.png",
    "public/apple-touch-icon.png",
    "src-tauri/icons/128x128.png",
    "src-tauri/icons/icon.png",
    "app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
    "app/src/main/res/mipmap-xxxhdpi/ic_launcher.webp",
    "app/src/main/res/mipmap-xxhdpi/ic_launcher.png",
    "app/src/main/res/mipmap-xxhdpi/ic_launcher.webp",
    "build/icon.png",
    "resources/icon.png",
    "app/icon.png",
    "app/icon.svg",
    "src/app/icon.png",
    "src/app/icon.svg",
    "public/logo.svg",
    "public/logo.png",
    "public/icon.svg",
    "public/icon.png",
    "assets/icon.png",
    "assets/logo.svg",
    "assets/logo.png",
    "icon.png",
    "icon.svg",
    "logo.svg",
    "logo.png",
    "public/favicon.svg",
    "public/favicon.png",
    "public/favicon.ico",
    "static/favicon.svg",
    "static/favicon.png",
    "static/favicon.ico",
    "app/favicon.ico",
    "src/app/favicon.ico",
    "favicon.svg",
    "favicon.ico",
];

/// The project's own app icon as a stored `file:<rel>` value, when one sits in a usual place.
/// Every hit goes through [`validate_icon_path`], so containment, type and size hold as for a hand-set icon.
pub async fn detect_project_icon(project_root: &str) -> Option<String> {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    if is_home_or_disk_root(Path::new(project_root), home.as_deref()) {
        return None;
    }
    for file in ICON_FILES {
        for dir in APP_DIRS {
            let rel = Path::new(dir).join(file);
            if let Ok(icon) = validate_icon_path(project_root, &rel.to_string_lossy(), false).await
            {
                return Some(icon);
            }
        }
    }
    let root = project_root.to_string();
    let found = tokio::task::spawn_blocking(move || ios_app_icon(Path::new(&root)))
        .await
        .ok()??;
    validate_icon_path(project_root, &found.to_string_lossy(), false)
        .await
        .ok()
}

/// A home folder or the disk root is no app: scanning it is slow and pokes private folders. Both sides are
/// resolved, so a symlink to home counts.
fn is_home_or_disk_root(root: &Path, home: Option<&Path>) -> bool {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let root = real(root);
    root.parent().is_none() || home.is_some_and(|h| real(h) == root)
}

/// Most folders the iOS search looks into, so a huge repo can't stall adding a project.
const MAX_SCANNED_DIRS: usize = 500;

/// Folders the iOS search stays out of: dependency and build output holds no icon of this project's own.
const SKIPPED_DIRS: &[&str] = &["node_modules", "target", "Pods", "vendor", "build", "dist"];

/// The largest PNG that still fits, from an `AppIcon.appiconset` at most three folders down.
fn ios_app_icon(root: &Path) -> Option<std::path::PathBuf> {
    let mut level = vec![root.to_path_buf()];
    let mut scanned = 0;
    for _ in 0..4 {
        let mut next = Vec::new();
        for dir in &level {
            scanned += 1;
            if scanned > MAX_SCANNED_DIRS {
                return None;
            }
            let set = dir.join("Assets.xcassets/AppIcon.appiconset");
            let best = std::fs::read_dir(set)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|e| e.path().extension().is_some_and(|x| x == "png"))
                .filter_map(|e| Some((e.metadata().ok()?.len(), e.path())))
                .filter(|(len, _)| *len <= MAX_PROJECT_ICON_BYTES)
                .max();
            if let Some((_, path)) = best {
                return Some(path);
            }
            let mut subdirs: Vec<_> = std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter(|e| {
                    let name = e.file_name();
                    let name = name.to_string_lossy();
                    !name.starts_with('.') && !SKIPPED_DIRS.contains(&&*name)
                })
                .map(|e| e.path())
                .collect();
            subdirs.sort();
            next.extend(subdirs);
        }
        level = next;
    }
    None
}

/// Validate a placeholder glyph key.
pub fn validate_placeholder(key: &str) -> Result<String, ProjectRouteError> {
    if is_valid_project_icon_placeholder(key) {
        Ok(key.to_string())
    } else {
        Err(ProjectRouteError::Validation("icon_unknown".into()))
    }
}

/// Re-validate containment (post-symlink), file type, extension and size on
/// every read, and return `(bytes, content_type)`.
pub async fn read_project_icon(
    project_root: &str,
    icon: &str,
) -> Result<(Vec<u8>, &'static str), ProjectRouteError> {
    let rel = icon
        .strip_prefix("file:")
        .ok_or_else(|| ProjectRouteError::NotFound("Project has no valid file icon".into()))?;

    check_clean_relative(rel)?;

    let canon_root = tokio::fs::canonicalize(project_root)
        .await
        .map_err(|_| ProjectRouteError::NotFound("Project root not found".into()))?;
    let canon_file = tokio::fs::canonicalize(canon_root.join(rel))
        .await
        .map_err(|_| ProjectRouteError::NotFound("Project icon file not found".into()))?;

    if !canon_file.starts_with(&canon_root) {
        return Err(ProjectRouteError::AccessDenied(
            "icon_outside_project_root".into(),
        ));
    }

    let meta = tokio::fs::metadata(&canon_file)
        .await
        .map_err(|_| ProjectRouteError::NotFound("Project icon file not found".into()))?;
    if !meta.is_file() || meta.len() > MAX_PROJECT_ICON_BYTES {
        return Err(ProjectRouteError::Validation("icon_invalid".into()));
    }

    let ext = canon_file
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    let mime = icon_mime_for_ext(ext)
        .ok_or_else(|| ProjectRouteError::Validation("icon_invalid".into()))?;

    let bytes = tokio::fs::read(&canon_file)
        .await
        .map_err(|_| ProjectRouteError::NotFound("Project icon file not found".into()))?;
    if bytes.len() as u64 > MAX_PROJECT_ICON_BYTES {
        return Err(ProjectRouteError::Validation("icon_invalid".into()));
    }

    Ok((bytes, mime))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ios_search_skips_dependency_folders() {
        let dir = tempfile::tempdir().unwrap();
        let put = |rel: &str| {
            let set = dir
                .path()
                .join(rel)
                .join("Assets.xcassets/AppIcon.appiconset");
            std::fs::create_dir_all(&set).unwrap();
            std::fs::write(set.join("icon.png"), b"png").unwrap();
        };
        put("Pods");
        assert!(ios_app_icon(dir.path()).is_none());
        put("ios");
        assert!(ios_app_icon(dir.path())
            .unwrap()
            .starts_with(dir.path().join("ios")));
    }

    #[test]
    fn a_symlink_to_home_counts_as_home() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        std::fs::create_dir(&home).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&home, &link).unwrap();
        assert!(is_home_or_disk_root(&link, Some(&home)));
        assert!(is_home_or_disk_root(Path::new("/"), Some(&home)));
        assert!(!is_home_or_disk_root(tmp.path(), Some(&home)));
    }

    #[test]
    fn ios_search_stops_at_its_folder_limit() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..MAX_SCANNED_DIRS {
            std::fs::create_dir(dir.path().join(format!("a{i:04}"))).unwrap();
        }
        let set = dir.path().join("z/Assets.xcassets/AppIcon.appiconset");
        std::fs::create_dir_all(&set).unwrap();
        std::fs::write(set.join("icon.png"), b"png").unwrap();
        assert!(ios_app_icon(dir.path()).is_none());
        std::fs::remove_dir(dir.path().join("a0000")).unwrap();
        std::fs::remove_dir(dir.path().join("a0001")).unwrap();
        assert!(ios_app_icon(dir.path()).is_some());
    }
}
