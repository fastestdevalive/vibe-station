//! Where a comment points and how it is anchored: line spans and the small enums
//! the comment owner stores. No I/O.

use serde::{Deserialize, Serialize};

// ── Limits ────────────────────────────────────────────────────────────────────

/// Prefix / suffix context, characters.
pub const MAX_AFFIX_CHARS: usize = 160;
// ── Small string enums ────────────────────────────────────────────────────────

/// Declares `as_str` / `parse` / `ALL` for a string enum; the serde spelling is
/// kept equal to `as_str` by a test.
macro_rules! str_enum {
    ($name:ident { $($var:ident => $s:literal),+ $(,)? }) => {
        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$var),+];

            /// The stored / wire spelling.
            pub fn as_str(self) -> &'static str {
                match self { $($name::$var => $s),+ }
            }

            /// Inverse of [`as_str`](Self::as_str); `None` for an unknown value.
            pub fn parse(s: &str) -> Option<Self> {
                match s { $($s => Some($name::$var),)+ _ => None }
            }
        }
    };
}

pub(crate) use str_enum;

/// `repo`: a repo-relative path; `artifact`: an absolute path that is an artifact
/// of the scope (checked by the artifacts read gate).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PathKind {
    Repo,
    Artifact,
}
str_enum!(PathKind { Repo => "repo", Artifact => "artifact" });

/// Which diff a `diff` comment was made on. Commit scope is not allowed (R41).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiffScope {
    Local,
    Branch,
}
str_enum!(DiffScope { Local => "local", Branch => "branch" });

/// Which side of a diff a comment is on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiffSide {
    Old,
    New,
}
str_enum!(DiffSide { Old => "old", New => "new" });

/// Anchor axis (independent of the delivery axis).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnchorState {
    Anchored,
    Outdated,
    FileMissing,
    CantCheck,
}
str_enum!(AnchorState { Anchored => "anchored", Outdated => "outdated", FileMissing => "file_missing", CantCheck => "cant_check" });

/// Why a comment is `cant_check`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnchorReason {
    FileTooLarge,
    WatchLimit,
    /// The quoted text is built by the page and is not in its source.
    Generated,
}
str_enum!(AnchorReason { FileTooLarge => "file_too_large", WatchLimit => "watch_limit", Generated => "generated" });

// ── Spans ─────────────────────────────────────────────────────────────────────

/// An inclusive 1-based line span.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineSpan {
    pub start: u32,
    pub end: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn serde_str<T: Serialize>(v: &T) -> String {
        serde_json::to_value(v)
            .unwrap()
            .as_str()
            .unwrap()
            .to_string()
    }

    #[test]
    fn enum_spellings_match_serde() {
        macro_rules! check {
            ($t:ident) => {
                for v in $t::ALL {
                    assert_eq!(serde_str(v), v.as_str());
                    assert_eq!($t::parse(v.as_str()), Some(*v));
                }
            };
        }
        check!(PathKind);
        check!(DiffScope);
        check!(DiffSide);
        check!(AnchorState);
        check!(AnchorReason);
    }
}
