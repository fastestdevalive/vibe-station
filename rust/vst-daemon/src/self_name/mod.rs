//! Self-name owner — an agent names its own session (and, when it is the
//! worktree's main agent, the worktree) once via `vst agent name "<title>"`.
//! The prompt section asking for it is `vst-agents/assets/agent-self-name.md`.
//!
//! Single writer: this module validates, cleans the title, dedupes it against
//! siblings, writes the session (and maybe the worktree) in ONE
//! `mutate_project`, then broadcasts `ServerEvent::SessionUpdated` and, when
//! the worktree was renamed, `ServerEvent::WorktreeUpdated`. Routes are thin
//! (`routes.rs`).
//!
//! Guards run INSIDE the mutation closure on the fresh record, so a concurrent
//! user rename cannot be clobbered (no TOCTOU): a `user`/`agent`-named session
//! or a non-agent session aborts the write via a sentinel error, which means a
//! skip writes nothing at all.
//!
//! Ids and booleans only are logged — never the title.

use std::sync::{Arc, Mutex};

use vst_store::{StoreError, StoreHandle};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::self_name::{SelfNameResult, SelfNameSkip};
use vst_types::{ProjectRecord, SessionNameSource, SessionRecord, SessionType};

pub mod routes;

/// Cap on a session/worktree name, in characters.
const MAX_TITLE_CHARS: usize = 60;

/// Sentinel carried by `StoreError::Mutation` when a guard aborts the write
/// (the real reason travels through [`Outcome`], because `StoreError` is not
/// ours to extend). A skip never touches the record.
const SKIP: &str = "__vst_self_name_skip__";

/// Owner failure; `routes.rs` maps each variant to its status and code.
#[derive(Debug)]
pub enum SelfNameError {
    /// Unknown session id, or a global draft (which has no project).
    NotFound,
    /// The session is not an agent (`SessionType::Terminal`).
    NotAgent,
    /// The title was empty after cleaning.
    EmptyName,
    /// Store failure.
    Internal(String),
}

/// Cheap clonable handle to the self-name owner.
#[derive(Clone)]
pub struct SelfNameHandle {
    store: StoreHandle,
    broadcaster: Broadcaster,
}

/// What the mutation closure decided, read back after `mutate_project`.
enum Outcome {
    NotFound,
    NotAgent,
    Skip(SelfNameSkip, Option<String>),
    Applied {
        name: String,
        worktree_name: Option<String>,
    },
}

/// Where a session lives inside a project.
#[derive(Clone, Copy)]
enum Located {
    Worktree(usize, usize),
    Direct(usize),
}

