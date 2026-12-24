//! Pure Space membership rules: covered, absorbed, via-rule, normalization,
//! and `needsYou` rollup.

use std::collections::HashSet;

use vst_store::spaces::SpaceMemberRow;
use vst_types::domain::{session_needs_you, HomeId, SessionRecord};
use vst_types::rest::spaces::{NewSpaceMember, SpaceBaseKind, SpaceMember, SpaceMemberKind};

/// Validated, normalized member input ready for insertion/matching.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NormalizedMember {
    Session {
        session_id: String,
    },
    Worktree {
        worktree_id: String,
    },
    Folder {
        base_kind: SpaceBaseKind,
        base_id: String,
        dir: String,
    },
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum MembershipError {
    #[error("Unsupported space member kind: {0}")]
    UnsupportedKind(String),
    #[error("{0}")]
    Validation(String),
}

/// Normalize and validate a [`NewSpaceMember`].
///
/// - `project` and `vibe` kinds are rejected with `UnsupportedKind`.
/// - `folder` with `dir == ""` and `scopeKind == worktree` normalizes to `Worktree`.
/// - `folder` with `dir == ""` and `scopeKind == project` is rejected with `UnsupportedKind`.
pub fn normalize_new_member(input: &NewSpaceMember) -> Result<NormalizedMember, MembershipError> {
    match input.kind.as_str() {
        "session" => {
            let sid = input
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| MembershipError::Validation("sessionId is required".into()))?;
            Ok(NormalizedMember::Session {
                session_id: sid.to_string(),
            })
        }
        "worktree" => {
            let wid = input
                .base_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    MembershipError::Validation("scopeId is required for worktree member".into())
                })?;
            Ok(NormalizedMember::Worktree {
                worktree_id: wid.to_string(),
            })
        }
        "folder" => {
            let base_kind = input.base_kind.ok_or_else(|| {
                MembershipError::Validation("scopeKind is required for folder member".into())
            })?;
            let base_id = input
                .base_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    MembershipError::Validation("scopeId is required for folder member".into())
                })?;
            let raw_dir = input.dir.as_deref().unwrap_or("").trim();
            let dir = raw_dir.trim_matches('/');
            if dir.is_empty() {
                return match base_kind {
                    SpaceBaseKind::Worktree => Ok(NormalizedMember::Worktree {
                        worktree_id: base_id.to_string(),
                    }),
                    SpaceBaseKind::Project => Err(MembershipError::UnsupportedKind(
                        "folder with empty dir on project scope is not supported".into(),
                    )),
                };
            }
            if dir
                .split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == "..")
            {
                return Err(MembershipError::Validation(format!(
                    "invalid folder dir '{raw_dir}'"
                )));
            }
            Ok(NormalizedMember::Folder {
                base_kind,
                base_id: base_id.to_string(),
                dir: dir.to_string(),
            })
        }
        other => Err(MembershipError::UnsupportedKind(other.to_string())),
    }
}

/// Returns `true` if `session` is covered by a `worktree` or `folder` rule row.
#[must_use]
pub fn is_session_covered_by_row(session: &SessionRecord, row: &SpaceMemberRow) -> bool {
    // Rules bring in agents only; a terminal joins a space by hand.
    if session.r#type != vst_types::domain::SessionType::Agent {
        return false;
    }
    match row.kind.as_str() {
        "worktree" => {
            let Some(wid) = row.base_id.as_deref() else {
                return false;
            };
            session.worktree_id.as_deref() == Some(wid)
        }
        "folder" => {
            let (Some(sk), Some(sid), Some(rule_dir)) = (
                row.base_kind.as_deref(),
                row.base_id.as_deref(),
                row.dir.as_deref(),
            ) else {
                return false;
            };
            let scope_matches = match sk {
                "worktree" => session.worktree_id.as_deref() == Some(sid),
                "project" => {
                    session.worktree_id.is_none()
                        && matches!(&session.home, HomeId::Project(pid) if pid == sid)
                }
                _ => false,
            };
            if !scope_matches {
                return false;
            }
            dir_matches_prefix(&session.dir, rule_dir)
        }
        _ => false,
    }
}

/// Returns `true` if `session_dir` is `rule_dir` or a descendant subfolder of `rule_dir`.
#[must_use]
pub fn dir_matches_prefix(session_dir: &str, rule_dir: &str) -> bool {
    if rule_dir.is_empty() {
        return true;
    }
    session_dir == rule_dir
        || (session_dir.len() > rule_dir.len()
            && session_dir.starts_with(rule_dir)
            && session_dir.as_bytes()[rule_dir.len()] == b'/')
}

/// Returns the first `worktree` or `folder` rule in `rows` that covers `session`.
#[must_use]
pub fn covering_rule_for_session<'a>(
    session: &SessionRecord,
    rows: &'a [SpaceMemberRow],
) -> Option<&'a SpaceMemberRow> {
    rows.iter().find(|r| is_session_covered_by_row(session, r))
}

/// Returns `true` if `session` is covered by at least one `worktree` or `folder` rule in `rows`.
#[must_use]
pub fn is_session_covered_by_rules(session: &SessionRecord, rows: &[SpaceMemberRow]) -> bool {
    covering_rule_for_session(session, rows).is_some()
}

