//! Read-only file routes for a Vibe's working folder: `/vibes/:id/tree`,
//! `/files/*`, `/stat/*`, `/artifacts/:artifactId/stat` and `/resolve-link`.
//! A Vibe folder is a plain directory (no git). Every read starts from
//! [`VibeRoutes::root_of`] and goes through the same gate as a project file.

use std::path::{Path, PathBuf};

use vst_types::artifacts::ScopeKey;
use vst_types::rest::projects::{TreeEntry, TreeEntryType};
use vst_types::rest::worktrees::{FileStat, ResolveLinkResult};
use vst_vibes::folder_guard::{canonical_vibe_root, is_daemon_only};
use vst_ws::services::ignore_filter::load_always_show;
use vst_ws::services::tree_list::list_tree_dir;

use crate::artifact_gate::{
    confine_only, gate_read, lexical_or_absolute, resolve_link_gated, GateError, Gated,
};
use crate::file_serving::{read_file_response, FileResponse, FileServingError};
use crate::file_stat::{self, StatError};
use crate::projects::resolve_inside_dir;
use crate::resolve_link::ResolveLinkError;
use crate::vibes::{VibeRouteError, VibeRoutes};

fn route_error(status: u16, code: &str, message: impl Into<String>) -> VibeRouteError {
    VibeRouteError {
        status,
        code: code.to_string(),
        message: message.into(),
    }
}

fn not_found(message: impl Into<String>) -> VibeRouteError {
    route_error(404, "not_found", message)
}

fn denied(message: impl Into<String>) -> VibeRouteError {
    route_error(403, "access_denied", message)
}

fn gate_error(e: GateError) -> VibeRouteError {
    match e {
        GateError::NotFound => not_found("Path not found"),
        GateError::Denied(m) => denied(m),
    }
}

fn stat_error(e: StatError) -> VibeRouteError {
    match e {
        StatError::NotFound(m) => not_found(m),
        StatError::Denied(m) => denied(m),
    }
}

/// Lexical confinement of a request path to `root`.
fn inside(root: &Path, file_path: &str) -> Result<PathBuf, VibeRouteError> {
    resolve_inside_dir(root, file_path).map_err(|_| denied("Access denied: path traversal attempt"))
}

impl VibeRoutes {
    /// The canonical working folder of Vibe `id`. 404 for an unknown Vibe or a
    /// missing folder, and 403 for a folder swapped for a link.
    pub async fn root_of(&self, id: &str) -> Result<PathBuf, VibeRouteError> {
        let vibe = self
            .store
            .get_vibe(id)
            .await
            .ok_or_else(|| not_found(format!("Vibe '{id}' not found")))?;
        let vibes_root = self.service.vibes_root().clone();
        tokio::task::spawn_blocking(move || {
            let folder = PathBuf::from(&vibe.folder);
            canonical_vibe_root(&vibes_root, &folder).ok_or_else(|| {
                if folder.symlink_metadata().is_ok() {
                    denied("Access denied: the Vibe folder is not a plain folder")
                } else {
                    not_found("The Vibe folder no longer exists")
                }
            })
        })
        .await
        .map_err(|e| route_error(500, "internal", e.to_string()))?
    }

    pub async fn tree(
        &self,
        id: &str,
        sub_path: Option<&str>,
        show_hidden: Option<bool>,
    ) -> Result<Vec<TreeEntry>, VibeRouteError> {
        let root = self.root_of(id).await?;
        let sub = sub_path.unwrap_or("");
        let target = inside(&root, sub)?;
        confine_only(&root, &target).await.map_err(gate_error)?;

        let always_show = load_always_show(self.paths.vst_home()).await;
        let entries = list_tree_dir(
            &root,
            &target,
            sub,
            show_hidden == Some(false),
            &always_show,
        )
        .await
        .map_err(|_| not_found(format!("Path not found: {sub}")))?;

        tokio::task::spawn_blocking(move || {
            entries
                .into_iter()
                .filter(|e| !is_daemon_only(&root, &e.path, e.r#type == TreeEntryType::Dir))
                .collect()
        })
        .await
        .map_err(|e| route_error(500, "internal", e.to_string()))
    }

    pub async fn get_file(
        &self,
        id: &str,
        file_path: &str,
    ) -> Result<FileResponse, VibeRouteError> {
        let root = self.root_of(id).await?;
        let lexical = lexical_or_absolute(inside(&root, file_path), file_path)?;
        let scope = ScopeKey::vibe(id);
        let missing = || not_found(format!("File not found: {file_path}"));
        let abs_path = match gate_read(self.artifacts.as_ref(), &scope, &root, file_path, lexical)
            .await
            .map_err(|e| match e {
                GateError::NotFound => missing(),
                other => gate_error(other),
            })? {
            Gated::InRoot(canonical) => canonical,
            Gated::Artifact(artifact_id) => {
                // The ONLY outside-root bytes: the hardened artifact reader.
                return Ok(match &self.artifacts {
                    Some(a) => {
                        crate::file_serving::read_gated_artifact(a, &artifact_id, file_path).await
                    }
                    None => FileResponse::Artifact(vst_artifacts::ReadOutcome::NotFound),
                });
            }
        };

        let unpreviewable = |reason: &str, m: &str| route_error(422, reason, m);
        read_file_response(&abs_path).await.map_err(|e| match e {
            FileServingError::NotFound(_) => missing(),
            FileServingError::TooLarge => unpreviewable("size_limit", "File too large (>50MB)"),
            FileServingError::BinaryTooLarge => {
                unpreviewable("binary", "Binary file (>1MB) — preview unavailable")
            }
            other => unpreviewable("unprocessable", &other.to_string()),
        })
    }

    pub async fn stat_file(&self, id: &str, file_path: &str) -> Result<FileStat, VibeRouteError> {
        let root = self.root_of(id).await?;
        let lexical = lexical_or_absolute(inside(&root, file_path), file_path)?;
        file_stat::stat_in_root(&root, file_path, lexical)
            .await
            .map_err(stat_error)
    }

    pub async fn stat_artifact(
        &self,
        id: &str,
        artifact_id: &str,
    ) -> Result<FileStat, VibeRouteError> {
        if self.store.get_vibe(id).await.is_none() {
            return Err(not_found(format!("Vibe '{id}' not found")));
        }
        file_stat::stat_artifact(self.artifacts.as_ref(), &ScopeKey::vibe(id), artifact_id)
            .await
            .map_err(stat_error)
    }

    pub async fn resolve_link(
        &self,
        id: &str,
        path: &str,
        cwd: Option<&str>,
    ) -> Result<ResolveLinkResult, VibeRouteError> {
        let root = self.root_of(id).await?;
        let home = std::env::var_os("HOME").map_or_else(|| PathBuf::from("/"), PathBuf::from);
        resolve_link_gated(
            self.artifacts.as_ref(),
            &ScopeKey::vibe(id),
            &root,
            path,
            cwd,
            &home,
        )
        .await
        .map_err(|e| match e {
            ResolveLinkError::Invalid(msg) => route_error(400, "bad_request", msg),
            ResolveLinkError::RootMissing => not_found("The Vibe folder no longer exists"),
        })
    }
}
