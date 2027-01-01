//! `GET /projects/:id/map` — per-project bulk git facts for the project map.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use tokio::sync::Mutex;
use vst_git::{branch_map, BranchMapCache, GitRunner, WorktreeIn};
use vst_types::rest::projects::{ProjectMapGit, ProjectMapWorktree};

use crate::projects::{ProjectRouteError, ProjectRoutes};

/// Everything `GET /projects/:id/map` keeps between requests.
#[derive(Default)]
pub struct ProjectMapState {
    cache: BranchMapCache,
    /// Orders caller arrivals against run starts.
    seq: AtomicU64,
    flights: Mutex<HashMap<String, Arc<Mutex<ProjectMapFlight>>>>,
}

/// Per-project single-flight state so a caller only shares a run that started after it arrived.
#[derive(Default)]
struct ProjectMapFlight {
    last_started_seq: u64,
    last_result: Option<ProjectMapGit>,
}

impl ProjectRoutes {
    /// Return bulk git facts for all worktrees (including hidden) of `project_id`.
    ///
    /// Unknown projects return `ProjectRouteError::NotFound` (404). Non-git
    /// projects and per-worktree git errors return 200 with the unknown fields
    /// omitted from the JSON.
    pub async fn get_project_map(
        &self,
        project_id: &str,
    ) -> Result<ProjectMapGit, ProjectRouteError> {
        let state = &self.project_map;
        let arrival_seq = state.seq.fetch_add(1, Ordering::SeqCst) + 1;

        let flight_mutex = {
            let mut flights = state.flights.lock().await;
            // A flight nobody else holds has no caller waiting to share its result.
            flights.retain(|_, f| Arc::strong_count(f) > 1);
            flights
                .entry(project_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(ProjectMapFlight::default())))
                .clone()
        };

        let mut flight = flight_mutex.lock().await;
        if flight.last_started_seq >= arrival_seq {
            if let Some(cached) = flight.last_result.as_ref() {
                return Ok(cached.clone());
            }
        }

        let run_started_seq = state.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let project = self.store.get_project(project_id).await.ok_or_else(|| {
            ProjectRouteError::NotFound(format!("Project '{project_id}' not found"))
        })?;

        let wanted: Vec<WorktreeIn> = project
            .worktrees
            .iter()
            .map(|wt| WorktreeIn {
                id: wt.id.clone(),
                path: self.paths.worktree_path(project_id, &wt.id),
                base_branch: (!wt.base_branch.is_empty()).then(|| wt.base_branch.clone()),
                branch: Some(wt.branch.clone()),
            })
            .collect();

        let runner = GitRunner::new();
        let map = branch_map(
            &runner,
            Path::new(&project.absolute_path),
            project.default_branch.as_deref(),
            &wanted,
            &state.cache,
        )
        .await;

        let result = ProjectMapGit {
            project_id: project.id.clone(),
            is_git: map.is_git,
            main_branch: map.main_branch,
            main_sha: map.main_sha,
            worktrees: map
                .worktrees
                .into_iter()
                .map(|w| ProjectMapWorktree {
                    id: w.id,
                    branch: w.branch,
                    head_sha: w.head_sha,
                    ahead: w.ahead,
                    behind: w.behind,
                    fork_sha: w.fork_sha,
                    base_worktree_id: w.base_worktree_id,
                    error: w.error,
                })
                .collect(),
        };

        flight.last_started_seq = run_started_seq;
        flight.last_result = Some(result.clone());

        Ok(result)
    }
}
