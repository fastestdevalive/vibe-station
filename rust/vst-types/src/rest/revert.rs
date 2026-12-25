//! Fork, Revert and Undo: `POST /sessions/:id/fork`, `.../revert`,
//! `.../revert/undo` and their previews and diffs.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::checkpoints::{ChangeKind, DiffOmitted, Verdict};
use crate::domain::{Attachment, ChatMemory, ForkInclude, Mention};

use super::shared::Session;

/// `POST /sessions/:id/fork`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkBody {
    pub turn_id: String,
    pub include: ForkInclude,
}

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkResult {
    pub session: Session,
    /// The message left out of the fork, for its composer (`include: before`).
    pub message: Option<ReturnedMessage>,
    pub memory: ChatMemory,
}

/// A user message handed back to the composer, in wire form.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnedMessage {
    pub text: String,
    pub mentions: Vec<Mention>,
    pub attachments: Vec<Attachment>,
}

// Message text is never logged.
impl std::fmt::Debug for ReturnedMessage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReturnedMessage")
            .field("text_len", &self.text.len())
            .field("attachments", &self.attachments.len())
            .finish_non_exhaustive()
    }
}

/// `GET /sessions/:id/revert/preview?turnId=`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertPreview {
    pub turn_id: String,
    pub message_text: String,
    pub messages_removed: u32,
    pub memory: ChatMemory,
    pub files: Vec<RevertFile>,
}

// Message text is never logged.
impl std::fmt::Debug for RevertPreview {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RevertPreview")
            .field("turn_id", &self.turn_id)
            .field("files", &self.files.len())
            .finish_non_exhaustive()
    }
}

/// One row of the Revert or Undo dialog.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertFile {
    /// Root-relative.
    pub path: String,
    pub old_path: Option<String>,
    /// What the agent did.
    pub change: ChangeKind,
    /// Undo uses only `clean` and `edited`.
    pub verdict: Verdict,
    pub additions: u32,
    pub deletions: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
}

/// One file now (`oldText`) and after applying its row (`newText`).
#[skip_serializing_none]
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertDiff {
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub omitted: Option<DiffOmitted>,
}

// File bodies are never logged.
impl std::fmt::Debug for RevertDiff {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RevertDiff")
            .field("omitted", &self.omitted)
            .finish_non_exhaustive()
    }
}

/// A ticked row, with the verdict the user saw.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChoice {
    pub path: String,
    pub verdict: Verdict,
}

/// The composer draft a Revert replaces, in draft form.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftContent {
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
}

// Draft text is never logged.
impl std::fmt::Debug for DraftContent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DraftContent")
            .field("text_len", &self.text.len())
            .field("attachments", &self.attachments.len())
            .finish()
    }
}

/// `POST /sessions/:id/revert`. `files: []` leaves every file as it is.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertBody {
    pub turn_id: String,
    pub files: Vec<FileChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced_draft: Option<DraftContent>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertResult {
    pub revert_id: String,
    pub message: ReturnedMessage,
    /// What actually happened; may differ from the preview.
    pub memory: ChatMemory,
    pub files_reverted: u32,
}

/// `GET /sessions/:id/revert/undo/preview`.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoPreview {
    pub revert_id: String,
    pub messages_restored: u32,
    pub files: Vec<RevertFile>,
    /// The message the Revert put in the composer.
    pub message: ReturnedMessage,
    pub replaced_draft: Option<DraftContent>,
}

/// `POST /sessions/:id/revert/undo`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoBody {
    pub revert_id: String,
    pub files: Vec<FileChoice>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UndoResult {
    pub ok: bool,
}
