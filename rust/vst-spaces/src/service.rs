//! Single-lock Space service: CRUD, `importKey` idempotency, membership
//! mutations, auto-join, `reset_session` id swap, and post-delete cleanup.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::Utc;
use tokio::sync::Mutex;
use uuid::Uuid;
use vst_store::spaces::{SpaceMemberRow, SpaceRow};
use vst_store::StoreHandle;
use vst_types::domain::SessionRecord;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::spaces::{
    AddSpaceMemberResponse, CreateSpaceBody, NewSpaceMember, PatchSpaceBody, Space, SpaceBaseKind,
    SpaceMember, SpaceMemberKind,
};

use crate::membership::{
    find_absorbed_member_ids, is_already_covered, is_session_covered_by_rules,
    normalize_new_member, resolve_members_and_needs_you, MembershipError, NormalizedMember,
};

#[derive(Debug, thiserror::Error)]
pub enum SpaceError {
    #[error("Space or target '{0}' not found")]
    NotFound(String),
    #[error("Unsupported space member kind: {0}")]
    UnsupportedKind(String),
    #[error("Cannot remove a session that is only a member via a worktree or folder rule")]
    MemberViaRule,
    #[error("{0}")]
    Validation(String),
    #[error("layout.version is required")]
    LayoutVersion,
    #[error("Store error: {0}")]
    Store(#[from] vst_store::StoreError),
}

impl From<MembershipError> for SpaceError {
    fn from(e: MembershipError) -> Self {
        match e {
            MembershipError::UnsupportedKind(k) => Self::UnsupportedKind(k),
            MembershipError::Validation(m) => Self::Validation(m),
        }
    }
}

/// Scope of a deleted entity whose space memberships should be purged.
#[derive(Clone, Copy, Debug)]
pub enum DeleteScope<'a> {
    Session {
        session_id: &'a str,
    },
    Worktree {
        worktree_id: &'a str,
        session_ids: &'a [String],
    },
    Project {
        project_id: &'a str,
        worktree_ids: &'a [String],
        session_ids: &'a [String],
    },
    Vibe {
        chat_ids: &'a [String],
    },
}

#[derive(Clone)]
pub struct SpaceService {
    store: StoreHandle,
    broadcaster: Broadcaster,
    lock: Arc<Mutex<()>>,
}