/// Returns `true` if `candidate` is already present in `rows` or covered by an existing rule.
#[must_use]
pub fn is_already_covered(
    candidate: &NormalizedMember,
    rows: &[SpaceMemberRow],
    sessions: &[SessionRecord],
) -> bool {
    match candidate {
        NormalizedMember::Session { session_id } => {
            if rows
                .iter()
                .any(|r| r.kind == "session" && r.session_id.as_deref() == Some(session_id))
            {
                return true;
            }
            sessions
                .iter()
                .find(|s| s.id == *session_id)
                .is_some_and(|s| is_session_covered_by_rules(s, rows))
        }
        NormalizedMember::Worktree { worktree_id } => rows
            .iter()
            .any(|r| r.kind == "worktree" && r.base_id.as_deref() == Some(worktree_id.as_str())),
        NormalizedMember::Folder {
            base_kind,
            base_id,
            dir,
        } => {
            // Covered if exact folder exists, or parent folder exists, or (for worktree) worktree rule exists.
            if *base_kind == SpaceBaseKind::Worktree
                && rows
                    .iter()
                    .any(|r| r.kind == "worktree" && r.base_id.as_deref() == Some(base_id.as_str()))
            {
                return true;
            }
            rows.iter().any(|r| {
                r.kind == "folder"
                    && r.base_kind.as_deref() == Some(base_kind.as_str())
                    && r.base_id.as_deref() == Some(base_id.as_str())
                    && r.dir
                        .as_deref()
                        .is_some_and(|existing_dir| dir_matches_prefix(dir, existing_dir))
            })
        }
    }
}

/// Find direct session member row IDs in `rows` that are covered by `new_rule`.
#[must_use]
pub fn find_absorbed_member_ids(
    new_rule: &SpaceMemberRow,
    rows: &[SpaceMemberRow],
    sessions: &[SessionRecord],
) -> Vec<String> {
    if new_rule.kind == "session" {
        return Vec::new();
    }
    rows.iter()
        .filter(|r| r.kind == "session")
        .filter(|r| {
            r.session_id.as_deref().is_some_and(|sid| {
                sessions
                    .iter()
                    .find(|s| s.id == sid)
                    .is_some_and(|s| is_session_covered_by_row(s, new_rule))
            })
        })
        .map(|r| r.id.clone())
        .collect()
}

/// Synthesized member id for a session covered only via a rule.
#[must_use]
pub fn via_rule_member_id(space_id: &str, session_id: &str) -> String {
    format!("rule:{space_id}:{session_id}")
}

/// Resolve stored `space_members` rows + live sessions into wire [`SpaceMember`]s
/// and the deduplicated `needsYou` count.
#[must_use]
pub fn resolve_members_and_needs_you(
    space_id: &str,
    rows: &[SpaceMemberRow],
    sessions: &[SessionRecord],
) -> (Vec<SpaceMember>, usize) {
    let active_sessions: Vec<&SessionRecord> = sessions
        .iter()
        .filter(|s| s.superseded_by.is_none() && s.archived_at.is_none())
        .collect();

    let mut out = Vec::with_capacity(rows.len());
    let mut direct_session_ids: HashSet<&str> = HashSet::new();
    let mut included_session_ids: HashSet<&str> = HashSet::new();

    for row in rows {
        let Some(kind) = SpaceMemberKind::parse(&row.kind) else {
            continue;
        };
        let covered = if kind == SpaceMemberKind::Session {
            if let Some(sid) = row.session_id.as_deref() {
                direct_session_ids.insert(sid);
                included_session_ids.insert(sid);
                active_sessions
                    .iter()
                    .find(|s| s.id == sid)
                    .is_some_and(|s| is_session_covered_by_rules(s, rows))
            } else {
                false
            }
        } else {
            false
        };
        out.push(SpaceMember {
            id: row.id.clone(),
            kind,
            session_id: row.session_id.clone(),
            base_kind: row.base_kind.as_deref().and_then(SpaceBaseKind::parse),
            base_id: row.base_id.clone(),
            dir: row.dir.clone(),
            position: row.position,
            added_at: row.added_at.clone(),
            via_rule: (!row.direct).then_some(true),
            covered: covered.then_some(true),
        });
    }

    let mut rule_sessions: Vec<&SessionRecord> = active_sessions
        .iter()
        .copied()
        .filter(|s| !direct_session_ids.contains(s.id.as_str()))
        .filter(|s| is_session_covered_by_rules(s, rows))
        .collect();
    rule_sessions.sort_by(|a, b| {
        a.sort_order
            .partial_cmp(&b.sort_order)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });

    let base_pos = rows.iter().map(|r| r.position).fold(0.0_f64, f64::max);
    for (idx, s) in rule_sessions.into_iter().enumerate() {
        included_session_ids.insert(s.id.as_str());
        let added_at = covering_rule_for_session(s, rows)
            .map(|r| r.added_at.clone())
            .unwrap_or_else(|| s.lifecycle.last_transition_at.clone());
        out.push(SpaceMember {
            id: via_rule_member_id(space_id, &s.id),
            kind: SpaceMemberKind::Session,
            session_id: Some(s.id.clone()),
            base_kind: None,
            base_id: None,
            dir: None,
            position: base_pos + (idx as f64) + 1.0,
            added_at,
            via_rule: Some(true),
            covered: Some(true),
        });
    }

    let needs_you = active_sessions
        .iter()
        .filter(|s| included_session_ids.contains(s.id.as_str()))
        .filter(|s| session_needs_you(s))
        .count();

    (out, needs_you)
}
