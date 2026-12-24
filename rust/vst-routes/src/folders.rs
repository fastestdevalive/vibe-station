//! Folder listing, pin/hide, and `base-order` route handlers.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use vst_agents::context::DirValidationError;
use vst_git::paths::Paths;
use vst_store::folders::{FolderListingEntry, FolderRow};
use vst_store::{StoreError, StoreHandle};
use vst_types::domain::{ProjectRecord, SessionRecord, WorktreeRecord};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::folders::{
    BaseOrderBody, BaseOrderResult, Folder, FolderBaseKind, PatchFolderFlagBody,
};

use crate::ordered_lists::{pin_to_top, unpin_remove};
use crate::worktrees::serialize_worktree_json_with_store;

#[derive(Debug, thiserror::Error)]
pub enum FolderRouteError {
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    DirNotFound(String),
    #[error("{0}")]
    DirOutsideCheckout(String),
    #[error("{0}")]
    OrderNotSiblings(String),
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    Internal(String),
}

impl FolderRouteError {
    pub fn error_code(&self) -> &'static str {
        match self {
            FolderRouteError::NotFound(_) => "not_found",
            FolderRouteError::DirNotFound(_) => "dir_not_found",
            FolderRouteError::DirOutsideCheckout(_) => "dir_outside_checkout",
            FolderRouteError::OrderNotSiblings(_) => "order_not_siblings",
            FolderRouteError::Validation(_) => "validation_error",
            FolderRouteError::Internal(_) => "internal_error",
        }
    }
}

#[derive(Clone)]
pub struct FolderRoutes {
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub paths: Paths,
}

