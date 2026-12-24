//! Self-name owner — an agent names its own session once via
//! `vst agent name "<title>"`, and a worktree's main agent names the worktree
//! once via `vst worktree name "<goal>"`. The prompt sections asking for them
//! are `vst-agents/assets/agent-self-name*.md`.
//!
//! The two operations are separate on purpose: a session name says what THIS
//! agent is doing, a worktree name says what the whole branch is for. Naming
//! the session never touches the worktree.
//!
//! Single writer: this module validates, cleans the title, dedupes it against
//! siblings, writes the record in ONE `mutate_project`, then broadcasts
//! `ServerEvent::SessionUpdated` / `ServerEvent::WorktreeUpdated`. Routes are
//! thin (`routes.rs`).
//!
//! Guards run INSIDE the mutation closure on the fresh record, so a concurrent
//! user rename cannot be clobbered (no TOCTOU): a guard aborts the write via a
//! sentinel error, which means a skip writes nothing at all.
//!
//! Ids and booleans only are logged — never the title.

use std::sync::{Arc, Mutex};

use vst_store::{StoreError, StoreHandle};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::self_name::{
    SelfNameResult, SelfNameSkip, WorktreeSelfNameResult, WorktreeSelfNameSkip,
};
use vst_types::{ProjectRecord, SessionNameSource, SessionRecord, SessionType, WorktreeNameState};

pub mod routes;

/// Cap on a session/worktree name, in characters.
const MAX_TITLE_CHARS: usize = 60;

/// Sentinel carried by `StoreError::Mutation` when a guard aborts the write
/// (the real reason travels through the outcome slot, because `StoreError` is
/// not ours to extend). A skip never touches the record.
const SKIP: &str = "__vst_self_name_skip__";

/// Owner failure; `routes.rs` maps each variant to its status and code.
#[derive(Debug)]
pub enum SelfNameError {
    /// Unknown session/worktree id, or a global draft (which has no project).
    NotFound,
    /// The (calling) session is not an agent (`SessionType::Terminal`).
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

/// What a mutation closure decided, read back after `mutate_project`.
enum Outcome<S> {
    NotFound,
    NotAgent,
    Skip(S, Option<String>),
    Applied(String),
}

type OutcomeSlot<S> = Arc<Mutex<Option<Outcome<S>>>>;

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

    /// Name `session_id` after `raw`. Renames the session ONLY. Idempotent
    /// and never clobbers an explicit name: a `user`/`agent`-named session
    /// returns `applied: false` with the current name.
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
        let (home, _) = self
            .store
            .find_session(session_id)
            .await
            .ok_or(SelfNameError::NotFound)?;
        let project = home.into_project().ok_or(SelfNameError::NotFound)?;
        let title = clean_title(raw).ok_or(SelfNameError::EmptyName)?;

        let outcome: OutcomeSlot<SelfNameSkip> = Arc::default();
        let out = outcome.clone();
        let sid = session_id.to_string();
        let result = self
            .store
            .mutate_project(&project.id, move |p| {
                apply_session_locked(p, &sid, &title, &out)
            })
            .await;

