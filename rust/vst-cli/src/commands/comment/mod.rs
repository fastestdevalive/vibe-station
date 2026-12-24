//! `vst comment list|show|reply|resolve` — an agent reads the comment threads
//! left for it and answers them.
//!
//! Every path is root-relative (`/worktrees/:id/comment-threads`,
//! `/comment-threads/:id`);
//! `client::api_path` adds `/api`. The scope comes from `--worktree` /
//! `--project`, defaulting to `$VST_WORKTREE` then `$VST_PROJECT` (the same
//! resolution as `vst artifact`). Comment bodies go to stdout only; nothing here
//! logs them.

pub mod answer;
pub mod list;
pub mod show;

use vst_types::{CommentTarget, CommentThread};

use crate::commands::artifact::{exit_code_for as artifact_exit_code, resolve_scope};

/// Parsed flags plus positionals.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CommentFlags {
    pub worktree: Option<String>,
    pub project: Option<String>,
    pub json: bool,
    pub all: bool,
    /// `resolve --note`.
    pub note: Option<String>,
    pub positional: Vec<String>,
}

pub fn parse_flags(args: &[String]) -> Result<CommentFlags, String> {
    let mut f = CommentFlags::default();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--worktree" => {
                f.worktree = Some(iter.next().cloned().ok_or("--worktree needs a value")?)
            }
            s if s.starts_with("--worktree=") => {
                f.worktree = Some(s["--worktree=".len()..].to_string())
            }
            "--project" => f.project = Some(iter.next().cloned().ok_or("--project needs a value")?),
            s if s.starts_with("--project=") => {
                f.project = Some(s["--project=".len()..].to_string())
            }
            "--json" => f.json = true,
            "--all" => f.all = true,
            "--note" => f.note = Some(iter.next().cloned().ok_or("--note needs a value")?),
            s if s.starts_with("--note=") => f.note = Some(s["--note=".len()..].to_string()),
            // Everything after `--` is text, even when it starts with a dash.
            "--" => f.positional.extend(iter.by_ref().cloned()),
            other if other.starts_with('-') => return Err(format!("Unknown option: {other}")),
            other => f.positional.push(other.to_string()),
        }
    }
    Ok(f)
}

/// The threads collection path of the resolved scope.
pub fn comments_path(worktree: Option<String>, project: Option<String>) -> Result<String, String> {
    let scope = resolve_scope(worktree, project)?;
    Ok(format!("/{}/{}/comment-threads", scope.segment, scope.id))
}

/// Exit code for a failed daemon call: 404 -> 2 (not found), else 1.
pub fn exit_code_for(status: u16) -> i32 {
    artifact_exit_code(status)
}

/// Readable text for a daemon error: the known code's wording, else the
/// daemon's own `message`, else the bare code.
pub fn describe_error_with(code: &str, message: Option<&str>) -> String {
    match (describe_error(code), message) {
        (text, Some(m)) if text == code && !m.is_empty() => m.to_string(),
        (text, _) => text,
    }
}

/// Readable text for a daemon error code.
pub fn describe_error(code: &str) -> String {
    match code {
        "not_found" => "not found".to_string(),
        "agent_only" => "only an agent session can reply (VST_SESSION is not set)".to_string(),
        "wrong_scope" => "that comment belongs to another worktree or project".to_string(),
        "not_sent" => "that comment has not been sent to an agent yet".to_string(),
        "has_draft" => "the user has an unsent reply on that comment; it stays open".to_string(),
        "empty_text" => "the text is empty".to_string(),
        "thread_full" => "the thread is full".to_string(),
        "text_too_long" => "the text is too long (8 KB max)".to_string(),
        other => other.to_string(),
    }
}

/// Where a thread is now: its key, plus `:L12` / `:L12-14` for text with lines
/// (the re-anchored lines win over the ones it was made on).
pub fn place_label(thread: &CommentThread) -> String {
    let lines = thread
        .anchor
        .as_ref()
        .and_then(|a| a.lines)
        .or(match &thread.target {
            CommentTarget::Text(t) => t.lines,
            _ => None,
        });
    match lines {
        Some(l) if l.start == l.end => format!("{}:L{}", thread.key, l.start),
        Some(l) => format!("{}:L{}-{}", thread.key, l.start, l.end),
        None => thread.key.clone(),
    }
}

/// The anchor state word, or `-` for a target that is never re-anchored.
pub fn anchor_label(thread: &CommentThread) -> &'static str {
    thread.anchor.as_ref().map_or("-", |a| a.state.as_str())
}

/// The quote the thread is about, if any.
pub fn quote_of(target: &CommentTarget) -> Option<&str> {
    match target {
        CommentTarget::Text(t) => Some(&t.quote),
        CommentTarget::Page(r) | CommentTarget::Video(r) | CommentTarget::Device(r) => {
            r.quote.as_deref()
        }
        CommentTarget::Unknown => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn flags_parse_both_value_forms() {
        let f = parse_flags(&s(&["--worktree=w", "--all", "--json", "x"])).unwrap();
        assert_eq!(f.worktree.as_deref(), Some("w"));
        assert!(f.all && f.json);
        assert_eq!(f.positional, vec!["x"]);
        assert!(parse_flags(&s(&["--nope"])).is_err());
        assert!(parse_flags(&s(&["--project"])).is_err());
    }
}
