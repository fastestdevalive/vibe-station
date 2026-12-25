#![forbid(unsafe_code)]

//! File checkpoints: "which files did this agent turn change, and what were they
//! before?" The crate knows folders, turns, paths and bytes; it knows no
//! harness, chat or message.
//!
//! The idea:
//! - Before and after every turn the agent's folder is snapshotted as a git tree
//!   in a **private** bare repository under the vst data dir. The user's `.git`
//!   is only ever read.
//! - The two trees show everything that changed, whoever changed it. To tell the
//!   agent's work from everyone else's, the turn's own tool diffs are replayed on
//!   the old content: if they reproduce the new content, the change is the
//!   agent's alone ("explained").
//! - Reverting walks a file from what is on disk back through the reverted
//!   turns, keeping other people's edits where it can ([`plan`]), and writes the
//!   result only if the disk still looks as it did when planned.
//!
//! Layout: [`repo`] runs git on a private repo, [`snapshot`] turns a folder into
//! a tree, [`replay`] answers "did the agent write this?", and `turns`
//! implements [`vst_types::TurnCheckpoints`] on [`CheckpointService`]. For
//! Revert and Undo: `disk` reads and replaces single user files, [`plan`] says
//! what would change, `apply` changes it, and `cleanup` frees the storage.

mod apply;
mod cleanup;
mod disk;
pub mod plan;
pub mod replay;
pub mod repo;
pub mod snapshot;
mod turns;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use vst_store::StoreHandle;

pub use plan::{FileDiff, Plan, PlannedFile};
pub use repo::CheckpointRepo;
pub use snapshot::Limits;
pub use vst_store::checkpoints::FileWrite;

#[derive(Debug, thiserror::Error)]
pub enum CheckpointError {
    #[error("git is not installed")]
    GitMissing,
    #[error("git {command} failed: {stderr}")]
    Git { command: String, stderr: String },
    #[error("git {0} timed out")]
    TimedOut(String),
    #[error("the folder is too large to snapshot")]
    FolderTooLarge,
    #[error("none of these turns has a checkpoint")]
    NoCheckpoint,
    #[error("the turns were snapshotted in different folders")]
    RootChanged,
    #[error("a file changed since the plan was made; nothing was written")]
    PlanChanged,
    #[error("a file changed while files were being written")]
    ChangedDuringWrite,
    #[error("a path leads outside the agent's folder")]
    OutsideRoot,
    #[error("checkpoint storage failure")]
    Io(#[from] std::io::Error),
    #[error("checkpoint store failure")]
    Store(#[from] vst_store::StoreError),
}

/// Lock a std mutex whose data stays valid even if a holder panicked.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Takes snapshots and records what each turn changed. Cheap to clone.
#[derive(Clone)]
pub struct CheckpointService(Arc<Inner>);

struct Inner {
    store: StoreHandle,
    /// `<vst_home>/checkpoints`.
    dir: PathBuf,
    limits: Limits,
    /// One lock per private repo (creation) and per snapshotted root (index).
    path_locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
    /// Turns between `begin` and `finish`, keyed by (session, turn).
    open: Mutex<HashMap<(String, String), turns::OpenTurn>>,
}

impl std::fmt::Debug for CheckpointService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CheckpointService")
            .field("dir", &self.0.dir)
            .finish_non_exhaustive()
    }
}

impl CheckpointService {
    pub fn new(store: StoreHandle, vst_home: &Path) -> Self {
        Self::with_limits(store, vst_home, Limits::default())
    }

    pub fn with_limits(store: StoreHandle, vst_home: &Path, limits: Limits) -> Self {
        Self(Arc::new(Inner {
            store,
            dir: vst_home.join("checkpoints"),
            limits,
            path_locks: Mutex::default(),
            open: Mutex::default(),
        }))
    }

    /// The private repository of one `repo_key`.
    pub fn repo_dir(&self, repo_key: &str) -> PathBuf {
        self.0.dir.join(repo_key).join("repo.git")
    }

    async fn lock_path(&self, path: &Path) -> tokio::sync::OwnedMutexGuard<()> {
        let mutex = lock(&self.0.path_locks)
            .entry(path.to_path_buf())
            .or_default()
            .clone();
        mutex.lock_owned().await
    }

    async fn repo(&self, repo_key: &str) -> Result<CheckpointRepo, CheckpointError> {
        let dir = self.repo_dir(repo_key);
        let _creating = self.lock_path(&dir).await;
        CheckpointRepo::open(dir).await
    }
}
