//! `routes/open.ts` — open project by path and navigate.
//!
//! Ports `daemon/src/routes/open.ts` (140 LOC) into Rust:
//! - `POST /open` (upsert a project by path and navigate the Tauri window to it).
//!
//! Contract:
//! - Body: { path: String }
//! - 200: { projectId: String }
//! - 400: { error: "path_not_found" | "path_not_directory" | "invalid_path", detail?: String }
//! - 500: { error: "internal_error" }
//!
//! Also maintains a 3-second navigate replay buffer so clients that connect shortly after
//! POST /open receive the navigate message.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use vst_git::git::{detect_default_branch, is_git_repo};
use vst_git::paths::Paths;
use vst_git::prefix::{generate_project_prefix, make_unique_prefix};
use vst_git::slugify::{is_safe_project_id, slugify};
use vst_store::StoreHandle;
use vst_types::domain::ProjectRecord;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::open::{OpenAs, OpenBody, OpenChoiceNeeded, OpenResult};

use crate::projects::serialize_project;
use crate::sessions::now_iso;

/// Errors surfaced by `POST /open`.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum OpenRouteError {
    #[error("invalid_path: {0}")]
    InvalidPath(String),
    #[error("path_not_found")]
    PathNotFound,
    #[error("path_not_directory")]
    PathNotDirectory,
    #[error("open_choice_needed")]
    ChoiceNeeded(Box<OpenChoiceNeeded>),
    #[error("open_inside_worktree")]
    OpenInsideWorktree,
    #[error("no_containing_project")]
    NoContainingProject,
    #[error("internal_error: {0}")]
    Internal(String),
}

impl OpenRouteError {
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::InvalidPath(_) => "invalid_path",
            Self::PathNotFound => "path_not_found",
            Self::PathNotDirectory => "path_not_directory",
            Self::ChoiceNeeded(_) => "open_choice_needed",
            Self::OpenInsideWorktree => "open_inside_worktree",
            Self::NoContainingProject => "no_containing_project",
            Self::Internal(_) => "internal_error",
        }
    }

    pub fn detail(&self) -> Option<String> {
        match self {
            Self::InvalidPath(d) if !d.is_empty() => Some(d.clone()),
            _ => None,
        }
    }
}

/// Target carried by `ServerEvent::Navigate` and the 3s reconnect replay buffer.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NavigateTarget {
    pub project_id: Option<String>,
    pub worktree_id: Option<String>,
    pub dir: Option<String>,
    pub space_id: Option<String>,
}

/// Navigate replay state (replays navigate event to newly connected clients within 3s).
#[derive(Clone, Debug)]
struct NavigateReplay {
    target: NavigateTarget,
    expires_at: Instant,
}

/// Handler for `POST /open`.
#[derive(Clone)]
pub struct OpenRoutes {
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub paths: Paths,
    last_navigate: Arc<Mutex<Option<NavigateReplay>>>,
}

impl OpenRoutes {
    pub fn new(store: StoreHandle, broadcaster: Broadcaster) -> Self {
        Self {
            store,
            broadcaster,
            paths: Paths::default(),
            last_navigate: Arc::new(Mutex::new(None)),
        }
    }

    pub fn with_paths(mut self, paths: Paths) -> Self {
        self.paths = paths;
        self
    }

    /// Replay any recent navigate event if not expired.
    pub fn replay_navigate(&self) -> Option<NavigateTarget> {
        let guard = self.last_navigate.lock().unwrap();
        if let Some(ref replay) = *guard {
            if Instant::now() < replay.expires_at {
                return Some(replay.target.clone());
            }
        }
        None
    }

    pub fn emit_navigate(&self, target: NavigateTarget, new_window: bool) {
        let replay = NavigateReplay {
            target: target.clone(),
            expires_at: Instant::now() + Duration::from_secs(3),
        };
        *self.last_navigate.lock().unwrap() = Some(replay);
        self.broadcaster.send(ServerEvent::Navigate {
            project_id: target.project_id,
            worktree_id: target.worktree_id,
            dir: target.dir,
            space_id: target.space_id,
            new_window,
        });
    }