impl FolderRoutes {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster, paths: Paths) -> Self {
        Self {
            store,
            broadcaster,
            paths,
        }
    }

    /// `GET /projects/:id/folders`
    pub async fn list_project_folders(
        &self,
        project_id: &str,
    ) -> Result<Vec<Folder>, FolderRouteError> {
        let project = self.store.get_project(project_id).await.ok_or_else(|| {
            FolderRouteError::NotFound(format!("Project '{project_id}' not found"))
        })?;
        let scope_root = PathBuf::from(&project.absolute_path);
        let entries = self
            .store
            .list_folders_union("project", project_id, &project.direct_sessions)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
        Ok(entries
            .into_iter()
            .map(|e| entry_to_wire(FolderBaseKind::Project, &scope_root, e))
            .collect())
    }

    /// `GET /worktrees/:id/folders`
    pub async fn list_worktree_folders(
        &self,
        wt_id: &str,
    ) -> Result<Vec<Folder>, FolderRouteError> {
        let (project, wt) = find_worktree(&self.store, wt_id).await?;
        let scope_root = self.paths.worktree_path(&project.id, &wt.id);
        let entries = self
            .store
            .list_folders_union("worktree", wt_id, &wt.sessions)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
        Ok(entries
            .into_iter()
            .map(|e| entry_to_wire(FolderBaseKind::Worktree, &scope_root, e))
            .collect())
    }

    /// `PATCH /folders/pin`
    pub async fn patch_pin(&self, body: PatchFolderFlagBody) -> Result<Folder, FolderRouteError> {
        let (scope_root, sessions) = self.resolve_scope(body.base_kind, &body.base_id).await?;
        let dir = self
            .folder_flag_dir(
                body.base_kind,
                &body.base_id,
                &scope_root,
                &sessions,
                &body.dir,
                body.value,
            )
            .await?;
        // Re-pinning (or re-unpinning) is a no-op, like project and Vibe pins:
        // it must not move the item in the pinned list.
        let current = self
            .store
            .get_folder(body.base_kind.as_str(), &body.base_id, &dir)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
        if let Some(row) = current.filter(|r| r.pinned_at.is_some() == body.value) {
            return Ok(row_to_wire(body.base_kind, &scope_root, row, &sessions));
        }
        let pinned_at = body.value.then(now_iso);
        let row = self
            .store
            .set_folder_pinned(body.base_kind.as_str(), &body.base_id, &dir, pinned_at)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;

        let pin_key = folder_pin_key(body.base_kind, &body.base_id, &dir);
        if body.value {
            pin_to_top(&self.store, &self.broadcaster, &pin_key).await;
        } else {
            unpin_remove(&self.store, &self.broadcaster, &pin_key).await;
        }

        let folder = row_to_wire(body.base_kind, &scope_root, row, &sessions);
        self.broadcaster.send(ServerEvent::FolderChanged {
            folder: folder.clone(),
        });
        Ok(folder)
    }

    /// `PATCH /folders/hide`
    pub async fn patch_hide(&self, body: PatchFolderFlagBody) -> Result<Folder, FolderRouteError> {
        let (scope_root, sessions) = self.resolve_scope(body.base_kind, &body.base_id).await?;
        let dir = self
            .folder_flag_dir(
                body.base_kind,
                &body.base_id,
                &scope_root,
                &sessions,
                &body.dir,
                false,
            )
            .await?;
        let hidden_at = body.value.then(now_iso);
        let row = self
            .store
            .set_folder_hidden(body.base_kind.as_str(), &body.base_id, &dir, hidden_at)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;

        if body.value {
            let pin_key = folder_pin_key(body.base_kind, &body.base_id, &dir);
            unpin_remove(&self.store, &self.broadcaster, &pin_key).await;
        }

        let folder = row_to_wire(body.base_kind, &scope_root, row, &sessions);
        self.broadcaster.send(ServerEvent::FolderChanged {
            folder: folder.clone(),
        });
        Ok(folder)
    }

    /// `PUT /projects/:id/base-order`
    pub async fn put_project_base_order(
        &self,
        project_id: &str,
        body: BaseOrderBody,
    ) -> Result<BaseOrderResult, FolderRouteError> {
        if body.keys.is_empty() {
            // Still validate project exists so 404 is consistent.
            self.store.get_project(project_id).await.ok_or_else(|| {
                FolderRouteError::NotFound(format!("Project '{project_id}' not found"))
            })?;
            return Ok(BaseOrderResult { ok: true });
        }

        let parsed = parse_keys(&body.keys)?;
        let project = self.store.get_project(project_id).await.ok_or_else(|| {
            FolderRouteError::NotFound(format!("Project '{project_id}' not found"))
        })?;
        let scope_root = PathBuf::from(&project.absolute_path);

        let folder_rows = self
            .store
            .list_folders_for_base("project", project_id)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
        let folder_union = self
            .store
            .list_folders_union("project", project_id, &project.direct_sessions)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
        let known_dirs: HashSet<&str> = folder_union
            .iter()
            .map(|e| e.row.dir.as_str())
            .chain(folder_rows.iter().map(|r| r.dir.as_str()))
            .collect();
        let folder_orders: HashMap<&str, Option<f64>> = folder_rows
            .iter()
            .map(|r| (r.dir.as_str(), r.sort_order))
            .collect();

        let current_orders = validate_sibling_keys(
            &parsed,
            true,
            &project.worktrees,
            &project.direct_sessions,
            &known_dirs,
            &folder_orders,
            &format!("project '{project_id}'"),
        )?;

        let target_orders = permute_sort_orders(&current_orders);
        self.apply_project_order(project_id, &scope_root, &parsed, &target_orders)
            .await?;

        Ok(BaseOrderResult { ok: true })
    }

    /// `PUT /worktrees/:id/base-order`
    pub async fn put_worktree_base_order(
        &self,
        wt_id: &str,
        body: BaseOrderBody,
    ) -> Result<BaseOrderResult, FolderRouteError> {
        if body.keys.is_empty() {
            let _ = find_worktree(&self.store, wt_id).await?;
            return Ok(BaseOrderResult { ok: true });
        }

        let parsed = parse_keys(&body.keys)?;
        let (project, wt) = find_worktree(&self.store, wt_id).await?;
        let scope_root = self.paths.worktree_path(&project.id, &wt.id);

        let folder_rows = self
            .store
            .list_folders_for_base("worktree", wt_id)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
        let folder_union = self
            .store
            .list_folders_union("worktree", wt_id, &wt.sessions)
            .await
            .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
        let known_dirs: HashSet<&str> = folder_union
            .iter()
            .map(|e| e.row.dir.as_str())
            .chain(folder_rows.iter().map(|r| r.dir.as_str()))
            .collect();
        let folder_orders: HashMap<&str, Option<f64>> = folder_rows
            .iter()
            .map(|r| (r.dir.as_str(), r.sort_order))
            .collect();

        let current_orders = validate_sibling_keys(
            &parsed,
            false,
            &[],
            &wt.sessions,
            &known_dirs,
            &folder_orders,
            &format!("worktree '{wt_id}'"),
        )?;

        let target_orders = permute_sort_orders(&current_orders);
        self.apply_worktree_order(&project.id, wt_id, &scope_root, &parsed, &target_orders)
            .await?;

        Ok(BaseOrderResult { ok: true })
    }

    /// The folder key for a pin/hide change. A folder gone from disk can still
    /// be unpinned, hidden or unhidden while a row or a session refers to it;
    /// `must_exist` (pinning) requires the directory.
    async fn folder_flag_dir(
        &self,
        base_kind: FolderBaseKind,
        base_id: &str,
        scope_root: &Path,
        sessions: &[SessionRecord],
        raw_dir: &str,
        must_exist: bool,
    ) -> Result<String, FolderRouteError> {
        let missing = match validate_non_empty_folder_dir(scope_root, raw_dir) {
            Err(FolderRouteError::DirNotFound(m)) if !must_exist => m,
            other => return other,
        };
        let dir = vst_agents::context::normalize_dir_syntax(raw_dir)
            .map_err(|e| FolderRouteError::DirOutsideCheckout(e.to_string()))?;
        if !dir.is_empty()
            && (sessions.iter().any(|s| s.dir == dir)
                || self
                    .store
                    .get_folder(base_kind.as_str(), base_id, &dir)
                    .await
                    .map_err(|e| FolderRouteError::Internal(e.to_string()))?
                    .is_some())
        {
            return Ok(dir);
        }
        Err(FolderRouteError::DirNotFound(missing))
    }

    async fn resolve_scope(
        &self,
        base_kind: FolderBaseKind,
        base_id: &str,
    ) -> Result<(PathBuf, Vec<SessionRecord>), FolderRouteError> {
        match base_kind {
            FolderBaseKind::Project => {
                let project = self.store.get_project(base_id).await.ok_or_else(|| {
                    FolderRouteError::NotFound(format!("Project '{base_id}' not found"))
                })?;
                Ok((
                    PathBuf::from(&project.absolute_path),
                    project.direct_sessions,
                ))
            }
            FolderBaseKind::Worktree => {
                let (project, wt) = find_worktree(&self.store, base_id).await?;
                Ok((self.paths.worktree_path(&project.id, &wt.id), wt.sessions))
            }
        }
    }

    pub(crate) async fn apply_project_order(
        &self,
        project_id: &str,
        scope_root: &Path,
        keys: &[BaseKey],
        target_orders: &[f64],
    ) -> Result<(), FolderRouteError> {
        let mut wt_updates: Vec<(String, f64)> = Vec::new();
        let mut sess_updates: Vec<(String, f64)> = Vec::new();
        let mut dir_updates: Vec<(String, f64)> = Vec::new();
        for (key, &order) in keys.iter().zip(target_orders.iter()) {
            match key {
                BaseKey::Worktree(id) => wt_updates.push((id.clone(), order)),
                BaseKey::Session(id) => sess_updates.push((id.clone(), order)),
                BaseKey::Folder(dir) => dir_updates.push((dir.clone(), order)),
            }
        }

        let changed_wts: std::sync::Arc<std::sync::Mutex<Vec<String>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let changed_sess: std::sync::Arc<std::sync::Mutex<Vec<(String, f64)>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));

        let updated_project = if !wt_updates.is_empty() || !sess_updates.is_empty() {
            let cw = changed_wts.clone();
            let cs = changed_sess.clone();
            let updated = self
                .store
                .mutate_project(project_id, move |p| {
                    let mut cw = cw.lock().unwrap();
                    for (id, v) in &wt_updates {
                        if let Some(w) = p.worktrees.iter_mut().find(|w| &w.id == id) {
                            if w.sort_order != *v {
                                w.sort_order = *v;
                                cw.push(id.clone());
                            }
                        }
                    }
                    let mut cs = cs.lock().unwrap();
                    for (id, v) in &sess_updates {
                        if let Some(s) = p.direct_sessions.iter_mut().find(|s| &s.id == id) {
                            if s.sort_order != *v {
                                s.sort_order = *v;
                                cs.push((id.clone(), *v));
                            }
                        }
                    }
                    Ok(p.clone())
                })
                .await
                .map_err(|e| match e {
                    StoreError::NotFound(_) => {
                        FolderRouteError::NotFound(format!("Project '{project_id}' not found"))
                    }
                    other => FolderRouteError::Internal(other.to_string()),
                })?;
            Some(updated)
        } else {
            self.store.get_project(project_id).await
        };

        if let Some(proj) = &updated_project {
            let wt_ids = std::mem::take(&mut *changed_wts.lock().unwrap());
            for id in wt_ids {
                if let Some(wt) = proj.worktrees.iter().find(|w| w.id == id) {
                    self.broadcaster.send(ServerEvent::WorktreeUpdated {
                        worktree: serialize_worktree_json_with_store(&self.store, project_id, wt)
                            .await,
                    });
                }
            }
            let sess_ids = std::mem::take(&mut *changed_sess.lock().unwrap());
            for (session_id, sort_order) in sess_ids {
                emit_session_sort_order(&self.broadcaster, session_id, sort_order);
            }
            for (dir, order) in dir_updates {
                let existing = self
                    .store
                    .get_folder("project", project_id, &dir)
                    .await
                    .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
                if existing.as_ref().and_then(|r| r.sort_order) != Some(order) {
                    let row = self
                        .store
                        .set_folder_sort_order("project", project_id, &dir, order)
                        .await
                        .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
                    let folder = row_to_wire(
                        FolderBaseKind::Project,
                        scope_root,
                        row,
                        &proj.direct_sessions,
                    );
                    self.broadcaster.send(ServerEvent::FolderChanged { folder });
                }
            }
        }

        Ok(())
    }

    async fn apply_worktree_order(
        &self,
        project_id: &str,
        wt_id: &str,
        scope_root: &Path,
        keys: &[BaseKey],
        target_orders: &[f64],
    ) -> Result<(), FolderRouteError> {
        let mut sess_updates: Vec<(String, f64)> = Vec::new();
        let mut dir_updates: Vec<(String, f64)> = Vec::new();
        for (key, &order) in keys.iter().zip(target_orders.iter()) {
            match key {
                BaseKey::Worktree(_) => {}
                BaseKey::Session(id) => sess_updates.push((id.clone(), order)),
                BaseKey::Folder(dir) => dir_updates.push((dir.clone(), order)),
            }
        }

        let changed_sess: std::sync::Arc<std::sync::Mutex<Vec<(String, f64)>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));

        let updated_project = if !sess_updates.is_empty() {
            let cs = changed_sess.clone();
            let wt_id_c = wt_id.to_string();
            let updated = self
                .store
                .mutate_project(project_id, move |p| {
                    let Some(w) = p.worktrees.iter_mut().find(|w| w.id == wt_id_c) else {
                        return Err(StoreError::NotFound(format!(
                            "Worktree '{wt_id_c}' not found"
                        )));
                    };
                    let mut cs = cs.lock().unwrap();
                    for (id, v) in &sess_updates {
                        if let Some(s) = w.sessions.iter_mut().find(|s| &s.id == id) {
                            if s.sort_order != *v {
                                s.sort_order = *v;
                                cs.push((id.clone(), *v));
                            }
                        }
                    }
                    Ok(p.clone())
                })
                .await
                .map_err(|e| match e {
                    StoreError::NotFound(m) => FolderRouteError::NotFound(m),
                    other => FolderRouteError::Internal(other.to_string()),
                })?;
            Some(updated)
        } else {
            self.store.get_project(project_id).await
        };

        if let Some(proj) = &updated_project {
            let wt_sessions = proj
                .worktrees
                .iter()
                .find(|w| w.id == wt_id)
                .map(|w| w.sessions.as_slice())
                .unwrap_or(&[]);
            let sess_ids = std::mem::take(&mut *changed_sess.lock().unwrap());
            for (session_id, sort_order) in sess_ids {
                emit_session_sort_order(&self.broadcaster, session_id, sort_order);
            }
            for (dir, order) in dir_updates {
                let existing = self
                    .store
                    .get_folder("worktree", wt_id, &dir)
                    .await
                    .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
                if existing.as_ref().and_then(|r| r.sort_order) != Some(order) {
                    let row = self
                        .store
                        .set_folder_sort_order("worktree", wt_id, &dir, order)
                        .await
                        .map_err(|e| FolderRouteError::Internal(e.to_string()))?;
                    let folder =
                        row_to_wire(FolderBaseKind::Worktree, scope_root, row, wt_sessions);
                    self.broadcaster.send(ServerEvent::FolderChanged { folder });
                }
            }
        }

        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum BaseKey {
    Worktree(String),
    Session(String),
    Folder(String),
}

