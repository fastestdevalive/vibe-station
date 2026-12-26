#![forbid(unsafe_code)]

//! `vst-store` — SQLite schema, migrations, and typed registries for
//! projects / worktrees / sessions / transcripts / ordered lists / tunnels.
//!
//! Ports the part-01 `daemon/src/**` storage files (see the daemon-rust-port
//! file-map). The public handle is `StoreHandle(Arc<Inner>)` per the
//! AppState/handle convention (arch Gotcha #14) — constructed with an explicit
//! DB path, no globals.
//!
//! **Async/blocking hygiene (Gotcha #4):** `rusqlite` is synchronous and is
//! never called directly on a tokio worker. Every DB-touching method routes its
//! work through `tokio::task::spawn_blocking`; per-project writes are further
//! serialized by a keyed async lock (mirroring the TS `withProjectLock`). Reads
//! are served from a process-local cache (`Inner.cache`) so hot read paths never
//! hit the DB.

pub mod migration;
pub mod row_mappers;
pub mod schema;
pub mod store_budget;
pub mod transcript;
pub mod transcript_cut;
pub mod transcript_outline;
mod transcript_pages;
pub mod transcript_revert;
pub mod transcript_search;
pub mod transcript_window;
mod turn_outline;

pub mod artifacts;
pub mod checkpoints;
pub mod comment_agent;
pub mod comment_anchor;
pub mod comment_attach;
pub mod comment_import;
pub mod comment_rows;
pub mod comment_sends;
mod comment_tables;
pub mod comment_threads;
pub mod folders;
pub mod layouts;
pub mod ordered_lists;
pub mod permissions;
pub mod spaces;
mod spawn_records;
pub mod tunnel;
pub mod vibes;

pub mod global_drafts;
pub mod scheduled;

pub mod draft_texts;
pub mod shared_prefs;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use rusqlite::{params, Connection, OptionalExtension};
use vst_types::{
    CliId, ForgeProvider, HomeId, ProjectRecord, SessionHome, SessionLifecycle, SessionRecord,
    VibeRecord, WorktreeRecord,
};

use crate::row_mappers::{
    pr_error_kind_str, project_to_row, row_to_project, row_to_session, row_to_worktree,
    session_to_row, worktree_to_row, ProjectRow, SessionRow, WorktreeRow,
};
use crate::schema::ensure_schema;
use crate::spawn_records::{mark_ended_spawn_records, snapshot_spawn_records};

/// Errors surfaced by `vst-store`.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("project '{0}' not found")]
    NotFound(String),
    #[error("project '{0}' already exists")]
    AlreadyExists(String),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("mutation failed: {0}")]
    Mutation(String),
    #[error("migration failed for project '{0}': {1}")]
    Migration(String, String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Convenience result alias for the crate.
pub type StoreResult<T> = Result<T, StoreError>;

struct Inner {
    /// The single SQLite connection to `vibe-station.db` (single-writer).
    conn: Mutex<Connection>,
    /// Process-local read cache of assembled projects.
    cache: RwLock<HashMap<String, ProjectRecord>>,
    /// Process-local read cache of assembled Vibes.
    vibes: RwLock<HashMap<String, VibeRecord>>,
    /// True once the cache has been loaded from the DB at least once.
    loaded: AtomicBool,
    /// Serializes the first (cold) cache load.
    load_lock: tokio::sync::Mutex<()>,
    /// Per-project keyed async locks (mirrors `withProjectLock`).
    project_locks: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Monotonic per-session `session:permissions` revision counter.
    permission_revs: std::sync::Mutex<HashMap<String, u64>>,
    /// Single lock serializing Space mutations (`rev` + membership + events).
    space_lock: Arc<tokio::sync::Mutex<()>>,
}

/// The store handle. Clone is cheap; all DB work is off the tokio worker.
#[derive(Clone)]
pub struct StoreHandle(Arc<Inner>);

impl std::fmt::Debug for StoreHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoreHandle").finish_non_exhaustive()
    }
}

