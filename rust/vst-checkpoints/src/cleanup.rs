//! Freeing storage: a session's pins when it goes away, and an occasional gc of
//! each private repository.

use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::time::{Duration, SystemTime};

use vst_types::artifacts::{ScopeKey, ScopeKind};

use crate::{lock, CheckpointError, CheckpointService};

const GC_EVERY: Duration = Duration::from_secs(7 * 24 * 60 * 60);

impl CheckpointService {
    /// Forget a session: unpin its snapshots and drop its rows.
    pub async fn release_session(&self, session: &str) -> Result<(), CheckpointError> {
        lock(&self.0.open).retain(|(owner, _), _| owner != session);
        let repo_keys: BTreeSet<String> = self
            .0
            .store
            .turns_of_session(session)
            .await?
            .into_iter()
            .map(|turn| turn.repo_key)
            .collect();
        for repo_key in repo_keys {
            let repo = self.repo(&repo_key).await?;
            repo.delete_refs(&format!("refs/vst/{session}/")).await?;
        }
        self.0.store.delete_checkpoints_of_session(session).await?;
        Ok(())
    }

    /// Free what a deleted scope left behind. A project or Vibe owns a whole
    /// private repository; a worktree owns the roots that are now gone, and
    /// unpinning them lets gc collect their objects.
    pub(crate) async fn free_scope(&self, scope: &ScopeKey) -> Result<(), CheckpointError> {
        let repo_key = match scope.scope_kind {
            ScopeKind::Project => format!("project-{}", scope.scope_id),
            ScopeKind::Vibe => format!("vibe-{}", scope.scope_id),
            ScopeKind::Worktree => return self.drop_missing_roots().await,
        };
        remove_dir(&self.0.dir.join(repo_key)).await
    }

    async fn drop_missing_roots(&self) -> Result<(), CheckpointError> {
        let Ok(mut repos) = tokio::fs::read_dir(&self.0.dir).await else {
            return Ok(());
        };
        while let Some(repo) = repos.next_entry().await? {
            let repo_key = repo.file_name().to_string_lossy().into_owned();
            let Ok(mut roots) = tokio::fs::read_dir(repo.path().join("roots")).await else {
                continue;
            };
            while let Some(state) = roots.next_entry().await? {
                let Ok(root) = tokio::fs::read(state.path().join("path")).await else {
                    continue;
                };
                if tokio::fs::try_exists(Path::new(OsStr::from_bytes(&root))).await? {
                    continue;
                }
                let hash = state.file_name().to_string_lossy().into_owned();
                let refs = format!("refs/vst-root/{hash}");
                self.repo(&repo_key).await?.delete_refs(&refs).await?;
                remove_dir(&state.path()).await?;
            }
        }
        Ok(())
    }

    /// Run gc on each repository not collected in the last week. A repository
    /// that fails is logged and tried again next time.
    pub async fn gc_if_due(&self) {
        let Ok(mut entries) = tokio::fs::read_dir(&self.0.dir).await else {
            return;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let repo_key = entry.file_name().to_string_lossy().into_owned();
            if let Err(e) = self.gc_one(&repo_key).await {
                tracing::warn!(repo_key, error = %e, "checkpoint gc failed");
            }
        }
    }

    async fn gc_one(&self, repo_key: &str) -> Result<(), CheckpointError> {
        let marker = self.0.dir.join(repo_key).join("gc-at");
        let last = tokio::fs::metadata(&marker)
            .await
            .and_then(|m| m.modified());
        let recent = last.is_ok_and(|at| {
            SystemTime::now()
                .duration_since(at)
                .is_ok_and(|age| age < GC_EVERY)
        });
        if recent || !tokio::fs::try_exists(self.repo_dir(repo_key)).await? {
            return Ok(());
        }
        self.repo(repo_key).await?.gc().await?;
        tokio::fs::write(&marker, b"").await?;
        Ok(())
    }
}

async fn remove_dir(dir: &Path) -> Result<(), CheckpointError> {
    match tokio::fs::remove_dir_all(dir).await {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}