fn parse_keys(keys: &[String]) -> Result<Vec<BaseKey>, FolderRouteError> {
    let mut seen: HashSet<&str> = HashSet::with_capacity(keys.len());
    let mut out = Vec::with_capacity(keys.len());
    for raw in keys {
        if !seen.insert(raw.as_str()) {
            return Err(FolderRouteError::OrderNotSiblings(format!(
                "Duplicate key '{raw}'"
            )));
        }
        if let Some(id) = raw.strip_prefix("w:") {
            if id.is_empty() {
                return Err(FolderRouteError::OrderNotSiblings(
                    "Empty worktree key".into(),
                ));
            }
            out.push(BaseKey::Worktree(id.to_string()));
        } else if let Some(id) = raw.strip_prefix("s:") {
            if id.is_empty() {
                return Err(FolderRouteError::OrderNotSiblings(
                    "Empty session key".into(),
                ));
            }
            out.push(BaseKey::Session(id.to_string()));
        } else if let Some(dir) = raw.strip_prefix("d:") {
            if dir.is_empty() {
                return Err(FolderRouteError::OrderNotSiblings(
                    "Empty folder key".into(),
                ));
            }
            out.push(BaseKey::Folder(dir.to_string()));
        } else {
            return Err(FolderRouteError::OrderNotSiblings(format!(
                "Invalid base-order key '{raw}' (expected w:<id>, s:<id>, or d:<dir>)"
            )));
        }
    }
    Ok(out)
}

