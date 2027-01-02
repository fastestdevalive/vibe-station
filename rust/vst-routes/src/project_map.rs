//! `GET /projects/:id/map` — per-project bulk git facts for the project map.

use std::path::Path;

use vst_git::{branch_map, BranchMapCache, GitRunner, WorktreeIn};
use vst_types::rest::projects::{ProjectMapGit, ProjectMapWorktree};

use crate::flight::SharedFlight;
use crate::projects::{ProjectRouteError, ProjectRoutes};

/// Everything `GET /projects/:id/map` keeps between requests.
#[derive(Default)]
pub struct ProjectMapState {
    cache: BranchMapCache,
    flights: SharedFlight<String, ProjectMapGit, ProjectRouteError>,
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
        let project_id_owned = project_id.to_string();

        state
            .flights
            .run(project_id_owned, || async move {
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

                Ok(ProjectMapGit {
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
                })
            })
            .await
    }
}