    /// `POST /open`
    pub async fn open(&self, body: OpenBody) -> Result<OpenResult, OpenRouteError> {
        let raw_path = body.path.trim();
        if raw_path.is_empty() {
            return Err(OpenRouteError::InvalidPath(String::new()));
        }

        let path = Path::new(raw_path);
        if !path.is_absolute() {
            return Err(OpenRouteError::InvalidPath(
                "Path must be absolute".to_string(),
            ));
        }

        let metadata = match tokio::fs::metadata(path).await {
            Ok(m) => m,
            Err(_) => {
                // R5: a missing path errors by default; `--force-create` creates it instead.
                if body.force_create {
                    tokio::fs::create_dir_all(path)
                        .await
                        .map_err(|e| OpenRouteError::Internal(e.to_string()))?;
                    tokio::fs::metadata(path)
                        .await
                        .map_err(|e| OpenRouteError::Internal(e.to_string()))?
                } else {
                    return Err(OpenRouteError::PathNotFound);
                }
            }
        };

        if !metadata.is_dir() {
            return Err(OpenRouteError::PathNotDirectory);
        }

        let canon_p = tokio::fs::canonicalize(path)
            .await
            .map_err(|e| OpenRouteError::Internal(e.to_string()))?;

        // Upsert: return existing project if already registered by absolute_path or canonical path
        let all_projects = self.store.get_all_projects().await;
        let mut canon_projects: Vec<(&ProjectRecord, PathBuf)> =
            Vec::with_capacity(all_projects.len());
        for proj in &all_projects {
            let canon_proj = std::fs::canonicalize(&proj.absolute_path).ok();
            if proj.absolute_path == raw_path || canon_proj.as_ref() == Some(&canon_p) {
                let project_id = proj.id.clone();
                let is_git = proj.is_git;
                self.emit_navigate(
                    NavigateTarget {
                        project_id: Some(project_id.clone()),
                        ..Default::default()
                    },
                    true,
                );
                return Ok(OpenResult {
                    project_id,
                    is_git,
                    worktree_id: None,
                    dir: None,
                });
            }
            if let Some(cp) = canon_proj {
                canon_projects.push((proj, cp));
            }
        }

        // Check worktree containment first, then longest project prefix.
        struct Candidate {
            project_id: String,
            project_name: String,
            is_git: bool,
            worktree_id: Option<String>,
            dir: String,
            scope_root: PathBuf,
        }

        let mut candidate: Option<Candidate> = None;
        'wt_search: for proj in &all_projects {
            for wt in &proj.worktrees {
                let wt_path = self.paths.worktree_path(&proj.id, &wt.id);
                if let Ok(canon_wt) = std::fs::canonicalize(&wt_path) {
                    if let Ok(rel) = canon_p.strip_prefix(&canon_wt) {
                        if body.open_as == Some(OpenAs::Project) {
                            return Err(OpenRouteError::OpenInsideWorktree);
                        }
                        let dir = rel_to_slash(rel);
                        if dir.is_empty() {
                            self.emit_navigate(
                                NavigateTarget {
                                    project_id: Some(proj.id.clone()),
                                    worktree_id: Some(wt.id.clone()),
                                    ..Default::default()
                                },
                                true,
                            );
                            return Ok(OpenResult {
                                project_id: proj.id.clone(),
                                is_git: proj.is_git,
                                worktree_id: Some(wt.id.clone()),
                                dir: None,
                            });
                        }
                        candidate = Some(Candidate {
                            project_id: proj.id.clone(),
                            project_name: proj.id.clone(),
                            is_git: proj.is_git,
                            worktree_id: Some(wt.id.clone()),
                            dir,
                            scope_root: canon_wt,
                        });
                        break 'wt_search;
                    }
                }
            }
        }

        if candidate.is_none() {
            let mut best: Option<(&ProjectRecord, PathBuf, String, usize)> = None;
            for (proj, canon_proj) in &canon_projects {
                if let Ok(rel) = canon_p.strip_prefix(canon_proj) {
                    let depth = canon_proj.components().count();
                    let replace = best
                        .as_ref()
                        .map(|(_, best_p, _, best_d)| {
                            depth > *best_d
                                || (depth == *best_d
                                    && canon_proj.as_os_str().len() > best_p.as_os_str().len())
                        })
                        .unwrap_or(true);
                    if replace {
                        best = Some((proj, canon_proj.clone(), rel_to_slash(rel), depth));
                    }
                }
            }
            if let Some((proj, canon_proj, dir, _)) = best {
                candidate = Some(Candidate {
                    project_id: proj.id.clone(),
                    project_name: proj.id.clone(),
                    is_git: proj.is_git,
                    worktree_id: None,
                    dir,
                    scope_root: canon_proj,
                });
            }
        }