impl StoreHandle {
    /// Shared lock for serializing Space mutations across services/routes.
    #[must_use]
    pub fn space_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(&self.0.space_lock)
    }

    /// Open (creating if absent) the store at `db_path`, applying the schema.
    pub fn open(db_path: impl AsRef<Path>) -> StoreResult<Self> {
        if let Some(parent) = db_path.as_ref().parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let conn = Connection::open(db_path)?;
        ensure_schema(&conn)?;
        Ok(StoreHandle(Arc::new(Inner {
            conn: Mutex::new(conn),
            cache: RwLock::new(HashMap::new()),
            vibes: RwLock::new(HashMap::new()),
            loaded: AtomicBool::new(false),
            load_lock: tokio::sync::Mutex::new(()),
            project_locks: std::sync::Mutex::new(HashMap::new()),
            permission_revs: std::sync::Mutex::new(HashMap::new()),
            space_lock: Arc::new(tokio::sync::Mutex::new(())),
        })))
    }

    /// Test-only access to the raw connection. NOT for use on a tokio worker in
    /// production (Gotcha #4); provided so tests can inspect DB contents
    /// directly on a plain (non-runtime) thread.
    #[doc(hidden)]
    pub fn raw_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.conn.lock().unwrap()
    }

    /// Snapshot the database to `dest` using SQLite's `VACUUM INTO`.
    /// Removes any existing file at `dest` first and ensures parent directories exist (mode 0700).
    /// Executes synchronously inside `tokio::task::spawn_blocking` to observe Gotcha #4.
    pub async fn snapshot_to(&self, dest: &Path) -> StoreResult<()> {
        let dest_path = dest.to_path_buf();
        if let Some(parent) = dest_path.parent() {
            std::fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        if dest_path.exists() {
            let _ = std::fs::remove_file(&dest_path);
        }

        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let conn = inner.conn.lock().unwrap();
            let dest_str = dest_path.to_str().ok_or_else(|| {
                StoreError::Mutation("destination path is not valid utf-8".to_string())
            })?;
            conn.execute("VACUUM INTO ?1", [dest_str])?;
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(format!("spawn_blocking failed: {e}")))?
    }

    /// Acquire the per-project async lock for `id`.
    async fn project_lock(&self, id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let arc = {
            let mut map = self.0.project_locks.lock().unwrap();
            map.entry(id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        arc.lock_owned().await
    }

    pub(crate) async fn with_conn<F, T>(&self, f: F) -> StoreResult<T>
    where
        F: FnOnce(&Connection) -> StoreResult<T> + Send + 'static,
        T: Send + 'static,
    {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let conn = inner
                .conn
                .lock()
                .map_err(|_| StoreError::Mutation("db lock poisoned".to_string()))?;
            f(&conn)
        })
        .await
        .map_err(|e| StoreError::Mutation(format!("spawn_blocking failed: {e}")))?
    }

    /// Load the read cache from the DB once (idempotent, race-safe).
    async fn ensure_loaded(&self) {
        if self.0.loaded.load(Ordering::Acquire) {
            return;
        }
        let _guard = self.0.load_lock.lock().await;
        if self.0.loaded.load(Ordering::Acquire) {
            return;
        }
        let inner = self.0.clone();
        let inner2 = inner.clone();
        let (map, vibes_map) = tokio::task::spawn_blocking(move || {
            (load_all_projects(&inner2), load_all_vibes(&inner2))
        })
        .await
        .unwrap_or_default();
        *inner.cache.write().unwrap() = map;
        *inner.vibes.write().unwrap() = vibes_map;
        inner.loaded.store(true, Ordering::Release);
    }

    /// Read one project (with worktrees + sessions) from the cache.
    pub async fn get_project(&self, id: &str) -> Option<ProjectRecord> {
        self.ensure_loaded().await;
        self.0.cache.read().unwrap().get(id).cloned()
    }

    /// Read every project from the cache.
    pub async fn get_all_projects(&self) -> Vec<ProjectRecord> {
        self.ensure_loaded().await;
        self.0.cache.read().unwrap().values().cloned().collect()
    }

    /// Whether a worktree with `id` exists, without cloning any project.
    ///
    /// The existence checks on hot paths (draft-text scope validation runs on
    /// every PUT) must not deep-clone the whole store via
    /// `get_all_projects()`: this scans the cache in place, like `find_session`.
    ///
    /// `ensure_loaded()` first, exactly like `get_project`/`get_all_projects` —
    /// without it this silently answers `false` on the very first check after a
    /// cold daemon start.
    pub async fn worktree_exists(&self, id: &str) -> bool {
        self.ensure_loaded().await;
        self.0
            .cache
            .read()
            .unwrap()
            .values()
            .any(|p| p.worktrees.iter().any(|w| w.id == id))
    }

    /// Snapshot of all worktree ids currently in the store, without cloning
    /// projects. Used by `dashboard_layout` to prune deleted worktree ids on
    /// write.
    pub async fn worktree_id_set(&self) -> std::collections::HashSet<String> {
        self.ensure_loaded().await;
        self.0
            .cache
            .read()
            .unwrap()
            .values()
            .flat_map(|p| p.worktrees.iter().map(|w| w.id.clone()))
            .collect()
    }

    /// Snapshot of all project ids currently in the store. Used by
    /// `dashboard_layout` to prune deleted project ids on write.
    pub async fn project_id_set(&self) -> std::collections::HashSet<String> {
        self.ensure_loaded().await;
        self.0.cache.read().unwrap().keys().cloned().collect()
    }

    /// Whether a session with `id` exists — worktree sessions, direct
    /// sessions, AND Vibe chats — without cloning any project or Vibe. Same
    /// hot-path rationale and `ensure_loaded()` requirement as `worktree_exists`.
    pub async fn session_exists(&self, id: &str) -> bool {
        self.ensure_loaded().await;
        let in_projects = {
            let cache = self.0.cache.read().unwrap();
            cache.values().any(|p| {
                p.worktrees
                    .iter()
                    .any(|w| w.sessions.iter().any(|s| s.id == id))
                    || p.direct_sessions.iter().any(|s| s.id == id)
            })
        };
        if in_projects {
            return true;
        }
        let vibes = self.0.vibes.read().unwrap();
        vibes.values().any(|v| v.chats.iter().any(|s| s.id == id))
    }

    /// Resolve a session id to its `(home, session)` pair, scanning worktree
    /// sessions, direct sessions, AND Vibe chats.
    ///
    /// This exists so the hot WS paths (`session:open`/`input`/`resize`) do not
    /// have to deep-clone the ENTIRE store via `get_all_projects()` on every
    /// single message just to find one record: only the matched pair is cloned.
    ///
    /// `ensure_loaded()` first, exactly like `get_project`/`get_all_projects` —
    /// without it this silently returns `None` (read as "session not found") on
    /// the very first message after a cold daemon start.
    pub async fn find_session(&self, session_id: &str) -> Option<(SessionHome, SessionRecord)> {
        self.ensure_loaded().await;
        {
            let cache = self.0.cache.read().unwrap();
            for project in cache.values() {
                for worktree in &project.worktrees {
                    if let Some(session) = worktree.sessions.iter().find(|s| s.id == session_id) {
                        return Some((SessionHome::Project(project.clone()), session.clone()));
                    }
                }
                if let Some(direct) = project.direct_sessions.iter().find(|s| s.id == session_id) {
                    return Some((SessionHome::Project(project.clone()), direct.clone()));
                }
            }
        }
        let vibes = self.0.vibes.read().unwrap();
        for vibe in vibes.values() {
            if let Some(chat) = vibe.chats.iter().find(|s| s.id == session_id) {
                return Some((SessionHome::Vibe(vibe.clone()), chat.clone()));
            }
        }
        None
    }

    /// Synchronous read of a session from the in-memory cache without awaiting
    /// `ensure_loaded()`. Used by non-async caller paths (e.g. `NotifyDeps::lookup`).
    pub fn find_session_cached(&self, session_id: &str) -> Option<(SessionHome, SessionRecord)> {
        {
            let cache = self.0.cache.read().unwrap();
            for project in cache.values() {
                for worktree in &project.worktrees {
                    if let Some(session) = worktree.sessions.iter().find(|s| s.id == session_id) {
                        return Some((SessionHome::Project(project.clone()), session.clone()));
                    }
                }
                if let Some(direct) = project.direct_sessions.iter().find(|s| s.id == session_id) {
                    return Some((SessionHome::Project(project.clone()), direct.clone()));
                }
            }
        }
        let vibes = self.0.vibes.read().unwrap();
        for vibe in vibes.values() {
            if let Some(chat) = vibe.chats.iter().find(|s| s.id == session_id) {
                return Some((SessionHome::Vibe(vibe.clone()), chat.clone()));
            }
        }
        None
    }

    /// Whether a Vibe with `id` exists, without cloning it or its chats (the
    /// draft-text PUT hot path).
    pub async fn vibe_exists(&self, id: &str) -> bool {
        self.ensure_loaded().await;
        self.0.vibes.read().unwrap().contains_key(id)
    }

    /// Read one Vibe (with chats) from the cache.
    pub async fn get_vibe(&self, id: &str) -> Option<VibeRecord> {
        self.ensure_loaded().await;
        self.0.vibes.read().unwrap().get(id).cloned()
    }

    /// Read every Vibe from the cache.
    pub async fn get_all_vibes(&self) -> Vec<VibeRecord> {
        self.ensure_loaded().await;
        self.0.vibes.read().unwrap().values().cloned().collect()
    }

    /// Snapshot of all Vibe ids currently in the store.
    pub async fn vibe_id_set(&self) -> std::collections::HashSet<String> {
        self.ensure_loaded().await;
        self.0.vibes.read().unwrap().keys().cloned().collect()
    }

    /// Add a new Vibe. Errors if a Vibe with the same id already exists.
    pub async fn add_vibe(&self, record: VibeRecord) -> StoreResult<()> {
        let _lock = self
            .project_lock(&HomeId::Vibe(record.id.clone()).lock_key())
            .await;
        self.ensure_loaded().await;
        if self.0.vibes.read().unwrap().contains_key(&record.id) {
            return Err(StoreError::AlreadyExists(record.id.clone()));
        }
        let inner = self.0.clone();
        let rec = record.clone();
        tokio::task::spawn_blocking(move || {
            let conn = inner.conn.lock().unwrap();
            write_vibe_full(&conn, &rec)?;
            if let Some(v) = refresh_vibe(&conn, &rec.id) {
                inner.vibes.write().unwrap().insert(rec.id.clone(), v);
            }
            Ok::<(), StoreError>(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))??;
        Ok(())
    }

    /// Atomically mutate a Vibe and persist it.
    pub async fn mutate_vibe<F>(&self, id: &str, f: F) -> StoreResult<VibeRecord>
    where
        F: FnOnce(&mut VibeRecord) -> Result<VibeRecord, StoreError> + Send + 'static,
    {
        let _lock = self
            .project_lock(&HomeId::Vibe(id.to_string()).lock_key())
            .await;
        self.ensure_loaded().await;
        let existing = self
            .0
            .vibes
            .read()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| StoreError::NotFound(id.to_string()))?;

        let mut candidate = existing;
        let updated = f(&mut candidate)?;

        let inner = self.0.clone();
        let updated_clone = updated.clone();
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            write_vibe_full(&conn, &updated_clone)?;
            if let Some(v) = refresh_vibe(&conn, &id_owned) {
                inner.vibes.write().unwrap().insert(id_owned, v);
            }
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))??;

        Ok(updated)
    }

    /// Remove a Vibe and its chat rows from the store, returning what was
    /// removed. Does NOT remove the
    /// Vibe folder or memory files on disk — caller (`vst-vibes`) handles that.
    pub async fn delete_vibe(&self, id: &str) -> StoreResult<VibeRecord> {
        let _lock = self
            .project_lock(&HomeId::Vibe(id.to_string()).lock_key())
            .await;
        self.ensure_loaded().await;
        let Some(removed) = self.0.vibes.read().unwrap().get(id).cloned() else {
            return Err(StoreError::NotFound(id.to_string()));
        };
        let inner = self.0.clone();
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let mut conn = inner.conn.lock().unwrap();
            let tx = conn.transaction()?;
            snapshot_spawn_records(&tx, &HomeId::Vibe(id_owned.clone()))?;
            tx.execute("DELETE FROM sessions WHERE vibeId = ?1", [&id_owned])?;
            tx.execute("DELETE FROM vibes WHERE id = ?1", [&id_owned])?;
            mark_ended_spawn_records(&tx)?;
            tx.commit()?;
            inner.vibes.write().unwrap().remove(&id_owned);
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))??;
        Ok(removed)
    }

    /// Add a new project. Errors if a project with the same id already exists.
    pub async fn add_project(&self, record: ProjectRecord) -> StoreResult<()> {
        let _lock = self.project_lock(&record.id).await;
        self.ensure_loaded().await;
        if self.0.cache.read().unwrap().contains_key(&record.id) {
            return Err(StoreError::AlreadyExists(record.id.clone()));
        }
        let inner = self.0.clone();
        let rec = record.clone();
        tokio::task::spawn_blocking(move || {
            let conn = inner.conn.lock().unwrap();
            write_project_full(&conn, &rec)?;
            let refreshed = refresh_project(&conn, &rec.id);
            if let Some(p) = refreshed {
                inner.cache.write().unwrap().insert(rec.id.clone(), p);
            }
            Ok::<(), StoreError>(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))??;
        Ok(())
    }

    /// Atomically mutate a project and persist it. `f` receives the current
    /// record (a clone) and must return the updated record.
    pub async fn mutate_project<F>(&self, id: &str, f: F) -> StoreResult<ProjectRecord>
    where
        F: FnOnce(&mut ProjectRecord) -> Result<ProjectRecord, StoreError> + Send + 'static,
    {
        let _lock = self.project_lock(id).await;
        self.ensure_loaded().await;
        let existing = self
            .0
            .cache
            .read()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| StoreError::NotFound(id.to_string()))?;

        let mut candidate = existing;
        let updated = f(&mut candidate)?;

        let inner = self.0.clone();
        let updated_clone = updated.clone();
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let conn = inner.conn.lock().unwrap();
            write_project_full(&conn, &updated_clone)?;
            // Cache the DB round-trip, not the in-memory record.
            if let Some(p) = refresh_project(&conn, &id_owned) {
                inner.cache.write().unwrap().insert(id_owned, p);
            }
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))??;

        Ok(updated)
    }

    /// Remove a project (cascade deletes worktrees/sessions rows). Does NOT
    /// clean up worktree directories or tmux sessions — caller must do that.
    pub async fn delete_project(&self, id: &str) -> StoreResult<ProjectRecord> {
        let _lock = self.project_lock(id).await;
        self.ensure_loaded().await;
        let Some(removed) = self.0.cache.read().unwrap().get(id).cloned() else {
            return Err(StoreError::NotFound(id.to_string()));
        };
        let inner = self.0.clone();
        let id_owned = id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let mut conn = inner.conn.lock().unwrap();
            let tx = conn.transaction()?;
            permissions::clear_project_permission_rows(&tx, &id_owned)?;
            snapshot_spawn_records(&tx, &HomeId::Project(id_owned.clone()))?;
            tx.execute("DELETE FROM projects WHERE id = ?1", [&id_owned])?;
            mark_ended_spawn_records(&tx)?;
            tx.commit()?;
            inner.cache.write().unwrap().remove(&id_owned);
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))??;
        Ok(removed)
    }

    /// Fast-path lifecycle-state transition. Returns false if the session
    /// isn't in the DB (no-op).
    pub async fn update_session_lifecycle(
        &self,
        home: &HomeId,
        session_id: &str,
        lifecycle: SessionLifecycle,
    ) -> StoreResult<bool> {
        let _lock = self.project_lock(&home.lock_key()).await;
        self.ensure_loaded().await;
        let inner = self.0.clone();
        let home = home.clone();
        let session_id = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<bool> {
            let conn = inner.conn.lock().unwrap();
            let changes = conn.execute(
                "UPDATE sessions SET state = ?1, reason = ?2, lastTransitionAt = ?3 WHERE id = ?4",
                params![
                    lifecycle_state_str(lifecycle.state),
                    lifecycle.reason,
                    lifecycle.last_transition_at,
                    session_id
                ],
            )?;
            if changes == 0 {
                return Ok(false);
            }
            refresh_home_cache(&conn, &inner, &home);
            Ok(true)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Compare-and-set lifecycle write: applies only if the row still has
    /// `expected_state` AND `expected_last_transition_at` (the snapshot the
    /// caller decided on). Returns `false` (nothing changed) when the row moved
    /// on or is missing — e.g. a Resume re-created the session in between.
    pub async fn update_session_lifecycle_if(
        &self,
        home: &HomeId,
        session_id: &str,
        expected_state: vst_types::LifecycleState,
        expected_last_transition_at: &str,
        lifecycle: SessionLifecycle,
    ) -> StoreResult<bool> {
        let _lock = self.project_lock(&home.lock_key()).await;
        self.ensure_loaded().await;
        let inner = self.0.clone();
        let home = home.clone();
        let session_id = session_id.to_string();
        let expected_ts = expected_last_transition_at.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<bool> {
            let conn = inner.conn.lock().unwrap();
            let changes = conn.execute(
                "UPDATE sessions SET state = ?1, reason = ?2, lastTransitionAt = ?3 \
                 WHERE id = ?4 AND state = ?5 AND lastTransitionAt = ?6",
                params![
                    lifecycle_state_str(lifecycle.state),
                    lifecycle.reason,
                    lifecycle.last_transition_at,
                    session_id,
                    lifecycle_state_str(expected_state),
                    expected_ts
                ],
            )?;
            if changes == 0 {
                return Ok(false);
            }
            refresh_home_cache(&conn, &inner, &home);
            Ok(true)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Fast-path PR-status write. Returns false if the session isn't in the DB.
    pub async fn update_session_pr(
        &self,
        home: &HomeId,
        session_id: &str,
        pr: vst_types::PrStatus,
    ) -> StoreResult<bool> {
        let _lock = self.project_lock(&home.lock_key()).await;
        self.ensure_loaded().await;
        let inner = self.0.clone();
        let home = home.clone();
        let session_id = session_id.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<bool> {
            let conn = inner.conn.lock().unwrap();
            let changes = conn.execute(
                "UPDATE sessions SET prState = ?1, prNumber = ?2, prUrl = ?3, prCheckedAt = ?4, prBranch = ?5, prError = ?6, prErrorKind = ?7, prStaleSince = ?8, prProvider = ?9 WHERE id = ?10",
                params![
                    pr_state_str(pr.state),
                    pr.number,
                    pr.url,
                    pr.checked_at,
                    pr.pr_branch,
                    pr.error,
                    pr.error_kind.map(pr_error_kind_str),
                    pr.stale_since,
                    pr.provider.map(ForgeProvider::as_str),
                    session_id
                ],
            )?;
            if changes == 0 {
                return Ok(false);
            }
            refresh_home_cache(&conn, &inner, &home);
            Ok(true)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Fast-path activity write (`lastActivityAt` / `lastTool*`). Only
    /// `vst-activity`'s tracker calls this. `last_tool = None` keeps the stored
    /// tool. `lastLine` is a reserved column: never written here. Updates the
    /// cached `SessionRecord` in place (no home reload). Returns false if the
    /// session isn't in the DB.
    pub async fn update_session_activity(
        &self,
        home: &HomeId,
        session_id: &str,
        at: &str,
        last_tool: Option<&vst_types::activity::ToolActivity>,
    ) -> StoreResult<bool> {
        let _lock = self.project_lock(&home.lock_key()).await;
        self.ensure_loaded().await;
        let inner = self.0.clone();
        let home = home.clone();
        let session_id = session_id.to_string();
        let at = at.to_string();
        let tool = last_tool.cloned();
        let tool_name = tool.as_ref().map(|t| t.name.clone());
        let tool_detail = tool.as_ref().and_then(|t| t.detail.clone());
        tokio::task::spawn_blocking(move || -> StoreResult<bool> {
            let conn = inner.conn.lock().unwrap();
            let changes = conn.execute(
                "UPDATE sessions SET lastActivityAt = ?1, \
                 lastToolName = COALESCE(?2, lastToolName), \
                 lastToolDetail = CASE WHEN ?2 IS NULL THEN lastToolDetail ELSE ?3 END \
                 WHERE id = ?4",
                params![at, tool_name, tool_detail, session_id],
            )?;
            if changes == 0 {
                return Ok(false);
            }
            let patched = match &home {
                HomeId::Project(pid) => {
                    let mut cache = inner.cache.write().unwrap();
                    cache
                        .get_mut(pid)
                        .and_then(|p| {
                            p.direct_sessions
                                .iter_mut()
                                .chain(p.worktrees.iter_mut().flat_map(|w| w.sessions.iter_mut()))
                                .find(|s| s.id == session_id)
                        })
                        .map(|s| {
                            s.last_activity_at = Some(at.clone());
                            if let Some(t) = tool.clone() {
                                s.last_tool = Some(t);
                            }
                        })
                        .is_some()
                }
                HomeId::Vibe(vid) => {
                    let mut vibes = inner.vibes.write().unwrap();
                    vibes
                        .get_mut(vid)
                        .and_then(|v| v.chats.iter_mut().find(|s| s.id == session_id))
                        .map(|s| {
                            s.last_activity_at = Some(at.clone());
                            if let Some(t) = tool.clone() {
                                s.last_tool = Some(t);
                            }
                        })
                        .is_some()
                }
            };
            if !patched {
                // Cache doesn't hold the session (cold/stale): fall back to a reload.
                refresh_home_cache(&conn, &inner, &home);
            }
            Ok(true)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Stamp `lastTurnEndedAt` and `lastActivityAt` to `at` for a session,
    /// patching the in-memory cache. Returns `false` if the session isn't in DB.
    pub async fn stamp_turn_ended(
        &self,
        home: &HomeId,
        session_id: &str,
        at: &str,
    ) -> StoreResult<bool> {
        let _lock = self.project_lock(&home.lock_key()).await;
        self.ensure_loaded().await;
        let inner = self.0.clone();
        let home = home.clone();
        let session_id = session_id.to_string();
        let at = at.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<bool> {
            let conn = inner.conn.lock().unwrap();
            let changes = conn.execute(
                "UPDATE sessions SET lastTurnEndedAt = ?1, lastActivityAt = ?1 WHERE id = ?2",
                params![at, session_id],
            )?;
            if changes == 0 {
                return Ok(false);
            }
            let patched = patch_cached_session(&inner, &home, &session_id, |s| {
                s.last_turn_ended_at = Some(at.clone());
                s.last_activity_at = Some(at.clone());
            });
            if !patched {
                refresh_home_cache(&conn, &inner, &home);
            }
            Ok(true)
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Monotonically advance `lastViewedAt` for a session (keeps existing value
    /// if already `>= at`). Returns `Ok(None)` if the session isn't in DB, or
    /// `Ok(Some(effective_ts))` with the resulting `lastViewedAt`.
    pub async fn update_session_viewed(
        &self,
        home: &HomeId,
        session_id: &str,
        at: &str,
    ) -> StoreResult<Option<String>> {
        let _lock = self.project_lock(&home.lock_key()).await;
        self.ensure_loaded().await;
        let inner = self.0.clone();
        let home = home.clone();
        let session_id = session_id.to_string();
        let at = at.to_string();
        tokio::task::spawn_blocking(move || -> StoreResult<Option<String>> {
            let conn = inner.conn.lock().unwrap();
            let changes = conn.execute(
                "UPDATE sessions \
                 SET lastViewedAt = CASE \
                     WHEN lastViewedAt IS NULL OR lastViewedAt < ?1 THEN ?1 \
                     ELSE lastViewedAt \
                 END \
                 WHERE id = ?2",
                params![at, session_id],
            )?;
            if changes == 0 {
                return Ok(None);
            }
            let effective: String = conn.query_row(
                "SELECT lastViewedAt FROM sessions WHERE id = ?1",
                params![session_id],
                |r| r.get(0),
            )?;
            let patched = patch_cached_session(&inner, &home, &session_id, |s| {
                s.last_viewed_at = Some(effective.clone());
            });
            if !patched {
                refresh_home_cache(&conn, &inner, &home);
            }
            Ok(Some(effective))
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }

    /// Boot migration: migrate every project's `manifest.json` under
    /// `projects_dir` into the store, then drop the read cache.
    pub async fn migrate_manifests(&self, projects_dir: impl AsRef<Path>) -> StoreResult<()> {
        let inner = self.0.clone();
        let projects_dir = projects_dir.as_ref().to_path_buf();
        tokio::task::spawn_blocking(move || -> StoreResult<()> {
            let mut conn = inner.conn.lock().unwrap();
            crate::migration::migrate_manifests_to_sqlite(&mut conn, &projects_dir)?;
            // Drop the cache — migration writes rows directly, bypassing the store.
            inner.cache.write().unwrap().clear();
            inner.vibes.write().unwrap().clear();
            inner.loaded.store(false, Ordering::Release);
            Ok(())
        })
        .await
        .map_err(|e| StoreError::Mutation(e.to_string()))?
    }
}

fn lifecycle_state_str(s: vst_types::LifecycleState) -> &'static str {
    match s {
        vst_types::LifecycleState::NotStarted => "not_started",
        vst_types::LifecycleState::Working => "working",
        vst_types::LifecycleState::Idle => "idle",
        vst_types::LifecycleState::WaitingForHuman => "waiting_for_human",
        vst_types::LifecycleState::Done => "done",
        vst_types::LifecycleState::Exited => "exited",
        vst_types::LifecycleState::Drafting => "drafting",
    }
}

fn pr_state_str(s: vst_types::PrState) -> &'static str {
    match s {
        vst_types::PrState::None => "none",
        vst_types::PrState::Draft => "draft",
        vst_types::PrState::Open => "open",
        vst_types::PrState::Merged => "merged",
        vst_types::PrState::Closed => "closed",
    }
}

// --- SQL helpers (all invoked from within spawn_blocking) ---

const SESSION_COLS: &str = "id, worktreeId, projectId, vibeId, isMain, sortOrder, type, modeId, name, nameSource, tmuxName, useTmux, channel, state, reason, lastTransitionAt, transcriptKind, transcriptPath, agentChatId, acpSessionId, modelOverride, pinnedAt, initialPrompt, archivedAt, handoffSummary, draftPrompt, draftConfig, spawnedFrom, supersededBy, prState, prNumber, prUrl, prCheckedAt, prBranch, prError, prErrorKind, modeIcon, lastActivityAt, lastLine, lastToolName, lastToolDetail, handoffCarryOver, prStaleSince, accountId, prProvider, dir, cli, lastTurnEndedAt, lastViewedAt";

fn session_from_row(r: &rusqlite::Row) -> rusqlite::Result<SessionRow> {
    Ok(SessionRow {
        id: r.get(0)?,
        worktree_id: r.get(1)?,
        project_id: r.get(2)?,
        vibe_id: r.get(3)?,
        is_main: r.get(4)?,
        sort_order: r.get(5)?,
        r#type: r.get(6)?,
        mode_id: r.get(7)?,
        name: r.get(8)?,
        name_source: r.get(9)?,
        tmux_name: r.get(10)?,
        use_tmux: r.get(11)?,
        channel: r.get(12)?,
        state: r.get(13)?,
        reason: r.get(14)?,
        last_transition_at: r.get(15)?,
        transcript_kind: r.get(16)?,
        transcript_path: r.get(17)?,
        agent_chat_id: r.get(18)?,
        acp_session_id: r.get(19)?,
        model_override: r.get(20)?,
        pinned_at: r.get(21)?,
        initial_prompt: r.get(22)?,
        archived_at: r.get(23)?,
        handoff_summary: r.get(24)?,
        draft_prompt: r.get(25)?,
        draft_config: r.get(26)?,
        spawned_from: r.get(27)?,
        superseded_by: r.get(28)?,
        pr_state: r.get(29)?,
        pr_number: r.get(30)?,
        pr_url: r.get(31)?,
        pr_checked_at: r.get(32)?,
        pr_branch: r.get(33)?,
        pr_error: r.get(34)?,
        pr_error_kind: r.get(35)?,
        mode_icon: r.get(36)?,
        last_activity_at: r.get(37)?,
        last_line: r.get(38)?,
        last_tool_name: r.get(39)?,
        last_tool_detail: r.get(40)?,
        handoff_carry_over: r.get(41)?,
        pr_stale_since: r.get(42)?,
        account_id: r.get(43)?,
        pr_provider: r.get(44)?,
        dir: r.get(45)?,
        cli: r.get(46)?,
        last_turn_ended_at: r.get(47)?,
        last_viewed_at: r.get(48)?,
    })
}

#[allow(dead_code)]
fn select_session(conn: &Connection, id: &str) -> rusqlite::Result<Option<SessionRow>> {
    let sql = format!("SELECT {SESSION_COLS} FROM sessions WHERE id = ?1");
    conn.query_row(&sql, [id], session_from_row).optional()
}

fn select_worktree_sessions(
    conn: &Connection,
    worktree_id: &str,
) -> rusqlite::Result<Vec<SessionRow>> {
    let sql =
        format!("SELECT {SESSION_COLS} FROM sessions WHERE worktreeId = ?1 ORDER BY sortOrder ASC");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map([worktree_id], session_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn select_direct_sessions(
    conn: &Connection,
    project_id: &str,
) -> rusqlite::Result<Vec<SessionRow>> {
    let sql = format!(
        "SELECT {SESSION_COLS} FROM sessions WHERE projectId = ?1 AND worktreeId IS NULL ORDER BY sortOrder ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map([project_id], session_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn select_vibe_sessions(conn: &Connection, vibe_id: &str) -> rusqlite::Result<Vec<SessionRow>> {
    let sql =
        format!("SELECT {SESSION_COLS} FROM sessions WHERE vibeId = ?1 ORDER BY sortOrder ASC");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map([vibe_id], session_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn worktree_from_row(r: &rusqlite::Row) -> rusqlite::Result<WorktreeRow> {
    Ok(WorktreeRow {
        id: r.get(0)?,
        project_id: r.get(1)?,
        name: r.get(2)?,
        branch: r.get(3)?,
        base_branch: r.get(4)?,
        base_sha: r.get(5)?,
        created_at: r.get(6)?,
        pinned_at: r.get(7)?,
        hidden_at: r.get(8)?,
        sort_order: r.get(9)?,
        terminal_seq: r.get(10)?,
        agent_seq: r.get(11)?,
        branch_is_placeholder: r.get(12)?,
        lsp_enabled: r.get(13)?,
        open_files: r.get(14)?,
        name_source: r.get(15)?,
    })
}

fn select_worktrees(conn: &Connection, project_id: &str) -> rusqlite::Result<Vec<WorktreeRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, projectId, name, branch, baseBranch, baseSha, createdAt, pinnedAt, hiddenAt, sortOrder, terminalSeq, agentSeq, branchIsPlaceholder, lspEnabled, openFiles, nameSource FROM worktrees WHERE projectId = ?1 ORDER BY sortOrder ASC",
    )?;
    let rows = stmt
        .query_map([project_id], worktree_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn project_from_row(r: &rusqlite::Row) -> rusqlite::Result<ProjectRow> {
    Ok(ProjectRow {
        id: r.get(0)?,
        absolute_path: r.get(1)?,
        prefix: r.get(2)?,
        is_git: r.get(3)?,
        default_branch: r.get(4)?,
        created_at: r.get(5)?,
        hidden: r.get(6)?,
        direct_session_seq: r.get(7)?,
        next_worktree_num: r.get(8)?,
        lsp_enabled: r.get(9)?,
        open_files: r.get(10)?,
        icon: r.get(11)?,
        icon_placeholder: r.get(12)?,
        pinned_at: r.get(13)?,
    })
}

fn select_project(conn: &Connection, id: &str) -> rusqlite::Result<Option<ProjectRow>> {
    conn.query_row(
        "SELECT id, absolutePath, prefix, isGit, defaultBranch, createdAt, hidden, directSessionSeq, nextWorktreeNum, lspEnabled, openFiles, icon, iconPlaceholder, pinnedAt FROM projects WHERE id = ?1",
        [id],
        project_from_row,
    )
    .optional()
}

fn select_all_projects(conn: &Connection) -> rusqlite::Result<Vec<ProjectRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, absolutePath, prefix, isGit, defaultBranch, createdAt, hidden, directSessionSeq, nextWorktreeNum, lspEnabled, openFiles, icon, iconPlaceholder, pinnedAt FROM projects",
    )?;
    let rows = stmt
        .query_map([], project_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn assemble_project(conn: &Connection, row: &ProjectRow) -> rusqlite::Result<ProjectRecord> {
    let worktree_rows = select_worktrees(conn, &row.id)?;
    let mut worktrees: Vec<WorktreeRecord> = Vec::new();
    for w in &worktree_rows {
        let sessions = select_worktree_sessions(conn, &w.id)?
            .iter()
            .map(row_to_session)
            .collect();
        worktrees.push(row_to_worktree(w, sessions));
    }
    let direct = select_direct_sessions(conn, &row.id)?
        .iter()
        .map(row_to_session)
        .collect();
    Ok(row_to_project(row, worktrees, direct))
}

fn load_all_projects(inner: &Inner) -> HashMap<String, ProjectRecord> {
    let Ok(conn) = inner.conn.lock() else {
        return HashMap::new();
    };
    let Ok(rows) = select_all_projects(&conn) else {
        return HashMap::new();
    };
    let mut map = HashMap::new();
    for row in rows {
        if let Ok(record) = assemble_project(&conn, &row) {
            map.insert(row.id.clone(), record);
        }
    }
    map
}

fn refresh_project(conn: &Connection, id: &str) -> Option<ProjectRecord> {
    let row = select_project(conn, id).ok()??;
    assemble_project(conn, &row).ok()
}

fn assemble_vibe(conn: &Connection, row: &vibes::VibeRow) -> rusqlite::Result<VibeRecord> {
    let chats = select_vibe_sessions(conn, &row.id)?
        .iter()
        .map(row_to_session)
        .collect();
    let default_cli = row.default_cli.parse::<CliId>().unwrap_or(CliId::Claude);
    Ok(VibeRecord {
        id: row.id.clone(),
        name: row.name.clone(),
        icon: row.icon.clone(),
        folder: row.folder.clone(),
        default_cli,
        default_mode_id: row.default_mode_id.clone(),
        default_model: row.default_model.clone(),
        pinned_at: row.pinned_at.clone(),
        created_at: row.created_at.clone(),
        last_activity_at: row.last_activity_at.clone(),
        chats,
    })
}

fn load_all_vibes(inner: &Inner) -> HashMap<String, VibeRecord> {
    let Ok(conn) = inner.conn.lock() else {
        return HashMap::new();
    };
    let Ok(rows) = vibes::select_all_vibes(&conn) else {
        return HashMap::new();
    };
    let mut map = HashMap::new();
    for row in rows {
        if let Ok(record) = assemble_vibe(&conn, &row) {
            map.insert(row.id.clone(), record);
        }
    }
    map
}

fn refresh_vibe(conn: &Connection, id: &str) -> Option<VibeRecord> {
    let row = vibes::select_vibe(conn, id).ok()??;
    assemble_vibe(conn, &row).ok()
}

fn patch_cached_session(
    inner: &Inner,
    home: &HomeId,
    session_id: &str,
    f: impl FnOnce(&mut SessionRecord),
) -> bool {
    match home {
        HomeId::Project(pid) => {
            let mut cache = inner.cache.write().unwrap();
            cache
                .get_mut(pid)
                .and_then(|p| {
                    p.direct_sessions
                        .iter_mut()
                        .chain(p.worktrees.iter_mut().flat_map(|w| w.sessions.iter_mut()))
                        .find(|s| s.id == session_id)
                })
                .map(f)
                .is_some()
        }
        HomeId::Vibe(vid) => {
            let mut vibes = inner.vibes.write().unwrap();
            vibes
                .get_mut(vid)
                .and_then(|v| v.chats.iter_mut().find(|s| s.id == session_id))
                .map(f)
                .is_some()
        }
    }
}

fn refresh_home_cache(conn: &Connection, inner: &Inner, home: &HomeId) {
    match home {
        HomeId::Project(pid) => {
            if let Some(p) = refresh_project(conn, pid) {
                inner.cache.write().unwrap().insert(pid.clone(), p);
            }
        }
        HomeId::Vibe(vid) => {
            if let Some(v) = refresh_vibe(conn, vid) {
                inner.vibes.write().unwrap().insert(vid.clone(), v);
            }
        }
    }
}

/// Write a Vibe and UPSERT its chats in one transaction.
///
/// The chat UPSERT's `DO UPDATE SET` omits `lastActivityAt`, `lastLine`,
/// `lastToolName`, `lastToolDetail`, `lastTurnEndedAt`, and `lastViewedAt` so
/// the single-writer invariant holds without a read-and-merge.
fn write_vibe_full(conn: &Connection, record: &VibeRecord) -> StoreResult<()> {
    let txn = conn.unchecked_transaction()?;
    {
        let row = vibes::VibeRow {
            id: record.id.clone(),
            name: record.name.clone(),
            icon: record.icon.clone(),
            folder: record.folder.clone(),
            default_cli: record.default_cli.as_str().to_string(),
            default_mode_id: record.default_mode_id.clone(),
            default_model: record.default_model.clone(),
            pinned_at: record.pinned_at.clone(),
            created_at: record.created_at.clone(),
            last_activity_at: record.last_activity_at.clone(),
        };
        vibes::upsert_vibe_conn(&txn, &row)?;
        let home = HomeId::Vibe(record.id.clone());
        for s in &record.chats {
            upsert_vibe_session(&txn, s, &home)?;
        }
        // After the upsert, before the removal: removed chats still have rows.
        snapshot_spawn_records(&txn, &home)?;
        if record.chats.is_empty() {
            txn.execute("DELETE FROM sessions WHERE vibeId = ?1", [&record.id])?;
        } else {
            let placeholders: String = (0..record.chats.len())
                .map(|i| format!("?{}", i + 2))
                .collect::<Vec<_>>()
                .join(", ");
            let sql =
                format!("DELETE FROM sessions WHERE vibeId = ?1 AND id NOT IN ({placeholders})");
            let mut params_vec: Vec<&dyn rusqlite::ToSql> =
                Vec::with_capacity(record.chats.len() + 1);
            params_vec.push(&record.id);
            for s in &record.chats {
                params_vec.push(&s.id);
            }
            txn.execute(&sql, params_vec.as_slice())?;
        }
        mark_ended_spawn_records(&txn)?;
    }
    txn.commit()?;
    Ok(())
}

/// Full-replace a project's worktrees/sessions, then upsert the project's own
/// scalar columns. Single transaction (delete-then-reinsert children).
fn write_project_full(conn: &Connection, record: &ProjectRecord) -> StoreResult<()> {
    let txn = conn.unchecked_transaction()?;
    {
        let proj = project_to_row(record);
        txn.execute(
            "INSERT INTO projects (id, absolutePath, prefix, isGit, defaultBranch, createdAt, hidden, directSessionSeq, nextWorktreeNum, lspEnabled, openFiles, icon, iconPlaceholder, pinnedAt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
               absolutePath = excluded.absolutePath,
               prefix = excluded.prefix,
               isGit = excluded.isGit,
               defaultBranch = excluded.defaultBranch,
               createdAt = excluded.createdAt,
               hidden = excluded.hidden,
               directSessionSeq = excluded.directSessionSeq,
               nextWorktreeNum = excluded.nextWorktreeNum,
               lspEnabled = excluded.lspEnabled,
               openFiles = excluded.openFiles,
               icon = excluded.icon,
               iconPlaceholder = excluded.iconPlaceholder,
               pinnedAt = excluded.pinnedAt",
            params![
                proj.id,
                proj.absolute_path,
                proj.prefix,
                proj.is_git,
                proj.default_branch,
                proj.created_at,
                proj.hidden,
                proj.direct_session_seq,
                proj.next_worktree_num,
                proj.lsp_enabled,
                proj.open_files,
                proj.icon,
                proj.icon_placeholder,
                proj.pinned_at
            ],
        )?;

        // Activity fields have a single writer (`update_session_activity`).
        // A save from a cached clone must never rewind them, so remember the
        // stored pair and re-insert the later of stored vs record.
        let stored_activity = read_stored_activity(&txn, &record.id)?;
        let home = HomeId::Project(record.id.clone());
        snapshot_spawn_records(&txn, &home)?;
        txn.execute("DELETE FROM sessions WHERE projectId = ?1", [&record.id])?;
        txn.execute("DELETE FROM worktrees WHERE projectId = ?1", [&record.id])?;

        for w in &record.worktrees {
            let wt = worktree_to_row(w, &record.id);
            txn.execute(
                "INSERT INTO worktrees (id, projectId, name, branch, baseBranch, baseSha, createdAt, pinnedAt, hiddenAt, sortOrder, terminalSeq, agentSeq, branchIsPlaceholder, lspEnabled, openFiles, nameSource)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
                params![
                    wt.id, wt.project_id, wt.name, wt.branch, wt.base_branch, wt.base_sha, wt.created_at,
                    wt.pinned_at, wt.hidden_at, wt.sort_order, wt.terminal_seq, wt.agent_seq, wt.branch_is_placeholder,
                    wt.lsp_enabled,
                    wt.open_files,
                    wt.name_source
                ],
            )?;
            for s in &w.sessions {
                insert_session(&txn, s, &record.id, Some(&w.id), &stored_activity)?;
            }
        }
        for s in &record.direct_sessions {
            insert_session(&txn, s, &record.id, None, &stored_activity)?;
        }
        // Again, so a rename in this save is in the snapshot too.
        snapshot_spawn_records(&txn, &home)?;
        mark_ended_spawn_records(&txn)?;
    }
    txn.commit()?;
    Ok(())
}

/// Activity and unread timestamps currently stored for a project's sessions.
struct StoredActivityRow {
    last_activity_at: Option<String>,
    last_line: Option<String>,
    last_tool_name: Option<String>,
    last_tool_detail: Option<String>,
    last_turn_ended_at: Option<String>,
    last_viewed_at: Option<String>,
}

type StoredActivity = HashMap<String, StoredActivityRow>;

fn read_stored_activity(conn: &Connection, project_id: &str) -> StoreResult<StoredActivity> {
    let mut stmt = conn.prepare(
        "SELECT id, lastActivityAt, lastLine, lastToolName, lastToolDetail, lastTurnEndedAt, lastViewedAt FROM sessions WHERE projectId = ?1",
    )?;
    let rows = stmt.query_map([project_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            StoredActivityRow {
                last_activity_at: r.get(1)?,
                last_line: r.get(2)?,
                last_tool_name: r.get(3)?,
                last_tool_detail: r.get(4)?,
                last_turn_ended_at: r.get(5)?,
                last_viewed_at: r.get(6)?,
            },
        ))
    })?;
    let mut map = HashMap::new();
    for row in rows {
        let (id, pair) = row?;
        map.insert(id, pair);
    }
    Ok(map)
}

fn insert_session(
    conn: &Connection,
    s: &SessionRecord,
    project_id: &str,
    worktree_id: Option<&str>,
    stored_activity: &StoredActivity,
) -> StoreResult<()> {
    let home = HomeId::Project(project_id.to_string());
    let mut row = session_to_row(s, &home, worktree_id);
    if let Some(stored) = stored_activity.get(&s.id) {
        // ISO-8601 strings compare lexicographically.
        if stored.last_activity_at.is_some()
            && stored.last_activity_at.as_deref() > row.last_activity_at.as_deref()
        {
            row.last_activity_at = stored.last_activity_at.clone();
            row.last_line = stored.last_line.clone();
            row.last_tool_name = stored.last_tool_name.clone();
            row.last_tool_detail = stored.last_tool_detail.clone();
        }
        if stored.last_turn_ended_at.is_some()
            && stored.last_turn_ended_at.as_deref() > row.last_turn_ended_at.as_deref()
        {
            row.last_turn_ended_at = stored.last_turn_ended_at.clone();
        }
        if stored.last_viewed_at.is_some()
            && stored.last_viewed_at.as_deref() > row.last_viewed_at.as_deref()
        {
            row.last_viewed_at = stored.last_viewed_at.clone();
        }
    }
    conn.execute(
        "INSERT INTO sessions (id, worktreeId, projectId, vibeId, isMain, sortOrder, type, modeId, name, nameSource, tmuxName, useTmux, channel, state, reason, lastTransitionAt, transcriptKind, transcriptPath, agentChatId, acpSessionId, modelOverride, pinnedAt, initialPrompt, archivedAt, handoffSummary, spawnedFrom, supersededBy, prState, prNumber, prUrl, prCheckedAt, prBranch, prError, prErrorKind, draftPrompt, draftConfig, modeIcon, lastActivityAt, lastLine, lastToolName, lastToolDetail, handoffCarryOver, prStaleSince, accountId, prProvider, dir, cli, lastTurnEndedAt, lastViewedAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43, ?44, ?45, ?46, ?47, ?48, ?49)",
        params![
            row.id, row.worktree_id, row.project_id, row.vibe_id, row.is_main, row.sort_order, row.r#type, row.mode_id,
            row.name, row.name_source, row.tmux_name, row.use_tmux, row.channel, row.state, row.reason,
            row.last_transition_at, row.transcript_kind, row.transcript_path, row.agent_chat_id,
            row.acp_session_id, row.model_override, row.pinned_at, row.initial_prompt, row.archived_at,
            row.handoff_summary, row.spawned_from, row.superseded_by, row.pr_state, row.pr_number,
            row.pr_url, row.pr_checked_at, row.pr_branch, row.pr_error, row.pr_error_kind,
            row.draft_prompt, row.draft_config, row.mode_icon, row.last_activity_at, row.last_line,
            row.last_tool_name, row.last_tool_detail, row.handoff_carry_over, row.pr_stale_since,
            row.account_id, row.pr_provider, row.dir, row.cli, row.last_turn_ended_at, row.last_viewed_at
        ],
    )?;
    Ok(())
}

fn upsert_vibe_session(conn: &Connection, s: &SessionRecord, home: &HomeId) -> StoreResult<()> {
    let row = session_to_row(s, home, None);
    conn.execute(
        "INSERT INTO sessions (id, worktreeId, projectId, vibeId, isMain, sortOrder, type, modeId, name, nameSource, tmuxName, useTmux, channel, state, reason, lastTransitionAt, transcriptKind, transcriptPath, agentChatId, acpSessionId, modelOverride, pinnedAt, initialPrompt, archivedAt, handoffSummary, spawnedFrom, supersededBy, prState, prNumber, prUrl, prCheckedAt, prBranch, prError, prErrorKind, draftPrompt, draftConfig, modeIcon, lastActivityAt, lastLine, lastToolName, lastToolDetail, handoffCarryOver, prStaleSince, accountId, prProvider, dir, cli, lastTurnEndedAt, lastViewedAt)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43, ?44, ?45, ?46, ?47, ?48, ?49)
         ON CONFLICT(id) DO UPDATE SET
           worktreeId = excluded.worktreeId,
           projectId = excluded.projectId,
           vibeId = excluded.vibeId,
           isMain = excluded.isMain,
           sortOrder = excluded.sortOrder,
           type = excluded.type,
           modeId = excluded.modeId,
           name = excluded.name,
           nameSource = excluded.nameSource,
           tmuxName = excluded.tmuxName,
           useTmux = excluded.useTmux,
           channel = excluded.channel,
           state = excluded.state,
           reason = excluded.reason,
           lastTransitionAt = excluded.lastTransitionAt,
           transcriptKind = excluded.transcriptKind,
           transcriptPath = excluded.transcriptPath,
           agentChatId = excluded.agentChatId,
           acpSessionId = excluded.acpSessionId,
           modelOverride = excluded.modelOverride,
           pinnedAt = excluded.pinnedAt,
           initialPrompt = excluded.initialPrompt,
           archivedAt = excluded.archivedAt,
           handoffSummary = excluded.handoffSummary,
           spawnedFrom = excluded.spawnedFrom,
           supersededBy = excluded.supersededBy,
           prState = excluded.prState,
           prNumber = excluded.prNumber,
           prUrl = excluded.prUrl,
           prCheckedAt = excluded.prCheckedAt,
           prBranch = excluded.prBranch,
           prError = excluded.prError,
           prErrorKind = excluded.prErrorKind,
           draftPrompt = excluded.draftPrompt,
           draftConfig = excluded.draftConfig,
           modeIcon = excluded.modeIcon,
           handoffCarryOver = excluded.handoffCarryOver,
           prStaleSince = excluded.prStaleSince,
           accountId = excluded.accountId,
           prProvider = excluded.prProvider,
           dir = excluded.dir,
           cli = excluded.cli",
        params![
            row.id, row.worktree_id, row.project_id, row.vibe_id, row.is_main, row.sort_order, row.r#type, row.mode_id,
            row.name, row.name_source, row.tmux_name, row.use_tmux, row.channel, row.state, row.reason,
            row.last_transition_at, row.transcript_kind, row.transcript_path, row.agent_chat_id,
            row.acp_session_id, row.model_override, row.pinned_at, row.initial_prompt, row.archived_at,
            row.handoff_summary, row.spawned_from, row.superseded_by, row.pr_state, row.pr_number,
            row.pr_url, row.pr_checked_at, row.pr_branch, row.pr_error, row.pr_error_kind,
            row.draft_prompt, row.draft_config, row.mode_icon, row.last_activity_at, row.last_line,
            row.last_tool_name, row.last_tool_detail, row.handoff_carry_over, row.pr_stale_since,
            row.account_id, row.pr_provider, row.dir, row.cli, row.last_turn_ended_at, row.last_viewed_at
        ],
    )?;
    Ok(())
}

pub use global_drafts::{GlobalDraftPatch, GlobalDraftRow};
pub use ordered_lists::OrderedList;
pub use scheduled::{
    CancelOutcome, RecoveryOutcome, ScheduleSnapshot, TerminalRowRefusal, MAX_PENDING_SCHEDULED,
};
pub use tunnel::TunnelStateRow;