/// Permute the existing `sortOrder` values among the listed siblings.
/// When all values are present and strictly distinct, returns them in ascending
/// order (an exact permutation). When any are `None` or tied, breaks ties
/// deterministically without exceeding the next distinct value.
fn permute_sort_orders(current: &[Option<f64>]) -> Vec<f64> {
    let n = current.len();
    if n == 0 {
        return vec![];
    }
    let mut present: Vec<f64> = current.iter().flatten().copied().collect();
    present.sort_by(|a, b| a.total_cmp(b));
    if present.is_empty() {
        return (0..n).map(|i| i as f64).collect();
    }
    let mut sorted = present;
    while sorted.len() < n {
        let next = sorted.last().copied().unwrap_or(0.0) + 1.0;
        sorted.push(next);
    }
    // Break any ties in-place.
    let mut i = 0;
    while i < n {
        let mut j = i + 1;
        while j < n && sorted[j] <= sorted[i] {
            j += 1;
        }
        if j > i + 1 {
            let lo = sorted[i];
            let step = if j < n && sorted[j] > lo {
                (sorted[j] - lo) / ((j - i) as f64)
            } else {
                1.0
            };
            for k in 1..(j - i) {
                sorted[i + k] = lo + (k as f64) * step;
            }
        }
        i = j;
    }
    sorted
}