impl SpaceService {
    #[must_use]
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        let lock = store.space_lock();
        Self {
            store,
            broadcaster,
            lock,
        }
    }

    pub async fn list(&self) -> Result<Vec<Space>, SpaceError> {
        let rows = self.store.list_spaces().await?;
        let all_members = self.store.list_all_space_members().await?;
        let sessions = collect_all_sessions(&self.store).await;
        let mut by_space: HashMap<String, Vec<SpaceMemberRow>> = HashMap::new();
        for m in all_members {
            by_space.entry(m.space_id.clone()).or_default().push(m);
        }
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let members_rows = by_space.remove(&row.id).unwrap_or_default();
            let (members, needs_you) =
                resolve_members_and_needs_you(&row.id, &members_rows, &sessions);
            out.push(space_from_row(row, members, needs_you));
        }
        Ok(out)
    }

    pub async fn get(&self, id: &str) -> Result<Option<Space>, SpaceError> {
        let Some(row) = self.store.get_space(id).await? else {
            return Ok(None);
        };
        Ok(Some(self.assemble_space(row).await?))
    }

    /// Create a space, or return the existing one (`created = false`) if `importKey` matches.
    pub async fn create(&self, body: CreateSpaceBody) -> Result<(Space, bool), SpaceError> {
        let name = body.name.trim().to_string();
        if name.is_empty() {
            return Err(SpaceError::Validation("name is required".into()));
        }
        let import_key = body
            .import_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let mut normalized_members = Vec::new();
        if let Some(members) = &body.members {
            for m in members {
                normalized_members.push(normalize_new_member(m)?);
            }
        }

        if let Some(layout) = &body.layout {
            if layout.get("version").is_none() {
                return Err(SpaceError::LayoutVersion);
            }
        }

        let _guard = self.lock.lock().await;
        if let Some(ref key) = import_key {
            if let Some(existing) = self.store.get_space_by_import_key(key).await? {
                return Ok((self.assemble_space(existing).await?, false));
            }
        }

        let now = now_iso();
        let id = format!("sp-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let row = SpaceRow {
            id: id.clone(),
            name,
            icon: body
                .icon
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            pinned_at: None,
            rev: 1,
            import_key,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        self.store.upsert_space(row.clone()).await?;

        let mut existing_rows = Vec::new();
        for (idx, norm) in normalized_members.into_iter().enumerate() {
            let mrow = normalized_to_row(&id, norm, (idx as f64) + 1.0, &now);
            if !existing_rows.iter().any(|r: &SpaceMemberRow| {
                r.kind == mrow.kind
                    && r.session_id == mrow.session_id
                    && r.base_kind == mrow.base_kind
                    && r.base_id == mrow.base_id
                    && r.dir == mrow.dir
            }) {
                self.store.upsert_space_member(mrow.clone()).await?;
                existing_rows.push(mrow);
            }
        }

        if let Some(layout) = body.layout {
            let json_str = serde_json::to_string(&layout)
                .map_err(|e| SpaceError::Validation(format!("Invalid layout json: {e}")))?;
            let _ = self
                .store
                .upsert_layout(vst_store::layouts::LayoutRow {
                    base_kind: "space".to_string(),
                    base_id: id.clone(),
                    dir: String::new(),
                    rev: 1,
                    json: json_str,
                    updated_at: Some(now.clone()),
                })
                .await?;
        }

        let space = self.assemble_space(row).await?;
        self.broadcaster.send(ServerEvent::SpaceUpserted {
            space: space.clone(),
        });
        Ok((space, true))
    }

    pub async fn patch(&self, id: &str, body: PatchSpaceBody) -> Result<Space, SpaceError> {
        let _guard = self.lock.lock().await;
        let mut row = self
            .store
            .get_space(id)
            .await?
            .ok_or_else(|| SpaceError::NotFound(id.to_string()))?;

        if let Some(name) = body.name {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(SpaceError::Validation("name cannot be empty".into()));
            }
            row.name = trimmed.to_string();
        }
        if let Some(icon_opt) = body.icon {
            row.icon = icon_opt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
        }
        row.rev += 1;
        row.updated_at = now_iso();
        self.store.upsert_space(row.clone()).await?;

        let space = self.assemble_space(row).await?;
        self.broadcaster.send(ServerEvent::SpaceUpserted {
            space: space.clone(),
        });
        Ok(space)
    }

    pub async fn delete(&self, id: &str) -> Result<(), SpaceError> {
        let _guard = self.lock.lock().await;
        let deleted = self.store.delete_space(id).await?;
        if !deleted {
            return Err(SpaceError::NotFound(id.to_string()));
        }
        self.broadcaster.send(ServerEvent::SpaceDeleted {
            space_id: id.to_string(),
        });
        Ok(())
    }

    pub async fn set_pinned(&self, id: &str, pinned: bool) -> Result<Option<String>, SpaceError> {
        let _guard = self.lock.lock().await;
        let mut row = self
            .store
            .get_space(id)
            .await?
            .ok_or_else(|| SpaceError::NotFound(id.to_string()))?;
        if row.pinned_at.is_some() == pinned {
            return Ok(row.pinned_at);
        }
        let now = now_iso();
        row.pinned_at = pinned.then(|| now.clone());
        row.rev += 1;
        row.updated_at = now;
        self.store.upsert_space(row.clone()).await?;
        let space = self.assemble_space(row.clone()).await?;
        self.broadcaster.send(ServerEvent::SpaceUpserted { space });
        Ok(row.pinned_at)
    }

    /// Re-evaluate derived members and `needsYou` for `id`, emitting
    /// `space:upserted` and `space:members`.
    pub async fn refresh_rollup(&self, id: &str) -> Result<(), SpaceError> {
        let _guard = self.lock.lock().await;
        let Some(row) = self.store.get_space(id).await? else {
            return Ok(());
        };
        let rev = row.rev;
        let space = self.assemble_space(row).await?;
        self.broadcaster.send(ServerEvent::SpaceMembers {
            space_id: id.to_string(),
            rev,
            members: space.members.clone(),
        });
        self.broadcaster.send(ServerEvent::SpaceUpserted { space });
        Ok(())
    }

    pub async fn add_member(
        &self,
        space_id: &str,
        input: NewSpaceMember,
    ) -> Result<AddSpaceMemberResponse, SpaceError> {
        let norm = normalize_new_member(&input)?;
        let _guard = self.lock.lock().await;
        if self.store.get_space(space_id).await?.is_none() {
            return Err(SpaceError::NotFound(space_id.to_string()));
        }
        self.ensure_target_exists(&norm).await?;

        let sessions = collect_all_sessions(&self.store).await;
        let rows = self.store.list_space_members(space_id).await?;
        let already = is_already_covered(&norm, &rows, &sessions);

        if already {
            match &norm {
                NormalizedMember::Session { session_id } => {
                    // Already a direct row? Pure no-op.
                    if let Some(existing) = rows.iter().find(|r| {
                        r.kind == "session" && r.session_id.as_deref() == Some(session_id)
                    }) {
                        let (resolved, _) =
                            resolve_members_and_needs_you(space_id, &rows, &sessions);
                        let member = resolved
                            .into_iter()
                            .find(|m| m.id == existing.id)
                            .unwrap_or_else(|| row_to_wire_fallback(existing));
                        return Ok(AddSpaceMemberResponse {
                            member,
                            already: Some(true),
                            absorbed: Vec::new(),
                        });
                    }
                    // Covered by a rule, not yet direct: record direct row so it stays if rule is removed.
                    let now = now_iso();
                    let next_pos = rows.iter().map(|r| r.position).fold(0.0_f64, f64::max) + 1.0;
                    let mrow = normalized_to_row(space_id, norm, next_pos, &now);
                    self.store.upsert_space_member(mrow.clone()).await?;
                    let rev = self
                        .store
                        .bump_space_rev(space_id, &now)
                        .await?
                        .unwrap_or(1);
                    let updated_rows = self.store.list_space_members(space_id).await?;
                    let (resolved, _) =
                        resolve_members_and_needs_you(space_id, &updated_rows, &sessions);
                    let member = resolved
                        .iter()
                        .find(|m| m.id == mrow.id)
                        .cloned()
                        .unwrap_or_else(|| row_to_wire_fallback(&mrow));
                    self.broadcaster.send(ServerEvent::SpaceMembers {
                        space_id: space_id.to_string(),
                        rev,
                        members: resolved,
                    });
                    return Ok(AddSpaceMemberResponse {
                        member,
                        already: Some(true),
                        absorbed: Vec::new(),
                    });
                }
                NormalizedMember::Worktree { worktree_id } => {
                    let (resolved, _) = resolve_members_and_needs_you(space_id, &rows, &sessions);
                    let member = resolved
                        .into_iter()
                        .find(|m| {
                            m.kind == SpaceMemberKind::Worktree
                                && m.base_id.as_deref() == Some(worktree_id.as_str())
                        })
                        .ok_or_else(|| SpaceError::NotFound(worktree_id.clone()))?;
                    return Ok(AddSpaceMemberResponse {
                        member,
                        already: Some(true),
                        absorbed: Vec::new(),
                    });
                }
                NormalizedMember::Folder {
                    base_kind,
                    base_id,
                    dir,
                } => {
                    let (resolved, _) = resolve_members_and_needs_you(space_id, &rows, &sessions);
                    let member = resolved
                        .into_iter()
                        .find(|m| {
                            (m.kind == SpaceMemberKind::Folder
                                && m.base_kind == Some(*base_kind)
                                && m.base_id.as_deref() == Some(base_id.as_str())
                                && m.dir
                                    .as_deref()
                                    .is_some_and(|d| crate::membership::dir_matches_prefix(dir, d)))
                                || (*base_kind == SpaceBaseKind::Worktree
                                    && m.kind == SpaceMemberKind::Worktree
                                    && m.base_id.as_deref() == Some(base_id.as_str()))
                        })
                        .ok_or_else(|| SpaceError::NotFound(dir.clone()))?;
                    return Ok(AddSpaceMemberResponse {
                        member,
                        already: Some(true),
                        absorbed: Vec::new(),
                    });
                }
            }
        }

        let now = now_iso();
        let next_pos = rows.iter().map(|r| r.position).fold(0.0_f64, f64::max) + 1.0;
        let mrow = normalized_to_row(space_id, norm, next_pos, &now);
        let absorbed = find_absorbed_member_ids(&mrow, &rows, &sessions);

        self.store.upsert_space_member(mrow.clone()).await?;
        let rev = self
            .store
            .bump_space_rev(space_id, &now)
            .await?
            .unwrap_or(1);
        let updated_rows = self.store.list_space_members(space_id).await?;
        let (resolved, _) = resolve_members_and_needs_you(space_id, &updated_rows, &sessions);
        let member = resolved
            .iter()
            .find(|m| m.id == mrow.id)
            .cloned()
            .unwrap_or_else(|| row_to_wire_fallback(&mrow));
        self.broadcaster.send(ServerEvent::SpaceMembers {
            space_id: space_id.to_string(),
            rev,
            members: resolved,
        });

        Ok(AddSpaceMemberResponse {
            member,
            already: None,
            absorbed,
        })
    }

    pub async fn remove_member(&self, space_id: &str, member_id: &str) -> Result<(), SpaceError> {
        let _guard = self.lock.lock().await;
        if self.store.get_space(space_id).await?.is_none() {
            return Err(SpaceError::NotFound(space_id.to_string()));
        }
        if member_id.starts_with(&format!("rule:{space_id}:")) {
            return Err(SpaceError::MemberViaRule);
        }
        let rows = self.store.list_space_members(space_id).await?;
        let row = rows
            .iter()
            .find(|r| r.id == member_id)
            .ok_or_else(|| SpaceError::NotFound(member_id.to_string()))?;
        if !row.direct {
            return Err(SpaceError::MemberViaRule);
        }
        self.store.delete_space_member(member_id).await?;
        let now = now_iso();
        let rev = self
            .store
            .bump_space_rev(space_id, &now)
            .await?
            .unwrap_or(1);
        let updated_rows = self.store.list_space_members(space_id).await?;
        let sessions = collect_all_sessions(&self.store).await;
        let (resolved, _) = resolve_members_and_needs_you(space_id, &updated_rows, &sessions);
        self.broadcaster.send(ServerEvent::SpaceMembers {
            space_id: space_id.to_string(),
            rev,
            members: resolved,
        });
        Ok(())
    }

    pub async fn reorder_members(
        &self,
        space_id: &str,
        ids: Vec<String>,
    ) -> Result<(), SpaceError> {
        let _guard = self.lock.lock().await;
        if self.store.get_space(space_id).await?.is_none() {
            return Err(SpaceError::NotFound(space_id.to_string()));
        }
        let rows = self.store.list_space_members(space_id).await?;
        let mut seen = HashSet::new();
        let mut positions = Vec::with_capacity(ids.len());
        for id in &ids {
            if !seen.insert(id.as_str()) {
                return Err(SpaceError::Validation(format!(
                    "Duplicate member id '{id}'"
                )));
            }
            let row = rows
                .iter()
                .find(|r| r.id == *id)
                .ok_or_else(|| SpaceError::NotFound(id.clone()))?;
            positions.push(row.position);
        }
        positions.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let updates: Vec<(String, f64)> = ids.into_iter().zip(positions).collect();
        self.store
            .update_space_member_positions(space_id, updates)
            .await?;
        let now = now_iso();
        let rev = self
            .store
            .bump_space_rev(space_id, &now)
            .await?
            .unwrap_or(1);
        let updated_rows = self.store.list_space_members(space_id).await?;
        let sessions = collect_all_sessions(&self.store).await;
        let (resolved, _) = resolve_members_and_needs_you(space_id, &updated_rows, &sessions);
        self.broadcaster.send(ServerEvent::SpaceMembers {
            space_id: space_id.to_string(),
            rev,
            members: resolved,
        });
        Ok(())
    }

    /// Best-effort auto-join of `session_id` into `space_id` on session/worktree/draft create.
    pub async fn join_session(&self, space_id: &str, session_id: &str) {
        let input = NewSpaceMember {
            kind: "session".to_string(),
            session_id: Some(session_id.to_string()),
            base_kind: None,
            base_id: None,
            dir: None,
        };
        if let Err(e) = self.add_member(space_id, input).await {
            tracing::debug!(space_id, session_id, error = %e, "space auto-join skipped");
        }
    }

    /// Auto-join `child_session_id` into every space that `parent_session_id` belongs to
    /// (directly or via rule), unless already covered by a rule in that space.
    pub async fn join_parent_spaces(&self, parent_session_id: &str, child_session_id: &str) {
        let _guard = self.lock.lock().await;
        let Ok(spaces) = self.store.list_spaces().await else {
            return;
        };
        let Ok(all_members) = self.store.list_all_space_members().await else {
            return;
        };
        let sessions = collect_all_sessions(&self.store).await;
        let Some(parent_session) = sessions.iter().find(|s| s.id == parent_session_id) else {
            return;
        };
        let child_session = sessions.iter().find(|s| s.id == child_session_id);

        let mut by_space: HashMap<String, Vec<SpaceMemberRow>> = HashMap::new();
        for m in all_members {
            by_space.entry(m.space_id.clone()).or_default().push(m);
        }

        let now = now_iso();
        for space in spaces {
            let rows = by_space.remove(&space.id).unwrap_or_default();
            let parent_in_space = rows
                .iter()
                .any(|r| r.kind == "session" && r.session_id.as_deref() == Some(parent_session_id))
                || is_session_covered_by_rules(parent_session, &rows);
            if !parent_in_space {
                continue;
            }
            let child_already = rows
                .iter()
                .any(|r| r.kind == "session" && r.session_id.as_deref() == Some(child_session_id))
                || child_session.is_some_and(|cs| is_session_covered_by_rules(cs, &rows));
            if child_already {
                continue;
            }
            let next_pos = rows.iter().map(|r| r.position).fold(0.0_f64, f64::max) + 1.0;
            let mrow = normalized_to_row(
                &space.id,
                NormalizedMember::Session {
                    session_id: child_session_id.to_string(),
                },
                next_pos,
                &now,
            );
            if self.store.upsert_space_member(mrow).await.is_err() {
                continue;
            }
            if let Ok(Some(rev)) = self.store.bump_space_rev(&space.id, &now).await {
                if let Ok(updated_rows) = self.store.list_space_members(&space.id).await {
                    let (resolved, _) =
                        resolve_members_and_needs_you(&space.id, &updated_rows, &sessions);
                    self.broadcaster.send(ServerEvent::SpaceMembers {
                        space_id: space.id,
                        rev,
                        members: resolved,
                    });
                }
            }
        }
    }

    /// Swap `old_id` -> `new_id` across all space members on `reset_session`.
    pub async fn swap_session_id(&self, old_id: &str, new_id: &str) {
        let _guard = self.lock.lock().await;
        let now = now_iso();
        let Ok(affected) = self
            .store
            .swap_space_member_session_id(old_id, new_id, &now)
            .await
        else {
            return;
        };
        if affected.is_empty() {
            return;
        }
        let sessions = collect_all_sessions(&self.store).await;
        for (space_id, rev) in affected {
            if let Ok(rows) = self.store.list_space_members(&space_id).await {
                let (resolved, _) = resolve_members_and_needs_you(&space_id, &rows, &sessions);
                self.broadcaster.send(ServerEvent::SpaceMembers {
                    space_id,
                    rev,
                    members: resolved,
                });
            }
        }
    }

    async fn assemble_space(&self, row: SpaceRow) -> Result<Space, SpaceError> {
        let member_rows = self.store.list_space_members(&row.id).await?;
        let sessions = collect_all_sessions(&self.store).await;
        let (members, needs_you) = resolve_members_and_needs_you(&row.id, &member_rows, &sessions);
        Ok(space_from_row(row, members, needs_you))
    }

    async fn ensure_target_exists(&self, norm: &NormalizedMember) -> Result<(), SpaceError> {
        match norm {
            NormalizedMember::Session { session_id } => {
                if self.store.find_session(session_id).await.is_none() {
                    return Err(SpaceError::NotFound(session_id.clone()));
                }
            }
            NormalizedMember::Worktree { worktree_id } => {
                let exists = self
                    .store
                    .get_all_projects()
                    .await
                    .into_iter()
                    .any(|p| p.worktrees.iter().any(|w| w.id == *worktree_id));
                if !exists {
                    return Err(SpaceError::NotFound(worktree_id.clone()));
                }
            }
            NormalizedMember::Folder {
                base_kind, base_id, ..
            } => match base_kind {
                SpaceBaseKind::Project => {
                    if self.store.get_project(base_id).await.is_none() {
                        return Err(SpaceError::NotFound(base_id.clone()));
                    }
                }
                SpaceBaseKind::Worktree => {
                    let exists = self
                        .store
                        .get_all_projects()
                        .await
                        .into_iter()
                        .any(|p| p.worktrees.iter().any(|w| w.id == *base_id));
                    if !exists {
                        return Err(SpaceError::NotFound(base_id.clone()));
                    }
                }
            },
        }
        Ok(())
    }
}