impl SelfNameHandle {
    #[must_use]
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        Self { store, broadcaster }
    }

    /// Name `session_id` after `raw`. Idempotent and never clobbers an explicit
    /// name: a `user`/`agent`-named session returns `applied: false` with the
    /// current name.
    ///
    /// # Errors
    ///
    /// `NotFound` (unknown id / a global draft), `NotAgent` (a terminal
    /// session), `EmptyName` (nothing left after cleaning), `Internal` (store
    /// failure).
    ///
    /// # Panics
    ///
    /// Never on user input; the outcome mutex is only locked by this module.
    pub async fn self_name(
        &self,
        session_id: &str,
        raw: &str,
    ) -> Result<SelfNameResult, SelfNameError> {
        // Only the project id is needed here; every guard runs inside the mutation.
        let (project, _) = self
            .store
            .find_session(session_id)
            .await
            .ok_or(SelfNameError::NotFound)?;
        let title = clean_title(raw).ok_or(SelfNameError::EmptyName)?;

        let outcome: Arc<Mutex<Option<Outcome>>> = Arc::default();
        let out = outcome.clone();
        let session_id_owned = session_id.to_string();
        let result = self
            .store
            .mutate_project(&project.id, move |p| {
                apply_locked(p, &session_id_owned, &title, &out)
            })
            .await;

        match result {
            Ok(updated) => {
                let Some(Outcome::Applied {
                    name,
                    worktree_name,
                }) = outcome.lock().unwrap().take()
                else {
                    return Err(SelfNameError::Internal(
                        "self-name wrote without recording an outcome".into(),
                    ));
                };
                self.broadcast_applied(session_id, &updated, &name, worktree_name.as_deref());
                tracing::info!(
                    session_id = %session_id,
                    applied = true,
                    worktree_renamed = worktree_name.is_some(),
                    "self-name"
                );
                Ok(SelfNameResult {
                    ok: true,
                    applied: true,
                    name: Some(name),
                    worktree_name,
                    reason: None,
                })
            }
            Err(StoreError::Mutation(m)) if m == SKIP => match outcome.lock().unwrap().take() {
                Some(Outcome::NotAgent) => Err(SelfNameError::NotAgent),
                Some(Outcome::Skip(reason, name)) => {
                    tracing::info!(session_id = %session_id, applied = false, "self-name");
                    Ok(SelfNameResult {
                        ok: true,
                        applied: false,
                        name,
                        worktree_name: None,
                        reason: Some(reason),
                    })
                }
                Some(Outcome::NotFound) => Err(SelfNameError::NotFound),
                _ => Err(SelfNameError::Internal(
                    "self-name skipped without recording a reason".into(),
                )),
            },
            Err(StoreError::NotFound(_)) => Err(SelfNameError::NotFound),
            Err(e) => Err(SelfNameError::Internal(e.to_string())),
        }
    }

    /// The two broadcasts for an applied rename: `SessionUpdated` always, and
    /// `WorktreeUpdated` only when the worktree was renamed by this call.
    fn broadcast_applied(
        &self,
        session_id: &str,
        updated: &ProjectRecord,
        name: &str,
        worktree_name: Option<&str>,
    ) {
        self.broadcaster.send(ServerEvent::session_renamed(
            session_id,
            Some(name.to_string()),
        ));

        if worktree_name.is_none() {
            return;
        }
        let Some(wt) = updated
            .worktrees
            .iter()
            .find(|w| w.sessions.iter().any(|s| s.id == session_id))
        else {
            return;
        };
        let map = serde_json::to_value(vst_routes::worktrees::serialize_worktree(&updated.id, wt))
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        self.broadcaster
            .send(ServerEvent::WorktreeUpdated { worktree: map });
    }
}

/// The mutation body, run INSIDE `mutate_project` so every guard sees the fresh
/// record (no TOCTOU vs a concurrent user rename). A guard aborts the write via
/// the [`SKIP`] sentinel and records why in `out`.
fn apply_locked(
    p: &mut ProjectRecord,
    session_id: &str,
    title: &str,
    out: &Mutex<Option<Outcome>>,
) -> Result<ProjectRecord, StoreError> {
    let Some(loc) = locate(p, session_id) else {
        *out.lock().unwrap() = Some(Outcome::NotFound);
        return Err(skip_error());
    };
    let session = locate_session(p, loc);
    if session.r#type != SessionType::Agent {
        *out.lock().unwrap() = Some(Outcome::NotAgent);
        return Err(skip_error());
    }
    match session.name_source {
        Some(SessionNameSource::User) => {
            let name = session.name.clone();
            *out.lock().unwrap() = Some(Outcome::Skip(SelfNameSkip::UserNamed, name));
            return Err(skip_error());
        }
        Some(SessionNameSource::Agent) => {
            let name = session.name.clone();
            *out.lock().unwrap() = Some(Outcome::Skip(SelfNameSkip::AlreadyNamed, name));
            return Err(skip_error());
        }
        _ => {}
    }

    let siblings = sibling_names(p, loc, session_id);
    let before = session.name.clone();
    // The worktree is "still auto-named" when its name is absent or still
    // equals the main session's pre-rename name: both come from the same prompt
    // slug at create, so a user worktree rename makes them differ and it is
    // left untouched. Derived, so no extra persisted field is needed.
    let rename_worktree = match loc {
        Located::Worktree(i, _) => {
            let w = &p.worktrees[i];
            session.is_main && (w.name.is_none() || w.name == before)
        }
        Located::Direct(_) => false,
    };

    let new_name = dedupe(title, &siblings);
    let mut worktree_name = None;
    match loc {
        Located::Worktree(i, j) => {
            p.worktrees[i].sessions[j].name = Some(new_name.clone());
            p.worktrees[i].sessions[j].name_source = Some(SessionNameSource::Agent);
            if rename_worktree {
                let others: Vec<String> = p
                    .worktrees
                    .iter()
                    .enumerate()
                    .filter(|(k, _)| *k != i)
                    .filter_map(|(_, w)| w.name.clone())
                    .collect();
                let wt_name = dedupe(title, &others);
                p.worktrees[i].name = Some(wt_name.clone());
                worktree_name = Some(wt_name);
            }
        }
        Located::Direct(j) => {
            p.direct_sessions[j].name = Some(new_name.clone());
            p.direct_sessions[j].name_source = Some(SessionNameSource::Agent);
        }
    }

    *out.lock().unwrap() = Some(Outcome::Applied {
        name: new_name,
        worktree_name,
    });
    Ok(p.clone())
}

