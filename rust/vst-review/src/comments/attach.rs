//! Which agent a new draft is attached to (`docs/COMMENTS.md`,
//! "Which agent"). Pure over a
//! snapshot of the scope's sessions; the store applies the result inside the
//! writing transaction, where an already attached session wins.

use std::collections::HashSet;

use vst_store::comment_attach::AttachPick;
use vst_types::artifacts::{ScopeKey, ScopeKind};
use vst_types::domain::Channel;
use vst_types::{LifecycleState, ProjectRecord, SessionRecord, SessionType};

/// `superseded_by` and `parent_session_id` hops followed at most.
const MAX_HOPS: usize = 32;

/// The sessions of one scope.
#[derive(Clone, Debug, Default)]
pub struct ScopeAgents {
    pub sessions: Vec<SessionRecord>,
    /// The worktree is hidden: nothing in it can receive.
    pub hidden: bool,
}

/// A Rich Chat session. A draft keeps its chosen channel in its draft config; a
/// missing channel otherwise resolves to a terminal (`session_channel`).
pub fn is_rich_chat(s: &SessionRecord) -> bool {
    let drafting = s.lifecycle.state == LifecycleState::Drafting;
    let channel = s.channel.or_else(|| {
        s.draft_config
            .as_ref()
            .filter(|_| drafting)
            .and_then(|d| d.channel)
    });
    channel == Some(Channel::Json)
}

/// Drafts may stay attached to it (a not-yet-started draft session included: a
/// Done or exited chat too, a send resumes it).
pub fn can_receive(s: &SessionRecord) -> bool {
    s.r#type == SessionType::Agent && s.archived_at.is_none() && is_rich_chat(s)
}

fn pickable(s: &SessionRecord) -> bool {
    can_receive(s) && s.lifecycle.state != LifecycleState::Drafting
}

impl ScopeAgents {
    /// The sessions of `scope` as the projects hold them.
    pub fn of(projects: &[ProjectRecord], scope: &ScopeKey) -> Self {
        match scope.scope_kind {
            ScopeKind::Worktree => projects
                .iter()
                .flat_map(|p| &p.worktrees)
                .find(|w| w.id == scope.scope_id)
                .map(|w| ScopeAgents {
                    sessions: w.sessions.clone(),
                    hidden: w.hidden_at.is_some(),
                })
                .unwrap_or_default(),
            ScopeKind::Project => projects
                .iter()
                .find(|p| p.id == scope.scope_id)
                .map(|p| ScopeAgents {
                    sessions: p.direct_sessions.clone(),
                    hidden: false,
                })
                .unwrap_or_default(),
            ScopeKind::Vibe => ScopeAgents::default(),
        }
    }

    fn get(&self, id: &str) -> Option<&SessionRecord> {
        self.sessions.iter().find(|s| s.id == id)
    }

    /// Follow `supersededBy` of a session retired by a reset.
    fn current(&self, id: &str) -> Option<&SessionRecord> {
        let mut s = self.get(id)?;
        for _ in 0..MAX_HOPS {
            match s.superseded_by.as_deref().and_then(|n| self.get(n)) {
                Some(next) if s.archived_at.is_some() => s = next,
                _ => break,
            }
        }
        Some(s)
    }

    /// The maker's top-level agent *within the scope* (a worktree's main agent
    /// may itself have a parent elsewhere).
    fn top_level(&self, id: &str) -> Option<&SessionRecord> {
        let mut s = self.current(id)?;
        for _ in 0..MAX_HOPS {
            match s.parent_session_id.as_deref().and_then(|p| self.current(p)) {
                Some(parent) if parent.id != s.id => s = parent,
                _ => break,
            }
        }
        Some(s)
    }

    /// Every session that drafts may stay attached to.
    pub fn receivable(&self) -> HashSet<String> {
        if self.hidden {
            return HashSet::new();
        }
        self.sessions
            .iter()
            .filter(|s| can_receive(s))
            .map(|s| s.id.clone())
            .collect()
    }

    /// The main agent if it is a live Rich Chat agent, else the first live
    /// top-level one by sort order.
    fn default_agent(&self) -> Option<&SessionRecord> {
        let top = |s: &&SessionRecord| {
            s.parent_session_id
                .as_deref()
                .map_or(true, |p| self.get(p).is_none())
        };
        self.sessions
            .iter()
            .find(|s| s.is_main && pickable(s))
            .or_else(|| {
                self.sessions
                    .iter()
                    .filter(|s| pickable(s) && top(s))
                    .min_by(|a, b| a.sort_order.total_cmp(&b.sort_order))
            })
    }

    /// The session for a new draft made by `maker`, ignoring drafts already
    /// attached. `None` = stay detached.
    pub fn choose(&self, maker: Option<&str>) -> Option<String> {
        if self.hidden {
            return None;
        }
        if let Some(s) = maker.and_then(|m| self.top_level(m)) {
            if s.r#type == SessionType::Agent && !is_rich_chat(s) {
                return None; // a Terminal maker is preselected, never attached
            }
            if pickable(s) {
                return Some(s.id.clone());
            }
        }
        self.default_agent().map(|s| s.id.clone())
    }

    pub fn pick(&self, maker: Option<&str>) -> AttachPick {
        AttachPick {
            receivable: self.receivable(),
            fallback: self.choose(maker),
        }
    }
}

/// Every session that can receive comments, across all scopes.
pub fn all_receivable(projects: &[ProjectRecord]) -> HashSet<String> {
    let mut out = HashSet::new();
    for p in projects {
        let worktrees = p.worktrees.iter().filter(|w| w.hidden_at.is_none());
        out.extend(
            worktrees
                .flat_map(|w| &w.sessions)
                .chain(&p.direct_sessions)
                .filter(|s| can_receive(s))
                .map(|s| s.id.clone()),
        );
    }
    out
}