        if let Some(cand) = candidate {
            match body.open_as {
                Some(OpenAs::Auto) => {
                    let submodule = has_submodule_marker(&cand.scope_root, &canon_p);
                    return Err(OpenRouteError::ChoiceNeeded(Box::new(OpenChoiceNeeded {
                        error: "open_choice_needed".to_string(),
                        project_id: cand.project_id,
                        project_name: cand.project_name,
                        worktree_id: cand.worktree_id,
                        dir: cand.dir,
                        submodule,
                    })));
                }
                Some(OpenAs::Folder) => {
                    self.emit_navigate(
                        NavigateTarget {
                            project_id: Some(cand.project_id.clone()),
                            worktree_id: cand.worktree_id.clone(),
                            dir: Some(cand.dir.clone()),
                            space_id: None,
                        },
                        true,
                    );
                    return Ok(OpenResult {
                        project_id: cand.project_id,
                        is_git: cand.is_git,
                        worktree_id: cand.worktree_id,
                        dir: Some(cand.dir),
                    });
                }
                Some(OpenAs::Project) | None => {}
            }
        } else if body.open_as == Some(OpenAs::Folder) {
            return Err(OpenRouteError::NoContainingProject);
        }

        // Register new project
        let display_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(raw_path);

        let id = slugify(display_name);
        if !is_safe_project_id(&id) {
            return Err(OpenRouteError::InvalidPath(
                "Could not derive a safe project id".to_string(),
            ));
        }

        let prefix_taken = |pfx: &str| all_projects.iter().any(|proj| proj.prefix == pfx);
        let base_pfx = generate_project_prefix(&id);
        let prefix = make_unique_prefix(&base_pfx, &prefix_taken)
            .map_err(|e| OpenRouteError::Internal(e.to_string()))?;

        let is_git = is_git_repo(raw_path).await;
        let default_branch = if is_git {
            detect_default_branch(raw_path).await
        } else {
            None
        };

        // Handle id collision: find a free one by appending a counter
        let mut final_id = id.clone();
        let mut counter = 2;
        while self.store.get_project(&final_id).await.is_some() {
            final_id = format!("{id}-{counter}");
            counter += 1;
            if !is_safe_project_id(&final_id) {
                return Err(OpenRouteError::InvalidPath(
                    "Could not derive a safe project id after deduplication".to_string(),
                ));
            }
        }

        let record = ProjectRecord {
            id: final_id.clone(),
            absolute_path: raw_path.to_string(),
            prefix,
            is_git,
            default_branch,
            created_at: now_iso(),
            hidden: None,
            direct_sessions: vec![],
            direct_session_seq: Some(0),
            worktrees: vec![],
            next_worktree_num: Some(1),
            lsp_enabled: None,
            open_files: vec![],
            icon: crate::project_icon::detect_project_icon(raw_path).await,
            icon_placeholder: None,
            pinned_at: None,
        };

        if let Err(e) = self.store.add_project(record.clone()).await {
            // Race: another request added same id / path — try to find by path again
            let race_projects = self.store.get_all_projects().await;
            if let Some(race_existing) = race_projects.iter().find(|p| p.absolute_path == raw_path)
            {
                self.emit_navigate(
                    NavigateTarget {
                        project_id: Some(race_existing.id.clone()),
                        ..Default::default()
                    },
                    true,
                );
                return Ok(OpenResult {
                    project_id: race_existing.id.clone(),
                    is_git: race_existing.is_git,
                    worktree_id: None,
                    dir: None,
                });
            }
            return Err(OpenRouteError::Internal(format!(
                "Failed to add project: {e}"
            )));
        }

        let api_project = serialize_project(&record);
        if let Ok(val) = serde_json::to_value(&api_project) {
            if let Some(map) = val.as_object() {
                self.broadcaster.send(ServerEvent::ProjectCreated {
                    project: map.clone(),
                });
            }
        }

        self.emit_navigate(
            NavigateTarget {
                project_id: Some(record.id.clone()),
                ..Default::default()
            },
            true,
        );
        Ok(OpenResult {
            project_id: record.id,
            is_git: record.is_git,
            worktree_id: None,
            dir: None,
        })
    }
}

fn rel_to_slash(rel: &Path) -> String {
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn has_submodule_marker(scope_root: &Path, target: &Path) -> bool {
    let mut cur = target;
    while cur != scope_root {
        let dot_git = cur.join(".git");
        if let Ok(meta) = std::fs::symlink_metadata(&dot_git) {
            if meta.is_file() {
                return true;
            }
        }
        match cur.parent() {
            Some(p) if p.starts_with(scope_root) => cur = p,
            _ => break,
        }
    }
    false
}