/// Purge space members referencing a deleted session, worktree, project, or Vibe,
/// bumping `rev` and broadcasting `space:members` for every affected space.
pub async fn purge_members_for_deleted(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    scope: DeleteScope<'_>,
) {
    let Ok(all_members) = store.list_all_space_members().await else {
        return;
    };
    let mut drop_ids = Vec::new();
    let mut affected_spaces = HashSet::new();

    for m in &all_members {
        let should_drop = match scope {
            DeleteScope::Session { session_id } => {
                m.kind == "session" && m.session_id.as_deref() == Some(session_id)
            }
            DeleteScope::Worktree {
                worktree_id,
                session_ids,
            } => {
                (m.kind == "worktree" && m.base_id.as_deref() == Some(worktree_id))
                    || (m.kind == "folder"
                        && m.base_kind.as_deref() == Some("worktree")
                        && m.base_id.as_deref() == Some(worktree_id))
                    || (m.kind == "session"
                        && m.session_id
                            .as_deref()
                            .is_some_and(|sid| session_ids.iter().any(|s| s == sid)))
            }
            DeleteScope::Project {
                project_id,
                worktree_ids,
                session_ids,
            } => {
                (m.kind == "worktree"
                    && m.base_id
                        .as_deref()
                        .is_some_and(|wid| worktree_ids.iter().any(|w| w == wid)))
                    || (m.kind == "folder"
                        && ((m.base_kind.as_deref() == Some("project")
                            && m.base_id.as_deref() == Some(project_id))
                            || (m.base_kind.as_deref() == Some("worktree")
                                && m.base_id
                                    .as_deref()
                                    .is_some_and(|wid| worktree_ids.iter().any(|w| w == wid)))))
                    || (m.kind == "session"
                        && m.session_id
                            .as_deref()
                            .is_some_and(|sid| session_ids.iter().any(|s| s == sid)))
            }
            DeleteScope::Vibe { chat_ids } => {
                m.kind == "session"
                    && m.session_id
                        .as_deref()
                        .is_some_and(|sid| chat_ids.iter().any(|s| s == sid))
            }
        };
        if should_drop {
            drop_ids.push(m.id.clone());
            affected_spaces.insert(m.space_id.clone());
        }
    }

    if drop_ids.is_empty() {
        return;
    }
    if store.delete_space_members_by_ids(&drop_ids).await.is_err() {
        return;
    }
    let now = now_iso();
    let sessions = collect_all_sessions(store).await;
    for space_id in affected_spaces {
        if let Ok(Some(rev)) = store.bump_space_rev(&space_id, &now).await {
            if let Ok(rows) = store.list_space_members(&space_id).await {
                let (resolved, _) = resolve_members_and_needs_you(&space_id, &rows, &sessions);
                broadcaster.send(ServerEvent::SpaceMembers {
                    space_id,
                    rev,
                    members: resolved,
                });
            }
        }
    }
}