pub fn folder_pin_key(base_kind: FolderBaseKind, base_id: &str, dir: &str) -> String {
    format!("folder:{}:{}:{}", base_kind.as_str(), base_id, dir)
}

/// Clear `hiddenAt` when a session is created in a hidden folder, and emit
/// `folder:changed` if it was cleared.
pub async fn clear_hidden_folder_and_broadcast(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    base_kind: FolderBaseKind,
    base_id: &str,
    scope_root: &Path,
    dir: &str,
    sessions: &[SessionRecord],
) {
    if dir.is_empty() {
        return;
    }
    if let Ok(Some(row)) = store
        .clear_folder_hidden_if_set(base_kind.as_str(), base_id, dir)
        .await
    {
        let folder = row_to_wire(base_kind, scope_root, row, sessions);
        broadcaster.send(ServerEvent::FolderChanged { folder });
    }
}

/// True when a `.git` file (submodule marker) exists at or above `dir` strictly
/// below `scope_root`.
pub fn is_folder_in_submodule(scope_root: &Path, dir: &str) -> bool {
    if dir.is_empty() {
        return false;
    }
    let mut cur = scope_root.to_path_buf();
    for part in dir.split('/').filter(|s| !s.is_empty()) {
        cur.push(part);
        if cur.join(".git").is_file() {
            return true;
        }
    }
    false
}

fn validate_non_empty_folder_dir(
    scope_root: &Path,
    raw_dir: &str,
) -> Result<String, FolderRouteError> {
    let dir = vst_agents::context::validate_dir(scope_root, raw_dir).map_err(|e| match e {
        DirValidationError::NotFound(m) => FolderRouteError::DirNotFound(m),
        DirValidationError::OutsideCheckout(m) => FolderRouteError::DirOutsideCheckout(m),
    })?;
    if dir.is_empty() {
        return Err(FolderRouteError::Validation(
            "dir must be non-empty for a folder".into(),
        ));
    }
    Ok(dir)
}

