//! Read-only: the `review` record that transcripts written before comment
//! threads carry, also read by the one-time comment import. Nothing writes it.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::comment_anchor::{
    str_enum, AnchorReason, AnchorState, DiffScope, DiffSide, LineSpan, PathKind,
};

/// Where a comment was made (the re-anchor corpus).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CommentSurface {
    #[serde(rename = "diff")]
    Diff,
    #[serde(rename = "file")]
    File,
    #[serde(rename = "markdown")]
    Markdown,
    #[serde(rename = "html-source")]
    HtmlSource,
}
str_enum!(CommentSurface { Diff => "diff", File => "file", Markdown => "markdown", HtmlSource => "html-source" });

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// One comment of a `review` record (written before comment threads).
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCommentSnapshot {
    pub id: String,
    pub pin: u32,
    pub path: String,
    pub path_kind: PathKind,
    pub surface: CommentSurface,
    pub diff_scope: Option<DiffScope>,
    pub side: Option<DiffSide>,
    pub lines: Option<LineSpan>,
    pub quote: String,
    pub text: String,
    pub anchor: AnchorState,
    pub anchor_reason: Option<AnchorReason>,
    pub base_sha: Option<String>,
    pub old_start: Option<u32>,
    pub old_end: Option<u32>,
    pub new_start: Option<u32>,
    pub new_end: Option<u32>,
    pub line_start: Option<u32>,
    pub line_end: Option<u32>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub prefix: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub suffix: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub occurrence: u32,
    pub moved_from: Option<String>,
    pub created_at: Option<String>,
}

/// The comments of an old turn: the user row's `review` field.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecord {
    /// Branch name (or project name for direct sessions): the message header.
    pub name: String,
    pub comments: Vec<ReviewCommentSnapshot>,
}

#[cfg(test)]
mod spelling_tests {
    use super::*;

    #[test]
    fn enum_spellings_match_serde() {
        for v in CommentSurface::ALL {
            assert_eq!(serde_json::to_value(v).unwrap(), v.as_str());
            assert_eq!(CommentSurface::parse(v.as_str()), Some(*v));
        }
        assert_eq!(CommentSurface::parse("nope"), None);
    }
}
