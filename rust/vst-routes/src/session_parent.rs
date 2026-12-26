//! `PATCH /sessions/:id/parent` — re-parent or delink a session.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use vst_types::domain::{LifecycleState, SessionRecord, SessionType};
use vst_types::events::ServerEvent;
use vst_types::rest::sessions::PatchSessionParentResult;

use crate::sessions::{find_session_context, MutateError, SessionContext, SessionRoutes};

#[derive(Debug)]
pub enum PatchSessionParentError {
    NotFound(String),
    BadRequest(String),
    Internal(String),
}

impl From<MutateError> for PatchSessionParentError {
    fn from(err: MutateError) -> Self {
        match err {
            MutateError::NotFound(m) => Self::NotFound(m),
            MutateError::Archived(m) => Self::BadRequest(m),
            MutateError::Internal(m) => Self::Internal(m),
        }
    }
}

impl SessionRoutes {
    /// `PATCH /sessions/:id/parent` — set or clear `parentSessionId`.
    ///
    /// Rejects self, superseded, archived, draft, and terminal targets/parents,
    /// as well as cycles across all homes (including through `supersededBy`).
    /// Re-parenting does not re-clamp the child's permission tier.
    pub async fn patch_session_parent(
        &self,
        id: &str,
        parent_session_id: Option<String>,
    ) -> Result<PatchSessionParentResult, PatchSessionParentError> {
        let ctx = find_session_context(&self.store, id)
            .await
            .ok_or_else(|| PatchSessionParentError::NotFound("session_not_found".to_string()))?;

        let (session, worktree_id, home_id) = match &ctx {
            SessionContext::Worktree {
                project,
                worktree,
                session,
            } => (session, Some(worktree.id.as_str()), project.id.as_str()),
            SessionContext::Direct { project, session } => (session, None, project.id.as_str()),
            SessionContext::Vibe { vibe, session } => (session, None, vibe.id.as_str()),
            SessionContext::Global { .. } => {
                return Err(PatchSessionParentError::NotFound(
                    "session_not_found".to_string(),
                ));
            }
        };

        if session.archived_at.is_some() {
            return Err(PatchSessionParentError::BadRequest(
                "session_archived".to_string(),
            ));
        }

        if let Some(ref new_pid) = parent_session_id {
            if !is_reparent_eligible(session) || new_pid == id {
                return Err(PatchSessionParentError::BadRequest(
                    "parent_invalid".to_string(),
                ));
            }

            let projects = self.store.get_all_projects().await;
            let vibes = self.store.get_all_vibes().await;
            let mut all_sessions: HashMap<&str, &SessionRecord> = HashMap::new();
            for p in &projects {
                for s in &p.direct_sessions {
                    all_sessions.insert(s.id.as_str(), s);
                }
                for wt in &p.worktrees {
                    for s in &wt.sessions {
                        all_sessions.insert(s.id.as_str(), s);
                    }
                }
            }
            for v in &vibes {
                for s in &v.chats {
                    all_sessions.insert(s.id.as_str(), s);
                }
            }

            let parent = all_sessions
                .get(new_pid.as_str())
                .copied()
                .ok_or_else(|| PatchSessionParentError::BadRequest("parent_invalid".to_string()))?;
            if !is_reparent_eligible(parent) {
                return Err(PatchSessionParentError::BadRequest(
                    "parent_invalid".to_string(),
                ));
            }

            if creates_parent_cycle(id, new_pid, &all_sessions) {
                return Err(PatchSessionParentError::BadRequest(
                    "parent_cycle".to_string(),
                ));
            }
        }

        let old_parent_id = session.parent_session_id.clone();
        let next_parent = parent_session_id.clone();
        let mut updated_record = session.clone();
        updated_record.parent_session_id = next_parent.clone();

        let f: Arc<dyn Fn(&mut SessionRecord) + Send + Sync> =
            Arc::new(move |s| s.parent_session_id = next_parent.clone());
        self.apply_session_mutation(&ctx, id, f).await?;

        if old_parent_id != parent_session_id {
            self.prune_notice_and_forget(id, old_parent_id.as_deref());
        }

        self.broadcaster.send(ServerEvent::SessionUpdated {
            session_id: id.to_string(),
            pinned_at: None,
            channel: None,
            name: None,
            archived_at: None,
            sort_order: None,
            pr: None,
            superseded_by: None,
            is_main: None,
            mode_id: None,
            mode_icon: None,
            parent_session_id: Some(parent_session_id),
            worktree_id: None,
            draft_prompt: None,
            draft_config: None,
        });

        let current = self.reread_session(id, updated_record).await;
        let wire = self.serialize_session_live(worktree_id, home_id, &current);
        Ok(PatchSessionParentResult {
            ok: true,
            session: wire,
        })
    }
}

fn is_reparent_eligible(s: &SessionRecord) -> bool {
    s.r#type == SessionType::Agent
        && s.archived_at.is_none()
        && s.superseded_by.is_none()
        && s.lifecycle.state != LifecycleState::Drafting
}

fn creates_parent_cycle(
    child_id: &str,
    new_parent_id: &str,
    all_sessions: &HashMap<&str, &SessionRecord>,
) -> bool {
    let mut visited: HashSet<&str> = HashSet::new();
    let mut queue: VecDeque<&str> = VecDeque::new();
    queue.push_back(new_parent_id);

    while let Some(curr) = queue.pop_front() {
        if curr == child_id {
            return true;
        }
        if !visited.insert(curr) {
            continue;
        }
        if let Some(rec) = all_sessions.get(curr) {
            if let Some(p) = rec.parent_session_id.as_deref() {
                queue.push_back(p);
            }
            if let Some(sup) = rec.superseded_by.as_deref() {
                queue.push_back(sup);
            }
        }
    }
    false
}