async fn find_worktree(
    store: &StoreHandle,
    wt_id: &str,
) -> Result<(ProjectRecord, WorktreeRecord), FolderRouteError> {
    for p in store.get_all_projects().await {
        if let Some(wt) = p.worktrees.iter().find(|w| w.id == wt_id).cloned() {
            return Ok((p, wt));
        }
    }
    Err(FolderRouteError::NotFound(format!(
        "Worktree '{wt_id}' not found"
    )))
}

fn entry_to_wire(
    base_kind: FolderBaseKind,
    scope_root: &Path,
    entry: FolderListingEntry,
) -> Folder {
    folder_wire(base_kind, scope_root, entry.row, entry.session_count)
}

fn row_to_wire(
    base_kind: FolderBaseKind,
    scope_root: &Path,
    row: FolderRow,
    sessions: &[SessionRecord],
) -> Folder {
    let all_ids: HashSet<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
    let session_count = sessions
        .iter()
        .filter(|s| {
            s.dir == row.dir
                && !s
                    .superseded_by
                    .as_deref()
                    .is_some_and(|n| all_ids.contains(n))
        })
        .count();
    folder_wire(base_kind, scope_root, row, session_count)
}

fn folder_wire(
    base_kind: FolderBaseKind,
    scope_root: &Path,
    row: FolderRow,
    session_count: usize,
) -> Folder {
    Folder {
        base_kind,
        base_id: row.base_id,
        submodule: is_folder_in_submodule(scope_root, &row.dir),
        missing: !scope_root.join(&row.dir).is_dir(),
        dir: row.dir,
        hidden_at: row.hidden_at,
        pinned_at: row.pinned_at,
        sort_order: row.sort_order,
        session_count,
    }
}

fn emit_session_sort_order(broadcaster: &Broadcaster, session_id: String, sort_order: f64) {
    broadcaster.send(ServerEvent::SessionUpdated {
        session_id,
        pinned_at: None,
        channel: None,
        name: None,
        archived_at: None,
        sort_order: Some(sort_order),
        pr: None,
        superseded_by: None,
        is_main: None,
        parent_session_id: None,
        worktree_id: None,
        draft_prompt: None,
        draft_config: None,
        mode_id: None,
        mode_icon: None,
    });
}

fn validate_sibling_keys<'a>(
    parsed: &'a [BaseKey],
    allow_worktrees: bool,
    worktrees: &[vst_types::WorktreeRecord],
    sessions: &'a [SessionRecord],
    known_dirs: &HashSet<&str>,
    folder_orders: &HashMap<&str, Option<f64>>,
    scope_label: &str,
) -> Result<Vec<Option<f64>>, FolderRouteError> {
    let mut parent_group: Option<&'a str> = None;
    let mut current_orders = Vec::with_capacity(parsed.len());

    let mut check_parent = |p: &'a str, key_desc: &str| -> Result<(), FolderRouteError> {
        match parent_group {
            None => {
                parent_group = Some(p);
                Ok(())
            }
            Some(expected) if expected == p => Ok(()),
            Some(expected) => Err(FolderRouteError::OrderNotSiblings(format!(
                "{key_desc} has parent '{p}', expected sibling parent '{expected}'"
            ))),
        }
    };

    for key in parsed {
        match key {
            BaseKey::Worktree(id) => {
                if !allow_worktrees {
                    return Err(FolderRouteError::OrderNotSiblings(format!(
                        "Worktree key 'w:{id}' is not valid in {scope_label} base-order"
                    )));
                }
                let wt = worktrees.iter().find(|w| &w.id == id).ok_or_else(|| {
                    FolderRouteError::OrderNotSiblings(format!(
                        "Worktree '{id}' is not in {scope_label}"
                    ))
                })?;
                check_parent("", &format!("Worktree '{id}'"))?;
                current_orders.push(Some(wt.sort_order));
            }
            BaseKey::Folder(dir) => {
                if !known_dirs.contains(dir.as_str()) {
                    return Err(FolderRouteError::OrderNotSiblings(format!(
                        "Folder '{dir}' is not in {scope_label}"
                    )));
                }
                check_parent("", &format!("Folder '{dir}'"))?;
                current_orders.push(folder_orders.get(dir.as_str()).copied().flatten());
            }
            BaseKey::Session(id) => {
                let sess = sessions.iter().find(|s| &s.id == id).ok_or_else(|| {
                    FolderRouteError::OrderNotSiblings(format!(
                        "Session '{id}' is not in {scope_label}"
                    ))
                })?;
                check_parent(sess.dir.as_str(), &format!("Session '{id}'"))?;
                current_orders.push(Some(sess.sort_order));
            }
        }
    }

    Ok(current_orders)
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