        match resolve(result, &outcome)? {
            Resolved::Applied(name, _) => {
                self.broadcaster
                    .send(ServerEvent::session_renamed(session_id, Some(name.clone())));
                tracing::info!(session_id = %session_id, applied = true, "self-name");
                Ok(SelfNameResult {
                    ok: true,
                    applied: true,
                    name: Some(name),
                    reason: None,
                })
            }
            Resolved::Skipped(reason, name) => {
                tracing::info!(session_id = %session_id, applied = false, "self-name");
                Ok(SelfNameResult {
                    ok: true,
                    applied: false,
                    name,
                    reason: Some(reason),
                })
            }
        }
    }

    /// Name worktree `worktree_id` after `raw`, on behalf of `session_id`.
    /// Applies only when the caller is that worktree's main agent session and
    /// the worktree is still auto-named ([`vst_types::WorktreeRecord::name_state`]);
    /// otherwise returns `applied: false` with the reason and current name.
    ///
    /// # Errors
    ///
    /// `NotFound` (unknown session, or no such worktree in its project),
    /// `NotAgent` (the caller is a terminal session), `EmptyName`, `Internal`.
    ///
    /// # Panics
    ///
    /// Never on user input; the outcome mutex is only locked by this module.
    pub async fn self_name_worktree(
        &self,
        worktree_id: &str,
        session_id: &str,
        raw: &str,
    ) -> Result<WorktreeSelfNameResult, SelfNameError> {
        // The caller's project is the only one the worktree may belong to.
        let (home, _) = self
            .store
            .find_session(session_id)
            .await
            .ok_or(SelfNameError::NotFound)?;
        let project = home.into_project().ok_or(SelfNameError::NotFound)?;
        let title = clean_title(raw).ok_or(SelfNameError::EmptyName)?;

        let outcome: OutcomeSlot<WorktreeSelfNameSkip> = Arc::default();
        let out = outcome.clone();
        let wid = worktree_id.to_string();
        let sid = session_id.to_string();
        let result = self
            .store
            .mutate_project(&project.id, move |p| {
                apply_worktree_locked(p, &wid, &sid, &title, &out)
            })
            .await;

        match resolve(result, &outcome)? {
            Resolved::Applied(name, updated) => {
                if let Some(wt) = updated.worktrees.iter().find(|w| w.id == worktree_id) {
                    let map = serde_json::to_value(
                        vst_routes::worktrees::serialize_worktree_with_store(
                            &self.store,
                            &updated.id,
                            wt,
                        )
                        .await,
                    )
                    .ok()
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                    self.broadcaster
                        .send(ServerEvent::WorktreeUpdated { worktree: map });
                }
                tracing::info!(
                    worktree_id = %worktree_id,
                    session_id = %session_id,
                    applied = true,
                    "worktree self-name"
                );
                Ok(WorktreeSelfNameResult {
                    ok: true,
                    applied: true,
                    name: Some(name),
                    reason: None,
                })
            }
            Resolved::Skipped(reason, name) => {
                tracing::info!(
                    worktree_id = %worktree_id,
                    session_id = %session_id,
                    applied = false,
                    "worktree self-name"
                );
                Ok(WorktreeSelfNameResult {
                    ok: true,
                    applied: false,
                    name,
                    reason: Some(reason),
                })
            }
        }
    }
}

/// A `mutate_project` result joined with the closure's recorded outcome.
enum Resolved<S> {
    Applied(String, Box<ProjectRecord>),
    Skipped(S, Option<String>),
}

fn resolve<S>(
    result: Result<ProjectRecord, StoreError>,
    outcome: &OutcomeSlot<S>,
) -> Result<Resolved<S>, SelfNameError> {
    let recorded = outcome.lock().unwrap().take();
    match result {
        Ok(updated) => match recorded {
            Some(Outcome::Applied(name)) => Ok(Resolved::Applied(name, Box::new(updated))),
            _ => Err(SelfNameError::Internal(
                "self-name wrote without recording an outcome".into(),
            )),
        },
        Err(StoreError::Mutation(m)) if m == SKIP => match recorded {
            Some(Outcome::Skip(reason, name)) => Ok(Resolved::Skipped(reason, name)),
            Some(Outcome::NotAgent) => Err(SelfNameError::NotAgent),
            Some(Outcome::NotFound) => Err(SelfNameError::NotFound),
            _ => Err(SelfNameError::Internal(
                "self-name skipped without recording a reason".into(),
            )),
        },
        Err(StoreError::NotFound(_)) => Err(SelfNameError::NotFound),
        Err(e) => Err(SelfNameError::Internal(e.to_string())),
    }
}

/// Record `o` and abort the mutation (writes nothing).
fn abort<S>(out: &Mutex<Option<Outcome<S>>>, o: Outcome<S>) -> Result<ProjectRecord, StoreError> {
    *out.lock().unwrap() = Some(o);
    Err(StoreError::Mutation(SKIP.to_string()))
}