#[must_use]
fn skip_error() -> StoreError {
    StoreError::Mutation(SKIP.to_string())
}

fn locate(p: &ProjectRecord, id: &str) -> Option<Located> {
    for (i, w) in p.worktrees.iter().enumerate() {
        if let Some(j) = w.sessions.iter().position(|s| s.id == id) {
            return Some(Located::Worktree(i, j));
        }
    }
    p.direct_sessions
        .iter()
        .position(|s| s.id == id)
        .map(Located::Direct)
}

fn locate_session(p: &ProjectRecord, loc: Located) -> &SessionRecord {
    match loc {
        Located::Worktree(i, j) => &p.worktrees[i].sessions[j],
        Located::Direct(j) => &p.direct_sessions[j],
    }
}

/// Names of the other sessions in the same scope (that worktree's sessions, or
/// the project's direct sessions).
fn sibling_names(p: &ProjectRecord, loc: Located, id: &str) -> Vec<String> {
    match loc {
        Located::Worktree(i, _) => p.worktrees[i]
            .sessions
            .iter()
            .filter(|s| s.id != id)
            .filter_map(|s| s.name.clone())
            .collect(),
        Located::Direct(_) => p
            .direct_sessions
            .iter()
            .filter(|s| s.id != id)
            .filter_map(|s| s.name.clone())
            .collect(),
    }
}

/// Clean an agent-supplied title: strip control + bidi/zero-width characters,
/// collapse whitespace, trim, drop one pair of wrapping quotes and trailing
/// `.`/`!`, then cap at [`MAX_TITLE_CHARS`]. `None` when nothing is left.
fn clean_title(raw: &str) -> Option<String> {
    let mut collapsed = String::with_capacity(raw.len());
    let mut pending_space = false;
    for c in raw.chars() {
        // Whitespace FIRST: `\t`/`\n` are also `char::is_control()`, and they
        // must become the collapsed space, not vanish.
        if c.is_whitespace() {
            pending_space = !collapsed.is_empty();
            continue;
        }
        if is_stripped(c) {
            continue;
        }
        if pending_space {
            collapsed.push(' ');
            pending_space = false;
        }
        collapsed.push(c);
    }

    let trimmed = strip_wrapping_quotes(&collapsed);
    let trimmed = trimmed.trim_end_matches(['.', '!']).trim();
    if trimmed.is_empty() {
        return None;
    }

    let capped: String = trimmed.chars().take(MAX_TITLE_CHARS).collect();
    let capped = capped.trim_end();
    if capped.is_empty() {
        None
    } else {
        Some(capped.to_string())
    }
}

/// Control characters plus bidi/zero-width characters that could spoof or
/// corrupt a rendered name.
fn is_stripped(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
        )
}

fn strip_wrapping_quotes(s: &str) -> &str {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return s;
    };
    let Some(last) = chars.next_back() else {
        return s;
    };
    if first == last && matches!(first, '"' | '\'' | '`') {
        let start = first.len_utf8();
        let end = s.len() - last.len_utf8();
        &s[start..end]
    } else {
        s
    }
}

