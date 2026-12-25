//! The only code that changes the user's files.
//!
//! The order of a Revert is: [`CheckpointService::prepare`] pins every byte
//! involved, the caller records the writes, then [`CheckpointService::write`]
//! makes them. If anything goes wrong after that record,
//! [`CheckpointService::put_back`] returns the files to where they were.

use std::path::{Path, PathBuf};

use vst_store::checkpoints::FileWrite;

use crate::disk::{self, Disk};
use crate::plan::PlannedFile;
use crate::repo::CheckpointRepo;
use crate::snapshot::{blocking, user_git};
use crate::{CheckpointError, CheckpointService};

/// Files in the user's git dir that mean an operation is half way.
const BUSY_MARKERS: &[&str] = &[
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
];

impl CheckpointService {
    /// The writes of the chosen rows, with their old and new bytes pinned under
    /// `revert_id` until the session is released.
    pub async fn prepare(
        &self,
        session: &str,
        repo_key: &str,
        revert_id: &str,
        chosen: &[PlannedFile],
    ) -> Result<Vec<FileWrite>, CheckpointError> {
        let writes: Vec<FileWrite> = chosen.iter().flat_map(|f| f.writes.clone()).collect();
        let repo = self.repo(repo_key).await?;
        let blobs: Vec<(String, &str)> = writes
            .iter()
            .flat_map(|w| w.from.iter().chain(&w.to))
            .enumerate()
            .map(|(i, entry)| (i.to_string(), entry.blob.as_str()))
            .collect();
        let tree = repo.flat_tree(&blobs).await?;
        repo.update_ref(&format!("refs/vst/{session}/revert-{revert_id}"), &tree)
            .await?;
        Ok(writes)
    }

    /// Make the writes. If any file is not as planned, [`CheckpointError::PlanChanged`]
    /// and nothing is touched; a later error leaves some files written.
    pub async fn write(
        &self,
        repo_key: &str,
        root: &Path,
        writes: &[FileWrite],
    ) -> Result<(), CheckpointError> {
        let repo = self.repo(repo_key).await?;
        let mut targets = Vec::new();
        for write in writes {
            targets.push(disk::resolve(root, &write.path).ok_or(CheckpointError::OutsideRoot)?);
        }
        let paths = writes.iter().map(|w| w.path.clone()).collect();
        let now = disk::read(&repo, root, paths).await?;
        if !writes
            .iter()
            .all(|w| now.get(&w.path).is_some_and(|d| d.is(&w.from)))
        {
            return Err(CheckpointError::PlanChanged);
        }
        let mut steps = stage_all(&repo, writes, targets).await?;
        // Deletions first: a rename then never has both names at once.
        steps.sort_by_key(|(_, _, staged)| staged.is_some());
        for (done, (write, target, staged)) in steps.into_iter().enumerate() {
            if !disk::read_one(&repo, root, &write.path)
                .await?
                .is(&write.from)
            {
                return Err(if done == 0 {
                    CheckpointError::PlanChanged
                } else {
                    CheckpointError::ChangedDuringWrite
                });
            }
            match staged {
                Some(staged) => staged.persist(&target).map_err(|e| e.error)?,
                None => tokio::fs::remove_file(&target).await?,
            }
        }
        Ok(())
    }

    /// Return every file that still holds what `writes` put there; a file
    /// edited since is kept. Safe to repeat.
    pub async fn put_back(
        &self,
        repo_key: &str,
        root: &Path,
        writes: &[FileWrite],
    ) -> Result<(), CheckpointError> {
        let repo = self.repo(repo_key).await?;
        let paths = writes.iter().map(|w| w.path.clone()).collect();
        let now = disk::read(&repo, root, paths).await?;
        let mut reverse = Vec::new();
        let mut kept = 0usize;
        for write in writes {
            match now.get(&write.path).unwrap_or(&Disk::Blocked) {
                state if state.is(&write.from) => {}
                state if state.is(&write.to) => reverse.push(FileWrite {
                    path: write.path.clone(),
                    from: write.to.clone(),
                    to: write.from.clone(),
                }),
                _ => kept += 1,
            }
        }
        if kept > 0 {
            tracing::warn!(repo_key, kept, "files edited since were not put back");
        }
        self.write(repo_key, root, &reverse).await
    }

    /// Whether the user's repository at `root` is mid-merge, -rebase,
    /// -cherry-pick or -revert.
    pub async fn repo_busy(&self, root: &Path) -> bool {
        let Some(git_dir) = user_git(root, &["rev-parse", "--git-dir"]).await else {
            return false;
        };
        let git_dir = root.join(git_dir);
        BUSY_MARKERS.iter().any(|m| git_dir.join(m).exists())
    }
}

type Step = (FileWrite, PathBuf, Option<tempfile::TempPath>);

/// Every new content in a temporary file beside its target (`None` = delete).
async fn stage_all(
    repo: &CheckpointRepo,
    writes: &[FileWrite],
    targets: Vec<PathBuf>,
) -> Result<Vec<Step>, CheckpointError> {
    let ids: Vec<&str> = writes
        .iter()
        .filter_map(|w| Some(w.to.as_ref()?.blob.as_str()))
        .collect();
    let blobs = repo.read_blobs(&ids).await?;
    let writes = writes.to_vec();
    let steps = blocking(move || {
        writes
            .into_iter()
            .zip(targets)
            .map(|(write, target)| {
                let staged = match &write.to {
                    Some(to) => {
                        // Never write an empty file for bytes we do not have.
                        let bytes = blobs
                            .get(&to.blob)
                            .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))?;
                        Some(disk::stage(&target, to.mode, bytes)?)
                    }
                    None => None,
                };
                Ok((write, target, staged))
            })
            .collect::<std::io::Result<Vec<_>>>()
    })
    .await??;
    Ok(steps)
}