/// The session mutation body, run INSIDE `mutate_project` so every guard sees
/// the fresh record. Renames the session only.
fn apply_session_locked(
    p: &mut ProjectRecord,
    session_id: &str,
    title: &str,
    out: &Mutex<Option<Outcome<SelfNameSkip>>>,
) -> Result<ProjectRecord, StoreError> {
    let Some(loc) = locate(p, session_id) else {
        return abort(out, Outcome::NotFound);
    };
    let session = locate_session(p, loc);
    if session.r#type != SessionType::Agent {
        return abort(out, Outcome::NotAgent);
    }
    match session.name_source {
        Some(SessionNameSource::User) => {
            let name = session.name.clone();
            return abort(out, Outcome::Skip(SelfNameSkip::UserNamed, name));
        }
        Some(SessionNameSource::Agent) => {
            let name = session.name.clone();
            return abort(out, Outcome::Skip(SelfNameSkip::AlreadyNamed, name));
        }
        _ => {}
    }

    // A worktree saved before `nameSource` existed derives its state from the
    // main session's name. Renaming that session would flip the derivation to
    // `UserNamed` and block the `vst worktree name` that follows, so freeze
    // the derived state first, in the same write.
    if let Located::Worktree(i, j) = loc {
        let w = &mut p.worktrees[i];
        if w.sessions[j].is_main && w.name_source.is_none() {
            w.name_source = Some(match w.name_state() {
                WorktreeNameState::Auto => SessionNameSource::Auto,
                WorktreeNameState::UserNamed => SessionNameSource::User,
                WorktreeNameState::AgentNamed => SessionNameSource::Agent,
            });
        }
    }

    let new_name = dedupe(title, &sibling_names(p, loc, session_id));
    let session = match loc {
        Located::Worktree(i, j) => &mut p.worktrees[i].sessions[j],
        Located::Direct(j) => &mut p.direct_sessions[j],
    };
    session.name = Some(new_name.clone());
    session.name_source = Some(SessionNameSource::Agent);

    *out.lock().unwrap() = Some(Outcome::Applied(new_name));
    Ok(p.clone())
}

/// The worktree mutation body, run INSIDE `mutate_project`. Guards, in order:
/// worktree exists (404) → caller is one of its sessions (else 200
/// `not_main`; a caller elsewhere is never type-checked) → caller is an agent
/// (400 `not_agent`) → caller is main (200 `not_main`) → the worktree is still
/// auto-named (200 `user_named` / `already_named`).
fn apply_worktree_locked(
    p: &mut ProjectRecord,
    worktree_id: &str,
    session_id: &str,
    title: &str,
    out: &Mutex<Option<Outcome<WorktreeSelfNameSkip>>>,
) -> Result<ProjectRecord, StoreError> {
    let Some(i) = p.worktrees.iter().position(|w| w.id == worktree_id) else {
        return abort(out, Outcome::NotFound);
    };
    let wt = &p.worktrees[i];
    let current = wt.name.clone();
    let Some(caller) = wt.sessions.iter().find(|s| s.id == session_id) else {
        // The caller lives elsewhere (another worktree or a direct session).
        return abort(out, Outcome::Skip(WorktreeSelfNameSkip::NotMain, current));
    };
    if caller.r#type != SessionType::Agent {
        return abort(out, Outcome::NotAgent);
    }
    if !caller.is_main {
        return abort(out, Outcome::Skip(WorktreeSelfNameSkip::NotMain, current));
    }
    match wt.name_state() {
        WorktreeNameState::UserNamed => {
            return abort(out, Outcome::Skip(WorktreeSelfNameSkip::UserNamed, current));
        }
        WorktreeNameState::AgentNamed => {
            return abort(
                out,
                Outcome::Skip(WorktreeSelfNameSkip::AlreadyNamed, current),
            );
        }
        WorktreeNameState::Auto => {}
    }

    let others: Vec<String> = p
        .worktrees
        .iter()
        .enumerate()
        .filter(|(k, _)| *k != i)
        .filter_map(|(_, w)| w.name.clone())
        .collect();
    let new_name = dedupe(title, &others);
    p.worktrees[i].name = Some(new_name.clone());
    p.worktrees[i].name_source = Some(SessionNameSource::Agent);

    *out.lock().unwrap() = Some(Outcome::Applied(new_name));
    Ok(p.clone())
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

/// Names of the other live sessions in the same scope (that worktree's
/// sessions, or the project's direct sessions). Archived rows are skipped: a
/// reset keeps its predecessor archived in the list, and counting it would
/// turn each replacement main agent's "Main" into "Main 2", "Main 3", ...
fn sibling_names(p: &ProjectRecord, loc: Located, id: &str) -> Vec<String> {
    let sessions = match loc {
        Located::Worktree(i, _) => &p.worktrees[i].sessions,
        Located::Direct(_) => &p.direct_sessions,
    };
    sessions
        .iter()
        .filter(|s| s.id != id && s.archived_at.is_none())
        .filter_map(|s| s.name.clone())
        .collect()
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
