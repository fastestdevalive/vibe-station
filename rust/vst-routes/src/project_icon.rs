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