async fn collect_all_sessions(store: &StoreHandle) -> Vec<SessionRecord> {
    let mut out = Vec::new();
    for p in store.get_all_projects().await {
        out.extend(p.direct_sessions);
        for w in p.worktrees {
            out.extend(w.sessions);
        }
    }
    for v in store.get_all_vibes().await {
        out.extend(v.chats);
    }
    out
}

fn normalized_to_row(
    space_id: &str,
    norm: NormalizedMember,
    position: f64,
    now: &str,
) -> SpaceMemberRow {
    let id = format!("sm-{}", &Uuid::new_v4().simple().to_string()[..8]);
    match norm {
        NormalizedMember::Session { session_id } => SpaceMemberRow {
            id,
            space_id: space_id.to_string(),
            kind: "session".to_string(),
            session_id: Some(session_id),
            base_kind: None,
            base_id: None,
            dir: None,
            position,
            added_at: now.to_string(),
            direct: true,
        },
        NormalizedMember::Worktree { worktree_id } => SpaceMemberRow {
            id,
            space_id: space_id.to_string(),
            kind: "worktree".to_string(),
            session_id: None,
            base_kind: Some("worktree".to_string()),
            base_id: Some(worktree_id),
            dir: None,
            position,
            added_at: now.to_string(),
            direct: true,
        },
        NormalizedMember::Folder {
            base_kind,
            base_id,
            dir,
        } => SpaceMemberRow {
            id,
            space_id: space_id.to_string(),
            kind: "folder".to_string(),
            session_id: None,
            base_kind: Some(base_kind.as_str().to_string()),
            base_id: Some(base_id),
            dir: Some(dir),
            position,
            added_at: now.to_string(),
            direct: true,
        },
    }
}

fn row_to_wire_fallback(row: &SpaceMemberRow) -> SpaceMember {
    SpaceMember {
        id: row.id.clone(),
        kind: SpaceMemberKind::parse(&row.kind).unwrap_or(SpaceMemberKind::Session),
        session_id: row.session_id.clone(),
        base_kind: row.base_kind.as_deref().and_then(SpaceBaseKind::parse),
        base_id: row.base_id.clone(),
        dir: row.dir.clone(),
        position: row.position,
        added_at: row.added_at.clone(),
        via_rule: (!row.direct).then_some(true),
        covered: None,
    }
}

fn space_from_row(row: SpaceRow, members: Vec<SpaceMember>, needs_you: usize) -> Space {
    Space {
        id: row.id,
        name: row.name,
        icon: row.icon,
        pinned_at: row.pinned_at,
        rev: row.rev,
        import_key: row.import_key,
        created_at: row.created_at,
        updated_at: row.updated_at,
        members,
        needs_you,
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