/// `title` if no sibling already uses it (case-insensitively), else the first
/// free `"{title} {n}"` for `n` in `2..=99`, truncated so the result stays
/// within [`MAX_TITLE_CHARS`].
fn dedupe(title: &str, taken: &[String]) -> String {
    let is_taken = |candidate: &str| {
        let lower = candidate.to_lowercase();
        taken.iter().any(|t| t.to_lowercase() == lower)
    };
    if !is_taken(title) {
        return title.to_string();
    }
    let mut fallback = title.to_string();
    for n in 2..=99u32 {
        let suffix = format!(" {n}");
        let base_len = MAX_TITLE_CHARS.saturating_sub(suffix.chars().count());
        let base: String = title.chars().take(base_len).collect();
        let candidate = format!("{}{}", base.trim_end(), suffix);
        if !is_taken(&candidate) {
            return candidate;
        }
        fallback = candidate;
    }
    // Unreachable in practice (98 sibling collisions): keep the last form.
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_title_strips_wrapping_quotes() {
        assert_eq!(
            clean_title("\"Fix draft tab badge\"").as_deref(),
            Some("Fix draft tab badge")
        );
        assert_eq!(
            clean_title("'Fix draft tab badge'").as_deref(),
            Some("Fix draft tab badge")
        );
        assert_eq!(
            clean_title("`Fix draft tab badge`").as_deref(),
            Some("Fix draft tab badge")
        );
        // Only ONE pair, and only when both ends match.
        assert_eq!(clean_title("\"Fix'").as_deref(), Some("\"Fix'"));
    }

    #[test]
    fn clean_title_strips_control_and_bidi() {
        assert_eq!(clean_title("Fix\u{0007} tab").as_deref(), Some("Fix tab"));
        assert_eq!(clean_title("Fix\u{202E} tab").as_deref(), Some("Fix tab"));
        assert_eq!(
            clean_title("Fix\u{200B}\u{FEFF}tab").as_deref(),
            Some("Fixtab")
        );
        assert_eq!(clean_title("\u{0000}\u{001F}").as_deref(), None);
    }

    #[test]
    fn clean_title_collapses_whitespace() {
        assert_eq!(
            clean_title("  Fix   the\t\ttab  ").as_deref(),
            Some("Fix the tab")
        );
        assert_eq!(clean_title("Fix\n\ntab").as_deref(), Some("Fix tab"));
    }

    #[test]
    fn clean_title_trims_trailing_punctuation() {
        assert_eq!(clean_title("Fix tab.").as_deref(), Some("Fix tab"));
        assert_eq!(clean_title("Fix tab!!").as_deref(), Some("Fix tab"));
        assert_eq!(clean_title("Fix tab.!").as_deref(), Some("Fix tab"));
        // Internal punctuation stays.
        assert_eq!(clean_title("Fix v2.1 tab").as_deref(), Some("Fix v2.1 tab"));
    }

    #[test]
    fn clean_title_caps_at_60_chars() {
        let long = "a".repeat(80);
        let out = clean_title(&long).expect("non-empty");
        assert_eq!(out.chars().count(), 60);
        assert_eq!(out, "a".repeat(60));

        // A multi-byte title is capped by character count, not bytes.
        let long = "é".repeat(80);
        let out = clean_title(&long).expect("non-empty");
        assert_eq!(out.chars().count(), 60);
    }

    #[test]
    fn clean_title_empty_after_cleaning_is_none() {
        assert_eq!(clean_title(""), None);
        assert_eq!(clean_title("   "), None);
        assert_eq!(clean_title("\"\""), None);
        assert_eq!(clean_title("!!"), None);
        assert_eq!(clean_title("\u{0007}\u{202E}"), None);
    }

    #[test]
    fn dedupe_returns_base_then_numbered() {
        let taken = vec!["Fix tab".to_string()];
        assert_eq!(dedupe("Other", &taken), "Other");
        assert_eq!(dedupe("Fix tab", &taken), "Fix tab 2");

        let taken = vec!["Fix tab".to_string(), "Fix tab 2".to_string()];
        assert_eq!(dedupe("Fix tab", &taken), "Fix tab 3");
    }

    #[test]
    fn dedupe_is_case_insensitive() {
        let taken = vec!["fix tab".to_string()];
        assert_eq!(dedupe("Fix Tab", &taken), "Fix Tab 2");
    }

    #[test]
    fn dedupe_keeps_result_within_cap() {
        let base = "a".repeat(60);
        let taken = vec![base.clone()];
        let out = dedupe(&base, &taken);
        assert_eq!(out.chars().count(), 60);
        assert_eq!(out, format!("{} 2", "a".repeat(58)));
    }
}
