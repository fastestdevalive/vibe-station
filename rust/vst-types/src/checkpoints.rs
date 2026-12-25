//! File checkpoints: the shapes shared by the service that takes them
//! (`vst-checkpoints`), the store that keeps them and the chat engine that
//! reports turns. No I/O lives here.
//!
//! A checkpoint pair is the working folder right before and right after one
//! agent turn. [`TurnCheckpoints`] is the whole surface `vst-agents` sees.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::artifacts::{FileEffect, ScopeKey};
use crate::comment_threads::AsyncResult;
use crate::domain::ToolDiff;

/// A git tree object id: one snapshot of a folder.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TreeId(String);

impl TreeId {
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// What to snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckpointScope {
    /// `project-<id>` or `vibe-<id>`; worktrees of a project share objects.
    pub repo_key: String,
    /// The agent's folder: nothing outside it is ever snapshotted.
    pub root: PathBuf,
    /// The session's working directory, `root` or below. A git repository that
    /// starts here (but inside `root`) narrows the snapshot to it.
    pub cwd: PathBuf,
    /// Extra gitignore patterns, anchored at `root`.
    pub excludes: Vec<String>,
}

/// Why a turn has no checkpoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointOff {
    FolderTooLarge,
    GitMissing,
    TimedOut,
    Failed,
    Interrupted,
}

impl CheckpointOff {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FolderTooLarge => "folder_too_large",
            Self::GitMissing => "git_missing",
            Self::TimedOut => "timed_out",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }

    /// Inverse of [`Self::as_str`]; an unknown value reads as `Failed`.
    pub fn parse(s: &str) -> Self {
        match s {
            "folder_too_large" => Self::FolderTooLarge,
            "git_missing" => Self::GitMissing,
            "timed_out" => Self::TimedOut,
            "interrupted" => Self::Interrupted,
            _ => Self::Failed,
        }
    }
}

/// One file in a snapshot: its git mode and blob id.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    pub mode: u32,
    pub blob: String,
}

/// One path that differs between a turn's two snapshots.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnChange {
    /// Root-relative.
    pub path: String,
    /// Set for a rename.
    pub old_path: Option<String>,
    /// `None` = the file did not exist.
    pub before: Option<FileEntry>,
    pub after: Option<FileEntry>,
    /// The agent's own tool diffs account for all of the change.
    pub explained: bool,
}

/// Whether a file can be put back, worst last (a file's verdict is the worst of
/// its turns).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    /// Only the agent changed it.
    Clean,
    /// Others edited it too, on other lines; their edits stay.
    KeepsOthers,
    /// A script or someone else had a hand in the agent's change.
    Unknown,
    /// Putting it back would overwrite someone else's edit.
    Conflict,
    /// Undo only: edited since Revert wrote it.
    Edited,
}

/// What the agent did to a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Modified,
    Created,
    Deleted,
    Renamed,
}

/// Why a file's diff has no text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffOmitted {
    Binary,
    TooLarge,
}

/// The two ids a chat is known by. Both `None` = a fresh chat.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatIds {
    pub acp_session_id: Option<String>,
    pub agent_chat_id: Option<String>,
}

/// Snapshots around agent turns. Injected from the daemon through the agent
/// registry, like `ArtifactSink`. Nothing here ever fails a turn.
pub trait TurnCheckpoints: Send + Sync + 'static {
    /// Snapshot the folder before the prompt is sent.
    fn begin(&self, scope: CheckpointScope, session: String, turn: String) -> AsyncResult<()>;
    /// Note what one tool call did. In memory only; call in call order. `diffs`
    /// are the call's diffs before the 20 KB cap.
    fn record(
        &self,
        session: &str,
        turn: &str,
        cwd: &Path,
        effects: &[FileEffect],
        diffs: &[ToolDiff],
    );
    /// Snapshot after the turn and keep what changed.
    fn finish(&self, session: String, turn: String) -> AsyncResult<()>;
    /// Forget a session that is gone: its snapshots and revert records.
    fn release(&self, _session: String) -> AsyncResult<()> {
        Box::pin(async {})
    }
    /// Free the storage of a deleted worktree, project or Vibe.
    fn release_scope(&self, _scope: ScopeKey) -> AsyncResult<()> {
        Box::pin(async {})
    }
    /// Finished turns, newest first, each with why it has no checkpoint.
    fn turns(&self, session: String) -> AsyncResult<Vec<(String, Option<CheckpointOff>)>>;
}
