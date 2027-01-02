//! `routes/worktrees.ts` — worktrees CRUD, tree, files, diff, pr, disk-usage.
//!
//! Ports `daemon/src/routes/worktrees.ts` (1574 LOC, 21 routes) into Rust:
//! - `GET /worktrees` (list worktrees, optional project filter)
//! - `POST /worktrees` (create worktree + main session)
//! - `PATCH /worktrees/:id/pin` (toggle pinned_at)
//! - `PATCH /worktrees/:id/hide` (toggle hidden_at)
//! - `PATCH /worktrees/:id/rename` (cosmetic rename)
//! - `PATCH /worktrees/:id/reorder` (sort order)
//! - `POST /worktrees/:id/done` (release sessions, set agents to done, terminals to exited)
//! - `DELETE /worktrees/:id` (opt-in enforceDone guard, release sessions, purge checkout)
//! - `GET /worktrees/disk-usage` (filesystem stats and worktree directory usages)
//! - `GET /worktrees/:id/tree` (lazy directory listing with ignore filter)
//! - `GET /worktrees/:id/file-list` (flat file listing via ripgrep/walk)
//! - `GET /worktrees/:id/files/*` (serve file contents / images / binary detection / etag)
//! - `GET /worktrees/:id/diff/*` (local / branch / commit diff with etag and size limits)
//! - `GET /worktrees/:id/changed-paths` (local / branch / commit changed paths with numstat)
//! - `GET /worktrees/:id/diffstat` (branch diffstat insertions/deletions)
//! - `GET /worktrees/:id/commits` (commit log with first-parent diffstat and full body)
//! - `GET /worktrees/:id/submodules` (top-level submodules)
//! - `GET /worktrees/:id/pr` (forge PR/MR lookup for worktree branch)
//! - `POST /worktrees/:id/open-file` (enqueue file open + broadcast)
//! - `GET /worktrees/:id/pending-file-opens` (get queued file opens)
//! - `DELETE /worktrees/:id/pending-file-opens` (clear queued file opens)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::process::Command;

use crate::flight::SharedFlight;
use crate::untracked_numstat::count_untracked_numstat;
use vst_agents::json_agent_chat::{start_json_create_turn, StartJsonCreateTurnOpts};
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_agents::prompt_builder::{
    build_prompt, resolve_self_name, wants_project_icon, BuildPromptInput,
};
use vst_agents::resolve_plugin;
use vst_git::branch_validator::{branch_exists_in_repo, validate_branch};
use vst_git::git::{
    branch_exists, get_diff_stat_in_dir, list_commits_in_dir, parse_numstat_z, resolve_base_sha,
    resolve_parent_sha, resolve_submodule_dir, rev_parse, submodule_pin_at, worktree_remove,
    DiffStat as GitDiffStat, GitRunner, PathNumstat, SubmoduleDirError,
};
use vst_git::naming::slugify_prompt;
use vst_git::paths::Paths;
use vst_git::session_id::{generate_session_id, tmux_name_for_session};
use vst_git::submodule_range::{
    classify_pin, list_submodules_ranged, BaseKind, BaseSpec, PinState,
};
use vst_git::worktree_service::{
    create_worktree_record, in_worktree_list_scope, CreateWorktreeOpts,
};
use vst_lifecycle::channel::resolve_channel;
use vst_proc::resolve_use_tmux::resolve_use_tmux;
use vst_proc::tmux::Tmux;
use vst_scm::{
    pr_error_message, unsupported_message, AccountMergedOutcome, ForgePrState, Multi,
    PollBatchOutcome, RemoteClass, RemoteProbeError,
};
use vst_store::{StoreError, StoreHandle};
use vst_types::artifacts::ScopeKey;
use vst_types::domain::{
    Channel, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord, SessionType,
    WorktreeRecord,
};
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::projects::TreeEntry;
use vst_types::rest::shared::Worktree;
use vst_types::rest::worktrees::{
    ChangedPath, CommitLogEntry, CommitsResult, CreateWorktreeBody, DiffStat, DiffStatsSnapshot,
    DiskDevice, DiskUsage, FileListResult, FileSearchResult, FileStat, GutterResult, OpenFileBody,
    OpenFilesBody, OpenFilesResult, PatchWorktreeResult, PatchWorktreeToggleBody, PendingFileOpens,
    PrErrorReason, PrInfo, PrInfoState, PrLookupResult, RenameWorktreeBody, RenameWorktreeResult,
    ReorderWorktreeBody, ReorderWorktreeResult, ResolveLinkBody, ResolveLinkResult,
    ResolveRefsBody, ResolveRefsResult, SearchResult, SubmoduleBase, SubmoduleBaseKind,
    SubmoduleInfo, SubmoduleStatus, SubmodulesResult, WorktreeDoneResult, WorktreeOrderBody,
    WorktreeOrderResult, WorktreeUsage,
};
use vst_types::ws::WatchScope;
use vst_ws::services::file_list::FileList;
use vst_ws::services::file_search::{index_key, FileSearchIndex};
use vst_ws::services::ignore_filter::load_always_show;
use vst_ws::services::pending_file_opens::PendingFileOpens as PendingFileOpensQueue;
use vst_ws::services::tree_list::list_tree_dir;

use crate::artifact_gate::{
    artifact_open_path, confine_only, gate_read, lexical_or_absolute, GateError, Gated,
};
use crate::file_stat::{self, StatError};
use crate::modes::{
    json_unsupported_for_cli, load_modes, mode_not_found_message, resolve_effective_default_channel,
};
use crate::resolve_link::{compose_refs, ResolveLinkError};
use crate::session_teardown::{
    begin_spawn, detached, direct_pty_registry, finish_spawn, purge_removed_rows,
    release_and_mark_done, release_runtime, teardown_session, DirectPtys, LiveSessions,
};
use crate::sessions::now_iso;
use crate::sessions::{serialize_session, spawn_session, SpawnSessionOpts};
use crate::settings::load_default_channel_overrides;
use vst_agents::agent_setup::{resolve_create_setup, CreateSetupError, ResolvedCreateSetup};

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct PatchWorktreeLspEnabledBody {
    pub enabled: bool,
}

pub const MAX_DIFF_BYTES: usize = 512 * 1024;
pub const COMMIT_SHA_RE: &str = "^[0-9a-fA-F]{7,40}$";
/// Cap on the number of "added" line markers `gutter()` returns for a large
/// untracked file — that branch previously had no limit at all (unlike
/// `search()`'s explicit match cap), so a huge untracked/generated file
/// produced an unbounded response on every open or debounced re-fetch.
pub const GUTTER_MAX_LINES: u32 = 20_000;

/// Checks if string matches COMMIT_SHA_RE (7-40 hex chars).
pub fn is_valid_commit_sha(s: &str) -> bool {
    let len = s.len();
    (7..=40).contains(&len) && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// Serialize a `WorktreeRecord` to the REST `Worktree` shape (pure/sync;
/// `permission_choice` defaults to `Inherit` — use `serialize_worktree_with_store`
/// wherever a `StoreHandle` is available).
pub fn serialize_worktree(project_id: &str, w: &WorktreeRecord) -> Worktree {
    let main_session_id = w.sessions.iter().find(|s| s.is_main).map(|s| s.id.clone());
    Worktree {
        id: w.id.clone(),
        project_id: project_id.to_string(),
        name: w.name.clone(),
        branch: w.branch.clone(),
        branch_is_placeholder: w.branch_is_placeholder.unwrap_or(false),
        base_branch: w.base_branch.clone(),
        base_sha: w.base_sha.clone(),
        created_at: w.created_at.clone(),
        pinned_at: w.pinned_at.clone(),
        hidden_at: w.hidden_at.clone(),
        sort_order: w.sort_order,
        main_session_id,
        lsp_enabled: w.lsp_enabled.unwrap_or(false),
        permission_choice: vst_types::PermissionChoice::Inherit,
        permission_clamped: None,
    }
}

/// Shared worktree serializer that populates `permission_choice` from `store`
/// so every `GET` and `worktree:updated` emitter preserves it.
pub async fn serialize_worktree_with_store(
    store: &StoreHandle,
    project_id: &str,
    w: &WorktreeRecord,
) -> Worktree {
    let mut wt = serialize_worktree(project_id, w);
    wt.permission_choice = store
        .get_worktree_permission_choice(&w.id)
        .await
        .unwrap_or(vst_types::PermissionChoice::Inherit);
    wt
}

/// Replace host checkout paths in an error message with `<worktree>` so route
/// bodies never leak absolute paths. The unredacted text is logged once.
fn redact_paths(msg: &str, roots: &[&Path]) -> String {
    tracing::warn!(error = %msg, "git route error (unredacted)");
    let mut out = msg.to_string();
    for root in roots {
        let mut forms = vec![root.to_string_lossy().to_string()];
        if let Ok(canon) = std::fs::canonicalize(root) {
            let c = canon.to_string_lossy().to_string();
            if !forms.contains(&c) {
                forms.push(c);
            }
        }
        // Longest first so a canonical prefix is not half-replaced.
        forms.sort_by_key(|f| std::cmp::Reverse(f.len()));
        for f in forms.into_iter().filter(|f| !f.is_empty()) {
            out = out.replace(&f, "<worktree>");
        }
    }
    out
}

/// Resolve a relative or absolute path inside a worktree root, asserting it stays inside.
pub fn resolve_inside_worktree(
    wt_path: &Path,
    file_path: &str,
) -> Result<PathBuf, WorktreeRouteError> {
    let target = if Path::new(file_path).is_absolute() {
        PathBuf::from(file_path)
    } else {
        wt_path.join(file_path)
    };

    // Normalize path by resolving components
    let mut normalized = PathBuf::new();
    for comp in target.components() {
        match comp {
            std::path::Component::Prefix(p) => normalized.push(p.as_os_str()),
            std::path::Component::RootDir => normalized.push(std::path::MAIN_SEPARATOR.to_string()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            std::path::Component::Normal(n) => normalized.push(n),
        }
    }

    let mut root_norm = PathBuf::new();
    for comp in wt_path.components() {
        match comp {
            std::path::Component::Prefix(p) => root_norm.push(p.as_os_str()),
            std::path::Component::RootDir => root_norm.push(std::path::MAIN_SEPARATOR.to_string()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                root_norm.pop();
            }
            std::path::Component::Normal(n) => root_norm.push(n),
        }
    }

    if normalized != root_norm && !normalized.starts_with(&root_norm) {
        return Err(WorktreeRouteError::AccessDenied(
            "Access denied: path traversal attempt".to_string(),
        ));
    }

    Ok(normalized)
}

/// Gate failure -> route error (`NotFound` keeps the 404 of a missing path).
fn gate_to_route_error(e: GateError) -> WorktreeRouteError {
    match e {
        GateError::NotFound => WorktreeRouteError::NotFound("Path not found".to_string()),
        GateError::Denied(m) => WorktreeRouteError::AccessDenied(m),
    }
}

fn gate_not_found(e: GateError, file_path: &str) -> WorktreeRouteError {
    match e {
        GateError::NotFound => WorktreeRouteError::NotFound(format!("File not found: {file_path}")),
        other => gate_to_route_error(other),
    }
}

/// Parse `git status -z --porcelain=v1` stdout.
pub fn parse_porcelain_z(stdout: &str) -> Vec<ChangedPathEntry> {
    let mut entries = Vec::new();
    let records: Vec<&str> = stdout.split('\0').collect();
    let mut i = 0;
    while i < records.len() {
        let rec = records[i];
        if rec.len() < 3 {
            i += 1;
            continue;
        }
        let x = rec.chars().next().unwrap_or(' ');
        let y = rec.chars().nth(1).unwrap_or(' ');
        let path_part = &rec[3..];
        if path_part.is_empty() {
            i += 1;
            continue;
        }
        let status = if x == '?' {
            "?".to_string()
        } else if x != ' ' {
            x.to_string()
        } else {
            y.to_string()
        };
        entries.push(ChangedPathEntry {
            path: path_part.to_string(),
            status,
        });
        if x == 'R' || x == 'C' {
            i += 2;
        } else {
            i += 1;
        }
    }
    entries
}

/// Parse `git diff -z --name-status <mergeBase>` stdout.
pub fn parse_branch_name_status(stdout: &str) -> Vec<ChangedPathEntry> {
    let mut result = Vec::new();
    let tokens: Vec<&str> = stdout.split('\0').filter(|s| !s.is_empty()).collect();
    let mut i = 0;
    while i < tokens.len() {
        let status_token = tokens[i];
        let status_char = status_token.chars().next();
        let Some(status_char) = status_char else {
            i += 1;
            continue;
        };
        if status_char == 'R' || status_char == 'C' {
            if let Some(&new_path) = tokens.get(i + 2) {
                result.push(ChangedPathEntry {
                    path: new_path.to_string(),
                    status: if status_char == 'C' {
                        "M".to_string()
                    } else {
                        "R".to_string()
                    },
                });
            }
            i += 3;
        } else {
            if let Some(&path_part) = tokens.get(i + 1) {
                let mapped = match status_char {
                    'T' | 'U' => "M".to_string(),
                    c => c.to_string(),
                };
                result.push(ChangedPathEntry {
                    path: path_part.to_string(),
                    status: mapped,
                });
            }
            i += 2;
        }
    }
    result
}

#[derive(Debug, Clone, PartialEq)]
pub struct ChangedPathEntry {
    pub path: String,
    pub status: String,
}

pub fn merge_numstat(
    entries: Vec<ChangedPathEntry>,
    numstat: HashMap<String, PathNumstat>,
) -> Vec<ChangedPath> {
    entries
        .into_iter()
        .map(|entry| {
            let stat = numstat.get(&entry.path);
            let (insertions, deletions) = match stat {
                Some(s) => (
                    s.insertions.map(|v| v as i64),
                    s.deletions.map(|v| v as i64),
                ),
                None => (None, None),
            };
            ChangedPath {
                path: entry.path,
                status: entry.status,
                insertions,
                deletions,
                mtime_ms: None,
            }
        })
        .collect()
}

pub async fn run_numstat_cmd(wt_path: &Path, diff_args: &[&str]) -> HashMap<String, PathNumstat> {
    let mut args = vec!["diff", "--numstat", "-z"];
    args.extend_from_slice(diff_args);
    let runner = GitRunner::new();
    let Ok(stdout) = runner.run_raw(&args, Some(wt_path)).await else {
        return HashMap::new();
    };
    parse_numstat_z(&stdout)
}

const BASE_FORK_POINT_ERROR: &str = "Could not resolve base branch fork point";
const DEFAULT_FORK_POINT_ERROR: &str = "Could not resolve default branch fork point";

/// The fork point a worktree's "branch" views compare against, resolved in
/// `repo_dir`. `base` is the query param: absent means the worktree's base
/// branch (falling back to its stored `base_sha`), `"default"` means the
/// project's default branch, which never falls back to `base_sha`. An
/// unresolvable fork point is an error.
async fn required_fork_point(
    project: &ProjectRecord,
    worktree: &WorktreeRecord,
    repo_dir: &str,
    base: Option<&str>,
    redact: &[&Path],
) -> Result<String, WorktreeRouteError> {
    let (branch, fallback, missing) = match base {
        None => (
            Some(worktree.base_branch.as_str()),
            Some(worktree.base_sha.as_str()),
            BASE_FORK_POINT_ERROR,
        ),
        Some("default") => (
            project
                .default_branch
                .as_deref()
                .map(|b| b.strip_prefix("origin/").unwrap_or(b)),
            None,
            DEFAULT_FORK_POINT_ERROR,
        ),
        Some(_) => {
            return Err(WorktreeRouteError::Validation(
                "Unsupported base; only 'default' is supported".to_string(),
            ))
        }
    };
    let unresolved = || WorktreeRouteError::Unprocessable(missing.to_string());
    let branch = branch.ok_or_else(unresolved)?;
    resolve_base_sha(repo_dir, Some(branch), fallback)
        .await
        .map_err(|e| WorktreeRouteError::Internal(redact_paths(&e.to_string(), redact)))?
        .ok_or_else(unresolved)
}

/// [`required_fork_point`] for views that stay quiet without a `base`: the
/// plain request reads a failure as "no fork point", an explicit one errors.
async fn quiet_fork_point(
    project: &ProjectRecord,
    worktree: &WorktreeRecord,
    repo_dir: &str,
    base: Option<&str>,
    redact: &[&Path],
) -> Result<Option<String>, WorktreeRouteError> {
    match required_fork_point(project, worktree, repo_dir, base, redact).await {
        Ok(sha) => Ok(Some(sha)),
        Err(_) if base.is_none() => Ok(None),
        Err(e) => Err(e),
    }
}

/// Resolve an optional `submodule` query param (a repo-relative path, exactly
/// as in `GET .../submodules` `path`) to its checkout dir. `None` means "the
/// checkout root" (no submodule). Returns an error message for the caller to
/// map to a 422 — `NotFound` for unknown / `..` / absolute paths ("Unknown
/// submodule"), `NotInitialized` for a gitlink whose checkout dir is empty
/// ("Submodule not initialized", and which must never fall through to the main
/// repo's history/diff). Shared by the worktree and project route scopes.
pub(crate) async fn resolve_submodule_dir_route(
    root: &Path,
    submodule: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    let Some(sub) = submodule else {
        return Ok(None);
    };
    match resolve_submodule_dir(root.to_str().unwrap_or(""), sub).await {
        Ok(dir) => Ok(Some(dir)),
        Err(SubmoduleDirError::NotFound) => Err("Unknown submodule".to_string()),
        Err(SubmoduleDirError::NotInitialized) => Err("Submodule not initialized".to_string()),
    }
}

pub use crate::file_serving::{compute_etag, read_file_response, FileResponse, FileServingError};

/// Worktree route errors mapped to HTTP status codes.
#[derive(Clone, Debug, thiserror::Error)]
pub enum WorktreeRouteError {
    #[error("Validation error: {0}")]
    Validation(String),
    #[error("Worktree '{0}' not found")]
    NotFound(String),
    #[error("Conflict: {0}")]
    Conflict(String),
    #[error("Access denied: {0}")]
    AccessDenied(String),
    #[error("Unprocessable entity: {0}")]
    Unprocessable(String),
    #[error("Worktree not done: {sessions:?}")]
    WorktreeNotDone { sessions: Vec<String> },
    #[error("Project is not a git repository")]
    NotGit,
    #[error("{0}")]
    AskUnsupported(String),
    #[error("Service unavailable: {0}")]
    ServiceUnavailable(String),
    #[error("Internal server error: {0}")]
    Internal(String),
    /// A typed account refusal (404/409/400, see `AccountProblem`).
    #[error("{0}")]
    Account(crate::account_sessions::AccountProblem),
}

impl From<crate::search_util::RgSearchError> for WorktreeRouteError {
    fn from(e: crate::search_util::RgSearchError) -> Self {
        match e {
            crate::search_util::RgSearchError::NotFound => {
                WorktreeRouteError::ServiceUnavailable("ripgrep_unavailable".into())
            }
            crate::search_util::RgSearchError::ProcessError(msg) => {
                WorktreeRouteError::Internal(msg)
            }
        }
    }
}

/// Error from the shared git gate shared by both worktree-creation paths.
pub(crate) enum GitGateError {
    NotGit,
    Internal(String),
}

/// R11 git gate shared by `WorktreeRoutes::create_worktree` and
/// `SessionRoutes::start_new_worktree` — the two distinct code paths that can
/// create a worktree. Both must hard-fail on a non-git project, but a project
/// git-init'd out-of-band since registration must not require re-adding: re-check
/// `is_git_repo` on the attempt that would otherwise fail, self-heal the
/// remembered `is_git`/`default_branch` if it now is, and proceed. Returns the
/// (possibly updated) project so the caller uses the fresh `is_git`/branch.
pub(crate) async fn ensure_git_project(
    store: &StoreHandle,
    project: &ProjectRecord,
) -> Result<ProjectRecord, GitGateError> {
    if project.is_git {
        return Ok(project.clone());
    }
    if vst_git::git::is_git_repo(&project.absolute_path).await {
        let redetected = vst_git::git::detect_default_branch(&project.absolute_path).await;
        let id_clone = project.id.clone();
        store
            .mutate_project(&id_clone, move |p| {
                p.is_git = true;
                p.default_branch = redetected
                    .or_else(|| p.default_branch.clone())
                    .or_else(|| Some("main".to_string()));
                Ok(p.clone())
            })
            .await
            .map_err(|e| GitGateError::Internal(e.to_string()))
    } else {
        Err(GitGateError::NotGit)
    }
}

/// Undo a worktree that was just created (checkout, branch and record), so the
/// same request can be retried.
pub(crate) async fn discard_new_worktree(
    store: &StoreHandle,
    project: &ProjectRecord,
    worktree: &WorktreeRecord,
    tmux: &Tmux,
    direct_ptys: &DirectPtys,
    paths: &Paths,
) {
    let _ = vst_git::rollback::rollback_worktree_create(
        project,
        worktree,
        tmux,
        &direct_pty_registry(direct_ptys),
        paths,
    )
    .await;
    let wt_id = worktree.id.clone();
    let _ = store
        .mutate_project(&project.id, move |p| {
            p.worktrees.retain(|w| w.id != wt_id);
            Ok(p.clone())
        })
        .await;
}

/// Key for sharing `changed-paths` computations across clients (excludes `dir`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct WorktreeChangedPathsKey {
    wt_id: String,
    scope: String,
    sha: Option<String>,
    submodule: Option<String>,
    base: Option<String>,
}

/// WorktreeRoutes handle providing all 21 route implementations.
#[derive(Clone)]
pub struct WorktreeRoutes {
    pub store: StoreHandle,
    pub broadcaster: Broadcaster,
    pub json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    /// Shared with `SessionRoutes`.
    pub live: LiveSessions,
    pub tmux: Tmux,
    pub daemon_port: u16,
    pub pending_file_opens: PendingFileOpensQueue,
    pub file_list: Arc<FileList>,
    pub file_search: Arc<FileSearchIndex>,
    pub paths: Paths,
    /// Artifact allowlist (plan Decision 6). `None`: confinement still applies,
    /// the artifact exception is off.
    pub artifacts: Option<vst_artifacts::ArtifactsHandle>,
    /// The Terminal delivery owner: a delete tells it which sessions are going
    /// so jobs stop and held comments are restored (`None` in tests that never
    /// schedule into a Terminal agent).
    pub terminal_delivery: Option<vst_review::TerminalDeliveryHandle>,
    scm: Arc<Multi>,
    /// Injected diffstat snapshot supplier (GET /worktrees/diffstats).
    pub diffstats_fn: Option<DiffStatsSnapshotFn>,
    /// The accounts registry (multi-account, Decision 11). `None` = every
    /// session is the System login (tests).
    pub accounts: Option<vst_accounts::AccountsHandle>,
    pub(crate) changed_paths_flight:
        Arc<SharedFlight<WorktreeChangedPathsKey, Vec<ChangedPath>, WorktreeRouteError>>,
}

/// Closure shape supplying the in-memory diffstat snapshot.
pub type DiffStatsSnapshotFn = Arc<
    dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = DiffStatsSnapshot> + Send>>
        + Send
        + Sync,
>;

impl WorktreeRoutes {
    pub fn new(
        store: StoreHandle,
        broadcaster: Broadcaster,
        json_registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
        tmux: Tmux,
        daemon_port: u16,
        scm: Arc<Multi>,
        live: LiveSessions,
    ) -> Self {
        let file_list = Arc::new(FileList::new());
        Self {
            store,
            broadcaster,
            json_registry,
            live,
            tmux,
            daemon_port,
            pending_file_opens: PendingFileOpensQueue::new(),
            file_list: file_list.clone(),
            file_search: Arc::new(FileSearchIndex::new(file_list.clone())),
            paths: Paths::default(),
            artifacts: None,
            terminal_delivery: None,
            scm,
            diffstats_fn: None,
            accounts: None,
            changed_paths_flight: Arc::default(),
        }
    }

    /// Install the accounts registry (Decision 11).
    #[must_use]
    pub fn with_accounts(mut self, accounts: Option<vst_accounts::AccountsHandle>) -> Self {
        self.accounts = accounts;
        self
    }

    pub fn with_terminal_delivery(mut self, td: vst_review::TerminalDeliveryHandle) -> Self {
        self.terminal_delivery = Some(td);
        self
    }

    pub fn with_artifacts(mut self, artifacts: vst_artifacts::ArtifactsHandle) -> Self {
        self.artifacts = Some(artifacts);
        self
    }

    /// Inject the diffstats snapshot supplier.
    #[must_use]
    pub fn with_diffstats_fn(mut self, f: DiffStatsSnapshotFn) -> Self {
        self.diffstats_fn = Some(f);
        self
    }

    /// Retrieve the diffstat snapshot (calling the injected supplier if present).
    pub async fn diffstats(&self) -> DiffStatsSnapshot {
        if let Some(f) = &self.diffstats_fn {
            f().await
        } else {
            DiffStatsSnapshot::default()
        }
    }

    async fn release_worktree_session(&self, session: &SessionRecord) {
        if let Some(sink) = self.json_registry.activity_sink() {
            sink.forget(&session.id);
        }
        release_runtime(
            session,
            false,
            &self.json_registry,
            &self.live.direct_ptys,
            &self.tmux,
        )
        .await;
    }

    // --- 1. GET /worktrees?project=:id ---
    pub async fn list_worktrees(
        &self,
        project_id: Option<&str>,
    ) -> Result<Vec<Worktree>, WorktreeRouteError> {
        if let Some(pid) = project_id {
            let project = self.store.get_project(pid).await.ok_or_else(|| {
                WorktreeRouteError::NotFound(format!("Project '{pid}' not found"))
            })?;
            let mut out = Vec::with_capacity(project.worktrees.len());
            for w in &project.worktrees {
                out.push(serialize_worktree_with_store(&self.store, &project.id, w).await);
            }
            return Ok(out);
        }

        let all = self.store.get_all_projects().await;
        let mut worktrees = Vec::new();
        for p in all {
            for w in &p.worktrees {
                worktrees.push(serialize_worktree_with_store(&self.store, &p.id, w).await);
            }
        }
        Ok(worktrees)
    }

    // --- 2. POST /worktrees ---
    pub async fn create_worktree(
        &self,
        body: CreateWorktreeBody,
    ) -> Result<Worktree, WorktreeRouteError> {
        self.create_worktree_with_caller(body, None).await
    }

    pub async fn create_worktree_with_caller(
        &self,
        body: CreateWorktreeBody,
        caller_session_id: Option<&str>,
    ) -> Result<Worktree, WorktreeRouteError> {
        let project_id = body.project_id.trim();
        if project_id.is_empty() {
            return Err(WorktreeRouteError::Validation(
                "projectId required".to_string(),
            ));
        }
        let branch_input = body
            .branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let modes = load_modes();
        let setup = resolve_create_setup(
            &modes,
            body.mode_id.as_deref(),
            body.cli,
            body.model.clone(),
        )
        .map_err(|e| match e {
            CreateSetupError::ModeNotFound(id) => {
                WorktreeRouteError::Validation(mode_not_found_message(&id))
            }
            CreateSetupError::CliMismatch { .. } => {
                WorktreeRouteError::Validation("mode_cli_mismatch".to_string())
            }
            CreateSetupError::MissingModeOrCli => {
                WorktreeRouteError::Validation("modeId or cli required".to_string())
            }
        })?;
        let mode_id = setup.mode_id.clone();

        // The new worktree's main session runs under an explicit pick, else the
        // CLI default — validated BEFORE any git side effect (A3.7a, Risk 4).
        let account_id = crate::account_sessions::new_session_account(
            self.accounts.as_ref(),
            setup.cli.as_str(),
            body.account_id.as_deref(),
            None,
        )
        .map_err(WorktreeRouteError::Account)?;

        let overrides = load_default_channel_overrides();
        let channel = body.channel.unwrap_or_else(|| match body.use_tmux {
            Some(use_tmux) => resolve_channel(resolve_use_tmux(Some(use_tmux)), false),
            None => resolve_effective_default_channel(
                &overrides,
                setup.cli,
                &*resolve_plugin(setup.cli),
            ),
        });
        let is_json = channel == Channel::Json;
        let use_tmux = channel == Channel::Tmux;

        if is_json {
            if let Some(cli) = json_unsupported_for_cli(setup.cli) {
                let name = cli.as_str();
                return Err(WorktreeRouteError::Validation(format!(
                    "{name} does not support JSON chat mode"
                )));
            }
        }

        let (stored_permission_choice, permission_clamped) =
            crate::permission_routes::validate_new_launch_permissions(
                &self.store,
                caller_session_id,
                body.permission_choice.unwrap_or_default(),
                None,
                resolve_plugin(setup.cli).as_ref(),
                channel,
            )
            .await
            .map_err(|e| match e {
                crate::permission_routes::PermissionRouteError::AskUnsupported(m) => {
                    WorktreeRouteError::AskUnsupported(m)
                }
                other => WorktreeRouteError::Internal(format!("{other:?}")),
            })?;

        let mut project = self.store.get_project(project_id).await.ok_or_else(|| {
            WorktreeRouteError::NotFound(format!("Project '{project_id}' not found"))
        })?;

        // R11: a project git-init'd outside vibe-station since registration must
        // not require re-adding — re-check on the attempt that would otherwise
        // fail (shared with SessionRoutes::start_new_worktree via
        // `ensure_git_project`).
        project = ensure_git_project(&self.store, &project)
            .await
            .map_err(|e| match e {
                GitGateError::NotGit => WorktreeRouteError::NotGit,
                GitGateError::Internal(m) => WorktreeRouteError::Internal(m),
            })?;

        if let Some(ref br) = branch_input {
            let valid = validate_branch(br);
            if !valid.ok {
                return Err(WorktreeRouteError::Validation(
                    valid
                        .reason
                        .unwrap_or_else(|| "Invalid branch name".to_string()),
                ));
            }
            if branch_exists_in_repo(&project.absolute_path, br).await {
                return Err(WorktreeRouteError::Conflict(format!(
                    "Branch '{br}' already exists. Pick a different name."
                )));
            }
        }

        let base_branch = match body.base_branch {
            Some(b) if !b.trim().is_empty() => b.trim().to_string(),
            _ => project
                .default_branch
                .clone()
                .unwrap_or_else(|| "main".to_string()),
        };

        if !branch_exists(&project.absolute_path, &base_branch).await {
            // Best effort fetch
            let _ = self
                .fetch_origin(&project.absolute_path, &base_branch)
                .await;
            if !branch_exists(&project.absolute_path, &base_branch).await {
                return Err(WorktreeRouteError::Validation(format!(
                    "Base branch '{base_branch}' not found locally and could not be fetched from origin."
                )));
            }
        }

        if let Some(raw_dir) = body.dir.as_deref().filter(|d| !d.is_empty()) {
            // Refused before anything is created; `ensure_dir` checks the rest in the new checkout.
            vst_agents::context::normalize_dir_syntax(raw_dir)
                .map_err(|e| WorktreeRouteError::Validation(e.code().to_string()))?;
        }

        let explicit_name = body
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let heuristic_name = if explicit_name.is_none() {
            body.prompt
                .as_deref()
                .map(slugify_prompt)
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        let wt_name = explicit_name.clone().or(heuristic_name);

        let prompt_clone = body.prompt.clone();
        let mode_id_clone = mode_id.clone();
        let mode_icon_clone = setup.mode_icon.clone();
        let model_override_clone = setup.model_override.clone();
        let cli_val = setup.cli;
        let source_agent_id = body.source_agent_id.clone();
        let project_id_clone = project.id.clone();
        let paths_clone = self.paths.clone();

        let created_worktree = create_worktree_record(
            &self.store,
            &self.paths,
            CreateWorktreeOpts {
                project: project.clone(),
                branch: branch_input,
                base_branch,
                prompt: body.prompt.clone(),
                name: wt_name.clone(),
                name_source: wt_name.as_ref().map(|_| {
                    if explicit_name.is_some() {
                        vst_types::SessionNameSource::User
                    } else {
                        vst_types::SessionNameSource::Auto
                    }
                }),
                sort_order: None,
                build_sessions: Box::new(move |wt_id| {
                    let main_session_id = generate_session_id(wt_id, SessionType::Agent);
                    let main_tmux_name = if use_tmux {
                        tmux_name_for_session(&main_session_id)
                    } else {
                        format!("__direct__-{main_session_id}")
                    };
                    let (name, name_source) = if let Some(ref n) = wt_name {
                        (
                            Some(n.clone()),
                            Some(if explicit_name.is_some() {
                                vst_types::SessionNameSource::User
                            } else {
                                vst_types::SessionNameSource::Auto
                            }),
                        )
                    } else {
                        (None, None)
                    };
                    let transcript_ref = if is_json {
                        Some(vst_types::TranscriptRef {
                            kind: vst_types::TranscriptKind::VstJson,
                            path: Some(format!(
                                "{}/messages.jsonl",
                                paths_clone
                                    .session_data_dir(&project_id_clone, wt_id, &main_session_id)
                                    .display()
                            )),
                        })
                    } else {
                        None
                    };
                    let main_session = SessionRecord {
                        id: main_session_id,
                        worktree_id: Some(wt_id.to_string()),
                        home: vst_types::HomeId::Project(project_id_clone.clone()),
                        is_main: true,
                        sort_order: 0.0,
                        r#type: SessionType::Agent,
                        mode_id: mode_id_clone.clone(),
                        mode_icon: mode_icon_clone.clone(),
                        account_id: account_id.clone(),
                        name,
                        name_source,
                        tmux_name: main_tmux_name,
                        use_tmux,
                        channel: Some(channel),
                        transcript_ref,
                        lifecycle: SessionLifecycle {
                            state: LifecycleState::NotStarted,
                            reason: None,
                            last_transition_at: now_iso(),
                        },
                        agent_chat_id: None,
                        acp_session_id: None,
                        model_override: model_override_clone.clone(),
                        pinned_at: None,
                        initial_prompt: prompt_clone.clone(),
                        draft_prompt: None,
                        draft_config: None,
                        archived_at: None,
                        handoff_summary: None,
                        carry_over: None,
                        parent_session_id: source_agent_id.clone(),
                        superseded_by: None,
                        pr: None,
                        last_activity_at: None,
                        last_line: None,
                        last_tool: None,
                        dir: String::new(),
                        cli: Some(cli_val),
                        last_turn_ended_at: None,
                        last_viewed_at: None,
                    };
                    vec![main_session]
                }),
            },
        )
        .await;

        let created_worktree = match created_worktree {
            Ok(w) => w,
            Err(e) => {
                return Err(WorktreeRouteError::Internal(format!(
                    "Failed to create worktree: {e}"
                )))
            }
        };

        let wt_id = created_worktree.id.clone();
        let mut main_session = created_worktree.sessions[0].clone();

        if let Some(raw_dir) = body.dir.as_deref().filter(|d| !d.is_empty()) {
            let wt_path = self.paths.worktree_path(&project.id, &wt_id);
            match vst_agents::context::ensure_dir(&wt_path, raw_dir) {
                Ok(validated_dir) => {
                    if validated_dir != main_session.dir {
                        main_session.dir = validated_dir.clone();
                        let wt_id_c = wt_id.clone();
                        let dir_c = validated_dir;
                        let _ = self
                            .store
                            .mutate_project(&project.id, move |p| {
                                if let Some(w) = p.worktrees.iter_mut().find(|w| w.id == wt_id_c) {
                                    if let Some(s) = w.sessions.first_mut() {
                                        s.dir = dir_c.clone();
                                    }
                                }
                                Ok(p.clone())
                            })
                            .await;
                    }
                }
                Err(e) => {
                    discard_new_worktree(
                        &self.store,
                        &project,
                        &created_worktree,
                        &self.tmux,
                        &self.live.direct_ptys,
                        &self.paths,
                    )
                    .await;
                    return Err(WorktreeRouteError::Validation(e.code().to_string()));
                }
            }
        }
        let created_worktree = self
            .store
            .get_project(&project.id)
            .await
            .and_then(|p| p.worktrees.into_iter().find(|w| w.id == wt_id))
            .unwrap_or(created_worktree);

        if stored_permission_choice != vst_types::PermissionChoice::Inherit {
            self.store
                .set_session_permission_choice(&main_session.id, stored_permission_choice)
                .await
                .map_err(|e| WorktreeRouteError::Internal(e.to_string()))?;
        }

        crate::session_spawns::record_spawn_for(
            &self.store,
            &main_session,
            Some(&created_worktree),
            true,
        )
        .await;

        let api_worktree_early =
            serialize_worktree_with_store(&self.store, &project.id, &created_worktree).await;
        if let Ok(val) = serde_json::to_value(&api_worktree_early) {
            if let Some(map) = val.as_object() {
                self.broadcaster.send(ServerEvent::WorktreeCreated {
                    worktree: map.clone(),
                });
            }
        }

        let main_session_serialized = serialize_session(Some(&wt_id), &project.id, &main_session);
        self.broadcaster.send(ServerEvent::SessionCreated {
            session_id: main_session.id.clone(),
            project_id: Some(project.id.clone()),
            vibe_id: None,
            worktree_id: Some(wt_id.clone()),
            session_type: "agent".to_string(),
            mode: mode_id.clone(),
            snapshot: Some((&main_session_serialized).into()),
            parent_session_id: main_session.parent_session_id.clone(),
        });

        if body.space_id.is_some() || main_session.parent_session_id.is_some() {
            let spaces =
                vst_spaces::SpaceService::new(self.store.clone(), self.broadcaster.clone());
            if let Some(ref sid) = body.space_id {
                spaces.join_session(sid, &main_session.id).await;
            }
            if let Some(ref pid) = main_session.parent_session_id {
                spaces.join_parent_spaces(pid, &main_session.id).await;
            }
        }

        if is_json {
            if !body.skip_auto_turn.unwrap_or(false) {
                let routes = self.clone();
                let main_sid = main_session.id.clone();
                let prompt_val = body.prompt.clone();
                tokio::spawn(async move {
                    start_json_create_turn(
                        StartJsonCreateTurnOpts {
                            comments: None,
                            silent: false,
                            session_id: main_sid,
                            prompt: prompt_val,
                            daemon_port: routes.daemon_port,
                            store: routes.store.clone(),
                            broadcaster: routes.broadcaster.clone(),
                        },
                        &routes.json_registry,
                    )
                    .await;
                });
            }
        } else {
            let routes = self.clone();
            let fresh_project = self.store.get_project(&project.id).await.unwrap_or(project);
            let setup_val = setup.clone();
            let wt_rec = created_worktree.clone();
            let main_sess = main_session.clone();
            tokio::spawn(async move {
                routes
                    .run_main_spawn_job(fresh_project, wt_rec, main_sess, setup_val, body.prompt)
                    .await;
            });
        }

        let mut out =
            serialize_worktree_with_store(&self.store, &project_id, &created_worktree).await;
        out.permission_clamped = permission_clamped.then_some(true);
        Ok(out)
    }

    async fn run_main_spawn_job(
        &self,
        fresh_project: ProjectRecord,
        worktree_record: WorktreeRecord,
        main_session: SessionRecord,
        setup: ResolvedCreateSetup,
        prompt: Option<String>,
    ) {
        let Some(_lock) = begin_spawn(&self.store, &self.live, &self.tmux, &main_session).await
        else {
            return;
        };
        let plugin = resolve_plugin(setup.cli);
        let built_prompt = build_prompt(&BuildPromptInput {
            project: fresh_project.clone(),
            worktree: worktree_record.clone(),
            dir: main_session.dir.clone(),
            mode_context: setup.instructions.clone(),
            user_prompt: prompt,
            rich_chat: false,
            self_name: resolve_self_name(&main_session, Some(&worktree_record)),
            project_icon: wants_project_icon(&main_session, &fresh_project),
        });

        let channel = main_session.channel.unwrap_or(if main_session.use_tmux {
            vst_types::Channel::Tmux
        } else {
            vst_types::Channel::Pty
        });
        let permission = vst_agents::permissions::resolve_launch_level(
            &self.store,
            &main_session.id,
            Some(&worktree_record.id),
            plugin.ask_support(channel),
            vst_agents::permissions::LaunchKind::New,
        )
        .await;

        let spawn_result = match permission {
            Ok(permission) => {
                let spawn_opts = SpawnSessionOpts {
                    project: &fresh_project,
                    worktree: Some(&worktree_record),
                    session: &main_session,
                    plugin: plugin.as_ref(),
                    daemon_port: self.daemon_port,
                    system_prompt: built_prompt.system_prompt,
                    task_prompt: built_prompt.task_prompt,
                    model: setup.model,
                    tmux: &self.tmux,
                    live: &self.live,
                    accounts: self
                        .accounts
                        .as_ref()
                        .map(|a| a as &dyn vst_types::AccountPort),
                    permission,
                };
                let spawned = spawn_session(&spawn_opts).await;
                if spawned.is_ok() {
                    let _ = self
                        .store
                        .set_launched_permission_level(&main_session.id, permission)
                        .await;
                }
                spawned
            }
            Err(e) => Err(e),
        };

        finish_spawn(
            &self.store,
            &self.broadcaster,
            &self.live,
            &self.tmux,
            &main_session,
            spawn_result,
        )
        .await;
    }

    // --- 3. PATCH /worktrees/:id/pin ---
    pub async fn patch_pin(
        &self,
        wt_id: &str,
        body: PatchWorktreeToggleBody,
    ) -> Result<PatchWorktreeResult, WorktreeRouteError> {
        let pinned = match body.pinned {
            Some(p) => p,
            None => {
                return Err(WorktreeRouteError::Validation(
                    "pinned required".to_string(),
                ))
            }
        };

        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_id_owned = wt_id.to_string();
        let changed = Arc::new(AtomicBool::new(false));
        let changed_in = changed.clone();

        let updated_wt = self
            .store
            .mutate_project(&project.id, move |p| {
                let wt = p.worktrees.iter_mut().find(|w| w.id == wt_id_owned);
                let Some(wt) = wt else {
                    return Err(StoreError::Mutation("Worktree not found".to_string()));
                };
                let already_pinned = wt.pinned_at.is_some();
                if already_pinned == pinned {
                    return Ok(p.clone());
                }
                changed_in.store(true, Ordering::Relaxed);
                wt.pinned_at = if pinned { Some(now_iso()) } else { None };
                Ok(p.clone())
            })
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        let wt = updated_wt
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let serialized = serialize_worktree_with_store(&self.store, &project.id, wt).await;

        // `pinned-all` first (matches the reset swap), then the entity event.
        if changed.load(Ordering::Relaxed) {
            if pinned {
                crate::ordered_lists::pin_to_top(&self.store, &self.broadcaster, wt_id).await;
            } else {
                crate::ordered_lists::unpin_remove(&self.store, &self.broadcaster, wt_id).await;
            }
        }

        self.broadcaster.send(ServerEvent::WorktreeUpdated {
            worktree: serialize_worktree_json_with_store(&self.store, &project.id, wt).await,
        });

        Ok(PatchWorktreeResult {
            ok: true,
            worktree: serialized,
        })
    }

    // --- 4. PATCH /worktrees/:id/hide ---
    pub async fn patch_hide(
        &self,
        wt_id: &str,
        body: PatchWorktreeToggleBody,
    ) -> Result<PatchWorktreeResult, WorktreeRouteError> {
        let hidden = match body.hidden {
            Some(h) => h,
            None => {
                return Err(WorktreeRouteError::Validation(
                    "hidden required".to_string(),
                ))
            }
        };

        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_id_owned = wt_id.to_string();
        // Hiding clears the pin, so it is an unpin for `pinned-all` too.
        let unpinned = Arc::new(AtomicBool::new(false));
        let unpinned_in = unpinned.clone();

        let updated_project = self
            .store
            .mutate_project(&project.id, move |p| {
                let wt = p.worktrees.iter_mut().find(|w| w.id == wt_id_owned);
                let Some(wt) = wt else {
                    return Err(StoreError::Mutation("Worktree not found".to_string()));
                };
                let already_hidden = wt.hidden_at.is_some();
                if already_hidden == hidden {
                    return Ok(p.clone());
                }
                if hidden {
                    if wt.pinned_at.take().is_some() {
                        unpinned_in.store(true, Ordering::Relaxed);
                    }
                    wt.hidden_at = Some(now_iso());
                } else {
                    wt.hidden_at = None;
                }
                Ok(p.clone())
            })
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        let wt = updated_project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let serialized = serialize_worktree_with_store(&self.store, &project.id, wt).await;

        // A hidden worktree's sessions no longer receive: detach their drafts.
        if hidden {
            if let Some(comments) = self.json_registry.comment_sends() {
                for session in &wt.sessions {
                    comments.session_detached(&session.id).await;
                }
            }
        }

        if unpinned.load(Ordering::Relaxed) {
            crate::ordered_lists::unpin_remove(&self.store, &self.broadcaster, wt_id).await;
        }

        self.broadcaster.send(ServerEvent::WorktreeUpdated {
            worktree: serialize_worktree_json_with_store(&self.store, &project.id, wt).await,
        });

        Ok(PatchWorktreeResult {
            ok: true,
            worktree: serialized,
        })
    }

    // --- 4b. PATCH /worktrees/:id/lsp-enabled ---
    pub async fn patch_lsp_enabled(
        &self,
        wt_id: &str,
        body: PatchWorktreeLspEnabledBody,
    ) -> Result<PatchWorktreeResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let current_wt = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        if current_wt.lsp_enabled.unwrap_or(false) == body.enabled {
            return Ok(PatchWorktreeResult {
                ok: true,
                worktree: serialize_worktree_with_store(&self.store, &project.id, current_wt).await,
            });
        }

        let wt_id_owned = wt_id.to_string();
        let enabled = body.enabled;

        let updated_project = self
            .store
            .mutate_project(&project.id, move |p| {
                let wt = p.worktrees.iter_mut().find(|w| w.id == wt_id_owned);
                let Some(wt) = wt else {
                    return Err(StoreError::Mutation("Worktree not found".to_string()));
                };
                wt.lsp_enabled = Some(enabled);
                Ok(p.clone())
            })
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        let wt = updated_project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let serialized = serialize_worktree_with_store(&self.store, &project.id, wt).await;

        self.broadcaster.send(ServerEvent::WorktreeUpdated {
            worktree: serialize_worktree_json_with_store(&self.store, &project.id, wt).await,
        });

        Ok(PatchWorktreeResult {
            ok: true,
            worktree: serialized,
        })
    }

    // --- 5. PATCH /worktrees/:id/rename ---
    pub async fn patch_rename(
        &self,
        wt_id: &str,
        body: RenameWorktreeBody,
    ) -> Result<RenameWorktreeResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let trimmed = body.name.trim();
        let value = if trimmed.is_empty() {
            None
        } else {
            let val = if trimmed.len() > 60 {
                &trimmed[..60]
            } else {
                trimmed
            };
            Some(val.to_string())
        };

        let value_clone = value.clone();
        let wt_id_owned = wt_id.to_string();
        let updated_project = self
            .store
            .mutate_project(&project.id, move |p| {
                let wt = p.worktrees.iter_mut().find(|w| w.id == wt_id_owned);
                let Some(wt) = wt else {
                    return Err(StoreError::Mutation("Worktree not found".to_string()));
                };
                wt.name = value_clone.clone();
                // A UI rename always wins: the main agent's `vst worktree name`
                // never overwrites it. Clearing the name (`""` -> None) is an
                // explicit choice too, so it also blocks agent naming.
                wt.name_source = Some(vst_types::SessionNameSource::User);
                Ok(p.clone())
            })
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        if let Some(wt) = updated_project.worktrees.iter().find(|w| w.id == wt_id) {
            self.broadcaster.send(ServerEvent::WorktreeUpdated {
                worktree: serialize_worktree_json_with_store(&self.store, &project.id, wt).await,
            });
        }

        Ok(RenameWorktreeResult {
            ok: true,
            name: value,
        })
    }

    // --- 6. PATCH /worktrees/:id/reorder ---
    pub async fn patch_reorder(
        &self,
        wt_id: &str,
        body: ReorderWorktreeBody,
    ) -> Result<ReorderWorktreeResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let value = body.sort_order;
        let wt_id_owned = wt_id.to_string();

        let updated_project = self
            .store
            .mutate_project(&project.id, move |p| {
                let wt = p.worktrees.iter_mut().find(|w| w.id == wt_id_owned);
                let Some(wt) = wt else {
                    return Err(StoreError::Mutation("Worktree not found".to_string()));
                };
                wt.sort_order = value;
                Ok(p.clone())
            })
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        if let Some(wt) = updated_project.worktrees.iter().find(|w| w.id == wt_id) {
            self.broadcaster.send(ServerEvent::WorktreeUpdated {
                worktree: serialize_worktree_json_with_store(&self.store, &project.id, wt).await,
            });
        }

        Ok(ReorderWorktreeResult {
            ok: true,
            sort_order: value,
        })
    }

    // --- 6b. PUT /projects/:id/worktree-order ---
    /// Thin wrapper over `FolderRoutes::apply_project_order` that renumbers
    /// the project's worktree list (worktrees + worktree-entry drafts) 0..n
    /// from the client's full order.
    pub async fn put_worktree_order(
        &self,
        project_id: &str,
        body: WorktreeOrderBody,
    ) -> Result<WorktreeOrderResult, WorktreeRouteError> {
        use crate::folders::{BaseKey, FolderRouteError, FolderRoutes};

        let project = self.store.get_project(project_id).await.ok_or_else(|| {
            WorktreeRouteError::NotFound(format!("Project '{project_id}' not found"))
        })?;
        let mut seen = std::collections::HashSet::new();
        let mut keys: Vec<BaseKey> = Vec::with_capacity(body.ids.len());
        for id in &body.ids {
            if !seen.insert(id.as_str()) {
                return Err(WorktreeRouteError::Validation(format!(
                    "Duplicate id '{id}'"
                )));
            }
            if project.worktrees.iter().any(|w| &w.id == id) {
                keys.push(BaseKey::Worktree(id.clone()));
            } else if project
                .direct_sessions
                .iter()
                .any(|s| &s.id == id && in_worktree_list_scope(s))
            {
                keys.push(BaseKey::Session(id.clone()));
            } else {
                return Err(WorktreeRouteError::Validation(format!(
                    "Id '{id}' is not in this project's worktree list"
                )));
            }
        }
        let mut rest: Vec<(f64, BaseKey)> = project
            .worktrees
            .iter()
            .filter(|w| !seen.contains(w.id.as_str()))
            .map(|w| (w.sort_order, BaseKey::Worktree(w.id.clone())))
            .chain(
                project
                    .direct_sessions
                    .iter()
                    .filter(|s| in_worktree_list_scope(s) && !seen.contains(s.id.as_str()))
                    .map(|s| (s.sort_order, BaseKey::Session(s.id.clone()))),
            )
            .collect();
        rest.sort_by(|a, b| a.0.total_cmp(&b.0));
        keys.extend(rest.into_iter().map(|(_, k)| k));
        let target_orders: Vec<f64> = (0..keys.len()).map(|i| i as f64).collect();

        let folder_routes = FolderRoutes::new(
            self.store.clone(),
            self.broadcaster.clone(),
            self.paths.clone(),
        );
        let scope_root = std::path::PathBuf::from(&project.absolute_path);
        folder_routes
            .apply_project_order(project_id, &scope_root, &keys, &target_orders)
            .await
            .map_err(|e| match e {
                FolderRouteError::NotFound(m) => WorktreeRouteError::NotFound(m),
                FolderRouteError::Validation(m)
                | FolderRouteError::OrderNotSiblings(m)
                | FolderRouteError::DirNotFound(m)
                | FolderRouteError::DirOutsideCheckout(m) => WorktreeRouteError::Validation(m),
                FolderRouteError::Internal(m) => WorktreeRouteError::Internal(m),
            })?;

        Ok(WorktreeOrderResult { ok: true })
    }

    // --- 7. POST /worktrees/:id/done ---
    pub async fn worktree_done(
        &self,
        wt_id: &str,
    ) -> Result<WorktreeDoneResult, WorktreeRouteError> {
        let (routes, wt_id) = (self.clone(), wt_id.to_string());
        detached(
            async move { routes.worktree_done_inner(&wt_id).await },
            WorktreeRouteError::Internal,
        )
        .await
    }

    async fn worktree_done_inner(
        &self,
        wt_id: &str,
    ) -> Result<WorktreeDoneResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        // Together: releasing a running agent takes seconds, and clients time out.
        let finished = futures::future::join_all(
            worktree
                .sessions
                .iter()
                .map(|s| async move { (s, self.finish_session(s).await) }),
        )
        .await;

        let mut updated = 0;
        let mut terminals_released = 0;
        let mut failed = None;
        for (session, outcome) in finished {
            match outcome {
                Ok(false) => {}
                Ok(true) if session.r#type == SessionType::Agent => updated += 1,
                Ok(true) => terminals_released += 1,
                Err(e) => {
                    tracing::warn!(session_id = %session.id, error = %e, "could not mark session done");
                    failed = Some(e);
                }
            }
        }
        if let Some(e) = failed {
            return Err(WorktreeRouteError::Internal(format!(
                "Some sessions could not be marked done: {e}"
            )));
        }

        Ok(WorktreeDoneResult {
            ok: true,
            updated,
            terminals_released,
        })
    }

    /// Mark an agent done, or a terminal exited, and announce it once stored.
    /// `false` when it already was.
    async fn finish_session(&self, session: &SessionRecord) -> Result<bool, StoreError> {
        let state = if session.r#type == SessionType::Agent {
            // As in `done_session`: a Done agent being resumed is rewritten.
            if session.lifecycle.state == LifecycleState::Done
                && !self.live.is_spawning(&session.id)
            {
                return Ok(false);
            }
            release_and_mark_done(
                session,
                true,
                &self.store,
                &self.json_registry,
                &self.live,
                &self.tmux,
            )
            .await?;
            LifecycleState::Done
        } else {
            if session.lifecycle.state == LifecycleState::Exited {
                return Ok(false);
            }
            let written = self
                .store
                .update_session_lifecycle(
                    &session.home,
                    &session.id,
                    SessionLifecycle {
                        state: LifecycleState::Exited,
                        reason: None,
                        last_transition_at: now_iso(),
                    },
                )
                .await;
            self.release_worktree_session(session).await;
            written?;
            LifecycleState::Exited
        };
        self.broadcaster.send(ServerEvent::SessionState {
            session_id: session.id.clone(),
            state,
            reason: None,
        });
        Ok(true)
    }

    // --- 8. DELETE /worktrees/:id ---
    pub async fn delete_worktree(
        &self,
        wt_id: &str,
        enforce_done: bool,
    ) -> Result<(), WorktreeRouteError> {
        let (routes, wt_id) = (self.clone(), wt_id.to_string());
        detached(
            async move { routes.delete_worktree_inner(&wt_id, enforce_done).await },
            WorktreeRouteError::Internal,
        )
        .await
    }

    async fn delete_worktree_inner(
        &self,
        wt_id: &str,
        enforce_done: bool,
    ) -> Result<(), WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        if enforce_done {
            let not_done: Vec<String> = worktree
                .sessions
                .iter()
                .filter(|s| {
                    if s.r#type == SessionType::Agent {
                        s.lifecycle.state != LifecycleState::Done
                    } else {
                        s.lifecycle.state != LifecycleState::Done
                            && s.lifecycle.state != LifecycleState::Exited
                    }
                })
                .map(|s| s.id.clone())
                .collect();

            if !not_done.is_empty() {
                return Err(WorktreeRouteError::WorktreeNotDone { sessions: not_done });
            }
        }

        // Rows first: what is torn down is exactly what was removed (it may have
        // changed since the snapshot), and nothing can add a session afterwards.
        let removed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let taken = removed.clone();
        let wt_id_owned = wt_id.to_string();
        self.store
            .mutate_project(&project.id, move |p| {
                if let Some(w) = p.worktrees.iter().find(|w| w.id == wt_id_owned) {
                    taken.lock().unwrap().clone_from(&w.sessions);
                }
                p.worktrees.retain(|w| w.id != wt_id_owned);
                Ok(p.clone())
            })
            .await
            .map_err(|e| WorktreeRouteError::Internal(e.to_string()))?;
        let sessions = std::mem::take(&mut *removed.lock().unwrap());

        // Release runtime and remove session directories
        for session in &sessions {
            teardown_session(
                session,
                &self.json_registry,
                &self.live,
                &self.tmux,
                self.terminal_delivery.as_ref(),
            )
            .await;
            let dir = self.paths.session_data_dir(&project.id, wt_id, &session.id);
            let _ = tokio::fs::remove_dir_all(&dir).await;
        }

        // Remove worktree git checkout
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let _ = worktree_remove(&project.absolute_path, &wt_path.to_string_lossy()).await;

        let session_ids: Vec<String> = sessions.iter().map(|s| s.id.clone()).collect();
        let _ = self
            .store
            .clear_worktree_permissions(wt_id, &session_ids)
            .await;

        purge_removed_rows(
            &self.store,
            &self.json_registry,
            self.artifacts.as_ref(),
            &[ScopeKey::worktree(wt_id)],
        )
        .await;

        // Free the worktree's file-search index (up to 100k paths).
        self.file_search
            .evict_scope(WatchScope::Worktree, wt_id)
            .await;

        crate::cleanup::purge_after_delete(
            &self.store,
            &self.broadcaster,
            crate::cleanup::DeleteTarget::Worktree {
                worktree_id: wt_id,
                session_ids: &session_ids,
            },
        )
        .await;

        for session_id in session_ids {
            self.broadcaster
                .send(ServerEvent::SessionDeleted { session_id });
        }

        self.broadcaster.send(ServerEvent::WorktreeDeleted {
            worktree_id: wt_id.to_string(),
        });

        Ok(())
    }

    // --- 9. GET /worktrees/disk-usage ---
    pub async fn disk_usage(&self) -> Result<DiskUsage, WorktreeRouteError> {
        let home = self.paths.vst_home().clone();
        let home_str = home.to_string_lossy().to_string();

        let device = get_fs_stat(&home_str).await?;

        let all_projects = self.store.get_all_projects().await;
        let mut worktrees = Vec::new();

        for p in all_projects {
            for w in p.worktrees {
                let checkout_path = self.paths.worktree_path(&p.id, &w.id);
                let session_data_parent = self
                    .paths
                    .project_dir(&p.id)
                    .join("session-data")
                    .join(&w.id);

                let (cb, sb) = tokio::join!(
                    dir_disk_usage(&checkout_path),
                    dir_disk_usage(&session_data_parent),
                );

                worktrees.push(WorktreeUsage {
                    id: w.id,
                    disk_bytes: cb + sb,
                });
            }
        }

        Ok(DiskUsage { device, worktrees })
    }

    // --- 10. GET /worktrees/:id/tree ---
    pub async fn tree(
        &self,
        wt_id: &str,
        sub_path: Option<&str>,
        show_hidden: Option<bool>,
    ) -> Result<Vec<TreeEntry>, WorktreeRouteError> {
        self.tree_in_dir(wt_id, sub_path, show_hidden, None).await
    }

    pub async fn tree_in_dir(
        &self,
        wt_id: &str,
        sub_path: Option<&str>,
        show_hidden: Option<bool>,
        dir: Option<&str>,
    ) -> Result<Vec<TreeEntry>, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let scope_root = self.paths.worktree_path(&project.id, wt_id);
        let valid_dir =
            validate_route_dir(&scope_root, dir).map_err(dir_err_to_worktree_route_error)?;
        let wt_path = vst_agents::context::join_scope_dir(&scope_root, &valid_dir);
        let sub = sub_path.unwrap_or("");
        let target_path = resolve_inside_worktree(&wt_path, sub)?;
        confine_only(&wt_path, &target_path)
            .await
            .map_err(gate_to_route_error)?;

        let hide_dotfiles = show_hidden == Some(false);
        let always_show = load_always_show(self.paths.vst_home()).await;
        list_tree_dir(&wt_path, &target_path, sub, hide_dotfiles, &always_show)
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Path not found: {sub}")))
    }

    // --- 11. GET /worktrees/:id/file-list ---
    pub async fn file_list(&self, wt_id: &str) -> Result<FileListResult, WorktreeRouteError> {
        self.file_list_in_dir(wt_id, None).await
    }

    pub async fn file_list_in_dir(
        &self,
        wt_id: &str,
        dir: Option<&str>,
    ) -> Result<FileListResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let scope_root = self.paths.worktree_path(&project.id, wt_id);
        let valid_dir =
            validate_route_dir(&scope_root, dir).map_err(dir_err_to_worktree_route_error)?;
        let wt_path = vst_agents::context::join_scope_dir(&scope_root, &valid_dir);
        let res = self.file_list.list_files(wt_path).await;
        Ok(FileListResult {
            files: res.files,
            truncated: res.truncated,
            source: res.source,
        })
    }

    // --- 11b. GET /worktrees/:id/search ---
    // Each parameter is a distinct query flag mirrored from the REST query
    // string; bundling them into a struct would just move the same fields
    // one level down without clarifying the call site.
    #[allow(clippy::too_many_arguments)]
    pub async fn search(
        &self,
        wt_id: &str,
        q: &str,
        re: bool,
        case: bool,
        word: bool,
        glob: Option<&str>,
        limit: Option<usize>,
    ) -> Result<SearchResult, WorktreeRouteError> {
        self.search_in_dir(wt_id, q, re, case, word, glob, limit, None)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn search_in_dir(
        &self,
        wt_id: &str,
        q: &str,
        re: bool,
        case: bool,
        word: bool,
        glob: Option<&str>,
        limit: Option<usize>,
        dir: Option<&str>,
    ) -> Result<SearchResult, WorktreeRouteError> {
        if q.is_empty() {
            return Err(WorktreeRouteError::Validation("q is required".into()));
        }

        let project = self.find_project_for_worktree(wt_id).await?;
        let scope_root = self.paths.worktree_path(&project.id, wt_id);
        let valid_dir =
            validate_route_dir(&scope_root, dir).map_err(dir_err_to_worktree_route_error)?;
        let wt_path = vst_agents::context::join_scope_dir(&scope_root, &valid_dir);
        let limit = limit.unwrap_or(2000);

        let raw_matches =
            crate::search_util::rg_search(&wt_path, q, re, case, word, glob, limit).await?;

        Ok(crate::search_util::shape_search_matches(
            &raw_matches,
            limit,
        ))
    }

    // --- 11c. GET /worktrees/:id/file-search ---
    pub async fn file_search(
        &self,
        wt_id: &str,
        q: &str,
        limit: Option<usize>,
    ) -> Result<FileSearchResult, WorktreeRouteError> {
        self.file_search_in_dir(wt_id, q, limit, None).await
    }

    pub async fn file_search_in_dir(
        &self,
        wt_id: &str,
        q: &str,
        limit: Option<usize>,
        dir: Option<&str>,
    ) -> Result<FileSearchResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let scope_root = self.paths.worktree_path(&project.id, wt_id);
        if !tokio::fs::metadata(&scope_root)
            .await
            .map(|m| m.is_dir())
            .unwrap_or(false)
        {
            return Err(WorktreeRouteError::NotFound(format!(
                "Worktree checkout folder not found: {wt_id}"
            )));
        }
        let valid_dir =
            validate_route_dir(&scope_root, dir).map_err(dir_err_to_worktree_route_error)?;
        let wt_path = vst_agents::context::join_scope_dir(&scope_root, &valid_dir);
        let limit = limit.unwrap_or(50);
        let mut key = index_key(WatchScope::Worktree, wt_id);
        if !valid_dir.is_empty() {
            key.push(':');
            key.push_str(&valid_dir);
        }
        Ok(self.file_search.search(&key, &wt_path, q, limit).await)
    }

    // --- GET /worktrees/:id/stat/* (in-root only; absolute/escaping = 403) ---
    pub async fn stat_file(
        &self,
        wt_id: &str,
        file_path: &str,
    ) -> Result<FileStat, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let lexical = lexical_or_absolute(resolve_inside_worktree(&wt_path, file_path), file_path)?;
        file_stat::stat_in_root(&wt_path, file_path, lexical)
            .await
            .map_err(|e| match e {
                StatError::NotFound(m) => WorktreeRouteError::NotFound(m),
                StatError::Denied(m) => WorktreeRouteError::AccessDenied(m),
            })
    }

    // --- GET /worktrees/:id/artifacts/:artifactId/stat (artifact gate only) ---
    pub async fn stat_artifact(
        &self,
        wt_id: &str,
        artifact_id: &str,
    ) -> Result<FileStat, WorktreeRouteError> {
        let _ = self.find_project_for_worktree(wt_id).await?;
        let scope = ScopeKey::worktree(wt_id);
        file_stat::stat_artifact(self.artifacts.as_ref(), &scope, artifact_id)
            .await
            .map_err(|e| match e {
                StatError::NotFound(m) => WorktreeRouteError::NotFound(m),
                StatError::Denied(m) => WorktreeRouteError::AccessDenied(m),
            })
    }

    // --- 12. GET /worktrees/:id/files/* ---
    pub async fn get_file(
        &self,
        wt_id: &str,
        file_path: &str,
    ) -> Result<FileResponse, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let lexical = lexical_or_absolute(resolve_inside_worktree(&wt_path, file_path), file_path)?;
        let scope = ScopeKey::worktree(wt_id);
        let abs_path = match gate_read(
            self.artifacts.as_ref(),
            &scope,
            &wt_path,
            file_path,
            lexical,
        )
        .await
        .map_err(|e| gate_not_found(e, file_path))?
        {
            Gated::InRoot(canonical) => canonical,
            Gated::Artifact(id) => {
                // The ONLY outside-root bytes: the hardened artifact reader.
                return Ok(match &self.artifacts {
                    Some(a) => crate::file_serving::read_gated_artifact(a, &id, file_path).await,
                    None => FileResponse::Artifact(vst_artifacts::ReadOutcome::NotFound),
                });
            }
        };

        read_file_response(&abs_path).await.map_err(|e| match e {
            FileServingError::NotFound(_) => {
                WorktreeRouteError::NotFound(format!("File not found: {file_path}"))
            }
            FileServingError::TooLarge => {
                WorktreeRouteError::Unprocessable("File too large (>50MB)".to_string())
            }
            FileServingError::BinaryTooLarge => WorktreeRouteError::Unprocessable(
                "Binary file (>1MB) — preview unavailable".to_string(),
            ),
            other => WorktreeRouteError::Unprocessable(other.to_string()),
        })
    }

    // --- 13. GET /worktrees/:id/diff/* ---
    pub async fn diff(
        &self,
        wt_id: &str,
        file_path: &str,
        scope: Option<&str>,
        sha: Option<&str>,
        submodule: Option<&str>,
        base: Option<&str>,
    ) -> Result<DiffResponse, WorktreeRouteError> {
        self.diff_in_dir(wt_id, file_path, scope, sha, submodule, base, None)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn diff_in_dir(
        &self,
        wt_id: &str,
        file_path: &str,
        scope: Option<&str>,
        sha: Option<&str>,
        submodule: Option<&str>,
        base: Option<&str>,
        dir: Option<&str>,
    ) -> Result<DiffResponse, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let scope = scope.unwrap_or("local");

        // A `submodule` param switches the git working dir to that submodule's
        // checkout. Only `commit` scope makes sense there (local/branch have no
        // submodule UI entry), and the dir is allow-listed so an uninitialized
        // submodule can never fall through to the main repo.
        let git_dir = match resolve_submodule_dir_route(&wt_path, submodule).await {
            Ok(Some(dir)) => {
                if scope != "commit" {
                    return Err(WorktreeRouteError::Unprocessable(
                        "submodule only supports scope=commit".to_string(),
                    ));
                }
                dir
            }
            Ok(None) => wt_path.clone(),
            Err(msg) => return Err(WorktreeRouteError::Unprocessable(msg)),
        };
        let git_dir_str = git_dir.to_string_lossy().to_string();
        let valid_dir =
            validate_route_dir(&git_dir, dir).map_err(dir_err_to_worktree_route_error)?;
        let effective_file_path = join_route_file_path(&valid_dir, file_path);
        let file_path = effective_file_path.as_str();
        // Guard only (result unused): refuse `..` / absolute paths before they
        // reach git. Do not remove as "unused".
        resolve_inside_worktree(&git_dir, file_path)?;

        let mut cmd = Command::new(vst_proc::path_lookup::tool_program("git"));
        cmd.arg("-c")
            .arg("color.diff=false")
            .arg("-c")
            .arg("core.quotepath=false")
            .arg("diff");

        match scope {
            "branch" => {
                let base_sha = required_fork_point(
                    &project,
                    worktree,
                    &git_dir_str,
                    base,
                    &[&wt_path, &git_dir],
                )
                .await?;
                cmd.arg(base_sha).arg("--").arg(file_path);
            }
            "commit" => {
                let sha = sha.ok_or_else(|| {
                    WorktreeRouteError::Unprocessable("Could not resolve commit sha".to_string())
                })?;
                if !is_valid_commit_sha(sha) {
                    return Err(WorktreeRouteError::Unprocessable(
                        "Could not resolve commit sha".to_string(),
                    ));
                }
                let resolved_sha = rev_parse(&git_dir_str, &format!("{sha}^{{commit}}"))
                    .await
                    .map_err(|_| {
                        WorktreeRouteError::Unprocessable(
                            "Could not resolve commit sha".to_string(),
                        )
                    })?;
                let parent_sha = resolve_parent_sha(&git_dir_str, &resolved_sha)
                    .await
                    .map_err(|_| {
                        WorktreeRouteError::Unprocessable(
                            "Could not resolve commit sha".to_string(),
                        )
                    })?;
                cmd.arg(parent_sha)
                    .arg(resolved_sha)
                    .arg("--")
                    .arg(file_path);
            }
            _ => {
                cmd.arg("HEAD").arg("--").arg(file_path);
            }
        }

        cmd.current_dir(&git_dir).env("GIT_TERMINAL_PROMPT", "0");
        let output = cmd
            .output()
            .await
            .map_err(|e| WorktreeRouteError::Internal(format!("git diff failed: {e}")))?;

        if !output.status.success() && output.status.code() != Some(1) {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(WorktreeRouteError::Internal(if stderr.is_empty() {
                format!("git diff exited with status {:?}", output.status.code())
            } else {
                redact_paths(&stderr, &[&wt_path, &git_dir])
            }));
        }

        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        if stdout.contains("Binary files ") && stdout.contains(" differ") {
            return Err(WorktreeRouteError::Unprocessable(
                "Binary file diff is not supported".to_string(),
            ));
        }
        if stdout.len() > MAX_DIFF_BYTES {
            return Err(WorktreeRouteError::Unprocessable(
                "Diff too large to display".to_string(),
            ));
        }

        let etag = compute_etag(stdout.as_bytes());
        Ok(DiffResponse {
            etag,
            content: stdout,
        })
    }

    // --- 14. GET /worktrees/:id/changed-paths ---
    pub async fn changed_paths(
        &self,
        wt_id: &str,
        scope: Option<&str>,
        sha: Option<&str>,
        submodule: Option<&str>,
        base: Option<&str>,
    ) -> Result<Vec<ChangedPath>, WorktreeRouteError> {
        self.changed_paths_in_dir(wt_id, scope, sha, submodule, base, None)
            .await
    }

    async fn resolve_changed_paths_target(
        &self,
        wt_id: &str,
        scope: &str,
        submodule: Option<&str>,
    ) -> Result<(ProjectRecord, WorktreeRecord, PathBuf, PathBuf), WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .cloned()
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);

        // A `submodule` param switches the git working dir to that submodule's
        // checkout; only `commit` scope is meaningful there (see `diff`).
        let git_dir = match resolve_submodule_dir_route(&wt_path, submodule).await {
            Ok(Some(sub)) => {
                if scope != "commit" {
                    return Err(WorktreeRouteError::Unprocessable(
                        "submodule only supports scope=commit".to_string(),
                    ));
                }
                sub
            }
            Ok(None) => wt_path.clone(),
            Err(msg) => return Err(WorktreeRouteError::Unprocessable(msg)),
        };
        Ok((project, worktree, wt_path, git_dir))
    }

    pub async fn changed_paths_in_dir(
        &self,
        wt_id: &str,
        scope: Option<&str>,
        sha: Option<&str>,
        submodule: Option<&str>,
        base: Option<&str>,
        dir: Option<&str>,
    ) -> Result<Vec<ChangedPath>, WorktreeRouteError> {
        let scope = scope.unwrap_or("local");
        let valid_dir = if let Some(d) = dir.filter(|d| !d.is_empty()) {
            let (_, _, _, git_dir) = self
                .resolve_changed_paths_target(wt_id, scope, submodule)
                .await?;
            validate_route_dir(&git_dir, Some(d)).map_err(dir_err_to_worktree_route_error)?
        } else {
            String::new()
        };

        let key = WorktreeChangedPathsKey {
            wt_id: wt_id.to_string(),
            scope: scope.to_string(),
            sha: sha.map(str::to_string),
            submodule: submodule.map(str::to_string),
            base: base.map(str::to_string),
        };
        let mut out = self
            .changed_paths_flight
            .run(key, || async move {
                let (project, worktree, wt_path, git_dir) = self
                    .resolve_changed_paths_target(wt_id, scope, submodule)
                    .await?;
                self.changed_paths_unfiltered(
                    &project, &worktree, &wt_path, &git_dir, scope, sha, base,
                )
                .await
            })
            .await?;

        filter_changed_paths_dir(&mut out, &valid_dir);
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    async fn changed_paths_unfiltered(
        &self,
        project: &ProjectRecord,
        worktree: &WorktreeRecord,
        wt_path: &Path,
        git_dir: &Path,
        scope: &str,
        sha: Option<&str>,
        base: Option<&str>,
    ) -> Result<Vec<ChangedPath>, WorktreeRouteError> {
        let wt_path = wt_path.to_path_buf();
        let git_dir = git_dir.to_path_buf();
        let git_dir_str = git_dir.to_string_lossy().to_string();

        if scope == "commit" {
            let sha = sha.ok_or_else(|| {
                WorktreeRouteError::Unprocessable("Could not resolve commit sha".to_string())
            })?;
            if !is_valid_commit_sha(sha) {
                return Err(WorktreeRouteError::Unprocessable(
                    "Could not resolve commit sha".to_string(),
                ));
            }
            let resolved_sha = rev_parse(&git_dir_str, &format!("{sha}^{{commit}}"))
                .await
                .map_err(|_| {
                    WorktreeRouteError::Unprocessable("Could not resolve commit sha".to_string())
                })?;
            let parent_sha = resolve_parent_sha(&git_dir_str, &resolved_sha)
                .await
                .map_err(|_| {
                    WorktreeRouteError::Unprocessable("Could not resolve commit sha".to_string())
                })?;

            let runner = GitRunner::new();
            let stdout = runner
                .run_raw(
                    &[
                        "-c",
                        "core.quotepath=false",
                        "diff",
                        "-z",
                        "--name-status",
                        &parent_sha,
                        &resolved_sha,
                    ],
                    Some(&git_dir),
                )
                .await
                .map_err(|e| {
                    WorktreeRouteError::Internal(format!("git diff --name-status failed: {e}"))
                })?;
            let entries = parse_branch_name_status(&stdout);
            let numstat = run_numstat_cmd(&git_dir, &[&parent_sha, &resolved_sha]).await;
            return Ok(merge_numstat(entries, numstat));
        }

        if scope == "branch" {
            let branch_base_sha = required_fork_point(
                &project,
                worktree,
                &git_dir_str,
                base,
                &[&wt_path, &git_dir],
            )
            .await?;

            let runner = GitRunner::new();
            let stdout = runner
                .run_raw(
                    &[
                        "-c",
                        "core.quotepath=false",
                        "diff",
                        "-z",
                        "--name-status",
                        &branch_base_sha,
                    ],
                    Some(&git_dir),
                )
                .await
                .map_err(|e| {
                    WorktreeRouteError::Internal(format!("git diff --name-status failed: {e}"))
                })?;
            let entries = parse_branch_name_status(&stdout);
            let numstat = run_numstat_cmd(&git_dir, &[&branch_base_sha]).await;
            return Ok(merge_numstat(entries, numstat));
        }

        // Local scope: git status -z -uall + git diff --numstat HEAD + in-process untracked numstat
        let runner = GitRunner::new();
        let stdout = runner
            .run_raw(&["status", "--porcelain=v1", "-z", "-uall"], Some(&git_dir))
            .await
            .map_err(|e| WorktreeRouteError::Internal(format!("git status failed: {e}")))?;
        let entries = parse_porcelain_z(&stdout);
        let mut numstat = run_numstat_cmd(&git_dir, &["HEAD"]).await;

        let untracked_paths: Vec<String> = entries
            .iter()
            .filter(|e| e.status == "?" && !numstat.contains_key(&e.path))
            .map(|e| e.path.clone())
            .collect();
        if !untracked_paths.is_empty() {
            let counted = count_untracked_numstat(&git_dir, untracked_paths).await;
            numstat.extend(counted);
        }

        let mut changed = merge_numstat(entries, numstat);
        for c in &mut changed {
            if c.status == "D" {
                continue;
            }
            if let Ok(meta) = tokio::fs::metadata(git_dir.join(&c.path)).await {
                c.mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64);
            }
        }
        Ok(changed)
    }

    // --- 15. GET /worktrees/:id/diffstat?scope=branch ---
    pub async fn diffstat(
        &self,
        wt_id: &str,
        scope: Option<&str>,
    ) -> Result<DiffStat, WorktreeRouteError> {
        self.diffstat_in_dir(wt_id, scope, None).await
    }

    pub async fn diffstat_in_dir(
        &self,
        wt_id: &str,
        scope: Option<&str>,
        dir: Option<&str>,
    ) -> Result<DiffStat, WorktreeRouteError> {
        let scope = scope.unwrap_or("branch");
        if scope != "branch" {
            return Err(WorktreeRouteError::Validation(
                "Unsupported scope; only 'branch' is supported".to_string(),
            ));
        }

        let project = self.find_project_for_worktree(wt_id).await?;
        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let valid_dir =
            validate_route_dir(&wt_path, dir).map_err(dir_err_to_worktree_route_error)?;
        let wt_str = wt_path.to_string_lossy().to_string();

        let base_sha = resolve_base_sha(
            &wt_str,
            Some(&worktree.base_branch),
            Some(&worktree.base_sha),
        )
        .await
        .map_err(|e| WorktreeRouteError::Internal(redact_paths(&e.to_string(), &[&wt_path])))?
        .ok_or_else(|| {
            WorktreeRouteError::Unprocessable(
                "Could not resolve base branch fork point".to_string(),
            )
        })?;

        let stat: GitDiffStat = get_diff_stat_in_dir(
            &wt_str,
            &base_sha,
            (!valid_dir.is_empty()).then_some(valid_dir.as_str()),
        )
        .await
        .map_err(|e| WorktreeRouteError::Internal(redact_paths(&e.to_string(), &[&wt_path])))?;

        Ok(DiffStat {
            insertions: stat.insertions as i64,
            deletions: stat.deletions as i64,
        })
    }

    // --- 16. GET /worktrees/:id/commits?limit=<n> ---
    pub async fn commits(
        &self,
        wt_id: &str,
        limit: Option<usize>,
        submodule: Option<&str>,
        base: Option<&str>,
    ) -> Result<CommitsResult, WorktreeRouteError> {
        self.commits_in_dir(wt_id, limit, submodule, base, None)
            .await
    }

    pub async fn commits_in_dir(
        &self,
        wt_id: &str,
        limit: Option<usize>,
        submodule: Option<&str>,
        base: Option<&str>,
        dir: Option<&str>,
    ) -> Result<CommitsResult, WorktreeRouteError> {
        let limit = limit.unwrap_or(200).clamp(1, 1000);
        let project = self.find_project_for_worktree(wt_id).await?;
        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let wt_str = wt_path.to_string_lossy().to_string();

        // A `submodule` param lists commits of that submodule's checkout rather
        // than the worktree root. This request never touches the network: it
        // answers from local refs, and `origin/<base>` is refreshed in the
        // background by `vst-diffstat` (announced as `worktree:head`).
        let git_dir = match resolve_submodule_dir_route(&wt_path, submodule).await {
            Ok(Some(dir)) => dir,
            Ok(None) => wt_path.clone(),
            Err(msg) => return Err(WorktreeRouteError::Unprocessable(msg)),
        };
        let valid_dir =
            validate_route_dir(&git_dir, dir).map_err(dir_err_to_worktree_route_error)?;
        let git_dir_str = git_dir.to_string_lossy().to_string();

        // The merge-base with the base branch (or the default branch). Only an
        // explicit `base` surfaces a failure; the plain view stays quiet.
        let wt_base = quiet_fork_point(&project, worktree, &wt_str, base, &[&wt_path]).await?;

        let mut base_pin_missing = false;
        let base_for_filter = if let Some(sub) = submodule {
            // The submodule's "on branch" base is the gitlink SHA the main
            // repo's own base pins for it. No base, or no gitlink there (added
            // later), means no base: everything is on-branch. A pin the
            // submodule's own object store lacks is reported, not hidden.
            let pin = match wt_base.as_deref() {
                Some(b) => submodule_pin_at(&wt_str, b, sub).await,
                None => None,
            };
            match classify_pin(&git_dir_str, wt_base.is_some(), pin).await {
                PinState::Present(p) => Some(p),
                PinState::Missing(_) => {
                    base_pin_missing = true;
                    None
                }
                PinState::NoBase | PinState::NoPin => None,
            }
        } else {
            wt_base
        };

        let commits = list_commits_in_dir(
            &git_dir_str,
            limit,
            base_for_filter.as_deref(),
            (!valid_dir.is_empty()).then_some(valid_dir.as_str()),
        )
        .await
        .map_err(|e| {
            WorktreeRouteError::Internal(redact_paths(&e.to_string(), &[&wt_path, &git_dir]))
        })?;

        let mapped = commits
            .into_iter()
            .map(|c| CommitLogEntry {
                sha: c.sha,
                short_sha: c.short_sha,
                author_name: c.author_name,
                author_email: c.author_email,
                date: c.date,
                subject: c.subject,
                body: c.body,
                insertions: c.insertions as i64,
                deletions: c.deletions as i64,
                has_binary_changes: c.has_binary_changes,
                is_on_branch: c.is_on_branch,
            })
            .collect();

        Ok(CommitsResult {
            commits: mapped,
            base_pin_missing,
        })
    }

    // --- 17. GET /worktrees/:id/submodules ---
    pub async fn submodules(
        &self,
        wt_id: &str,
        base: Option<&str>,
    ) -> Result<SubmodulesResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let wt_str = wt_path.to_string_lossy().to_string();

        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let wt_base = quiet_fork_point(&project, worktree, &wt_str, base, &[&wt_path]).await?;
        let spec = wt_base
            .as_deref()
            .map_or(BaseSpec::Unresolved, BaseSpec::Rev);
        let mapped = map_submodules(list_submodules_ranged(&wt_str, spec).await);

        Ok(SubmodulesResult { submodules: mapped })
    }

    // --- 18. GET /worktrees/:id/pr ---

    /// Read PR/MR status for this branch without writing the poller's state.
    pub async fn pr(&self, wt_id: &str) -> Result<PrLookupResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let worktree = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        let class = match self
            .scm
            .classify_repo(Path::new(&project.absolute_path))
            .await
        {
            Ok(class) => class,
            Err(RemoteProbeError::Git(_)) => return Ok(PrLookupResult::UnsupportedRemote),
            Err(RemoteProbeError::Probe(message)) => {
                return Err(WorktreeRouteError::ServiceUnavailable(message))
            }
        };
        let remote = match class {
            RemoteClass::Known(remote) => remote,
            RemoteClass::Unsupported { host, reason } => {
                return Ok(PrLookupResult::Error {
                    reason: PrErrorReason::Api,
                    message: unsupported_message(&host, &reason),
                    retry_after_ms: None,
                });
            }
            RemoteClass::Unknown => return Ok(PrLookupResult::UnsupportedRemote),
            RemoteClass::Transient => {
                return Err(WorktreeRouteError::ServiceUnavailable(
                    "git remote probe failed".into(),
                ));
            }
        };
        let kind = remote.provider;
        let provider = self.scm.provider(kind).ok_or_else(|| {
            WorktreeRouteError::ServiceUnavailable(format!(
                "{} provider unavailable",
                kind.display_name()
            ))
        })?;
        provider.invalidate_if_no_credentials();
        let key = remote.query_key(&worktree.branch);
        let deadline = tokio::time::Instant::now()
            + Duration::from_secs(vst_lifecycle::pr_poller::PR_FETCH_BUDGET_SECS);
        let mut merged = match provider
            .poll(vec![(remote, worktree.branch.clone())], deadline)
            .await
        {
            PollBatchOutcome::Merged(merged) => merged,
            PollBatchOutcome::NoCredentials => return Ok(PrLookupResult::NoCredentials),
            PollBatchOutcome::Transient(message) => {
                return Err(WorktreeRouteError::ServiceUnavailable(format!(
                    "{}: {message}",
                    kind.display_name()
                )));
            }
        };

        match merged.remove(&key) {
            Some(AccountMergedOutcome::Pr(data)) => Ok(PrLookupResult::Pr {
                pr: PrInfo {
                    number: data.number,
                    url: data.url,
                    title: data.title,
                    state: if data.state == ForgePrState::Open {
                        PrInfoState::Open
                    } else {
                        PrInfoState::Closed
                    },
                    merged: data.state == ForgePrState::Merged,
                    draft: data.draft,
                    author: None,
                    provider: Some(kind),
                },
            }),
            Some(AccountMergedOutcome::NoPr) => Ok(PrLookupResult::NoPr),
            Some(outcome @ AccountMergedOutcome::NotVisible) => Ok(PrLookupResult::Error {
                reason: PrErrorReason::Api,
                message: pr_error_message(kind, &outcome),
                retry_after_ms: None,
            }),
            Some(outcome @ AccountMergedOutcome::Auth) => Ok(PrLookupResult::Error {
                reason: PrErrorReason::Auth,
                message: pr_error_message(kind, &outcome),
                retry_after_ms: None,
            }),
            Some(AccountMergedOutcome::Unauthorized) => {
                // Credential resolution may already be in progress in the poller.
                let _ = tokio::time::timeout_at(deadline, provider.refresh_credentials()).await;
                Ok(PrLookupResult::NoCredentials)
            }
            Some(AccountMergedOutcome::NoCredentials) => Ok(PrLookupResult::NoCredentials),
            Some(AccountMergedOutcome::Transient) | None => {
                Err(WorktreeRouteError::ServiceUnavailable(pr_error_message(
                    kind,
                    &AccountMergedOutcome::Transient,
                )))
            }
        }
    }

    /// Whether `wt_id` names an existing worktree (used by the focus route).
    pub async fn worktree_exists(&self, wt_id: &str) -> bool {
        self.store
            .get_all_projects()
            .await
            .iter()
            .any(|project| project.worktrees.iter().any(|w| w.id == wt_id))
    }

    // --- 19. POST /worktrees/:id/open-file ---
    pub async fn open_file(
        &self,
        wt_id: &str,
        body: OpenFileBody,
    ) -> Result<(), WorktreeRouteError> {
        let path_str = body.path.trim();
        if path_str.is_empty() {
            return Err(WorktreeRouteError::Validation("path required".to_string()));
        }

        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let rel = self.open_key(wt_id, &wt_path, path_str).await?;

        self.pending_file_opens.append(wt_id, &rel);
        self.broadcaster.send(ServerEvent::FileOpen {
            worktree_id: wt_id.to_string(),
            path: rel,
        });

        Ok(())
    }

    // --- 19b. POST /worktrees/:id/resolve-link ---
    pub async fn resolve_link(
        &self,
        wt_id: &str,
        body: ResolveLinkBody,
    ) -> Result<ResolveLinkResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let root = self.paths.worktree_path(&project.id, wt_id);
        let home = vst_agents::home::home_dir();
        crate::artifact_gate::resolve_link_gated(
            self.artifacts.as_ref(),
            &ScopeKey::worktree(wt_id),
            &root,
            &body.path,
            body.cwd.as_deref(),
            &home,
        )
        .await
        .map_err(|e| match e {
            ResolveLinkError::Invalid(msg) => WorktreeRouteError::Validation(msg),
            ResolveLinkError::RootMissing => {
                WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' root not found"))
            }
        })
    }

    // --- POST /worktrees/:id/resolve-refs ---
    pub async fn resolve_refs(
        &self,
        wt_id: &str,
        body: ResolveRefsBody,
    ) -> Result<ResolveRefsResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let root = self.paths.worktree_path(&project.id, wt_id);
        compose_refs(
            Some(&self.scm),
            &root,
            Path::new(&project.absolute_path),
            &body,
        )
        .await
        .map_err(|e| WorktreeRouteError::Validation(e.to_string()))
    }

    // --- 20. GET /worktrees/:id/pending-file-opens ---
    pub async fn get_pending_file_opens(
        &self,
        wt_id: &str,
    ) -> Result<PendingFileOpens, WorktreeRouteError> {
        let _ = self.find_project_for_worktree(wt_id).await?;
        let paths = self.pending_file_opens.get(wt_id);
        Ok(PendingFileOpens { paths })
    }

    // --- 21. DELETE /worktrees/:id/pending-file-opens ---
    pub async fn delete_pending_file_opens(&self, wt_id: &str) -> Result<(), WorktreeRouteError> {
        let _ = self.find_project_for_worktree(wt_id).await?;
        self.pending_file_opens.clear(wt_id);
        Ok(())
    }

    // --- 22. GET /worktrees/:id/open-files (durable open-file set) ---
    pub async fn list_open_files(
        &self,
        wt_id: &str,
    ) -> Result<OpenFilesResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let wt = project
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        Ok(OpenFilesResult {
            paths: wt.open_files.clone(),
        })
    }

    // --- 23. POST /worktrees/:id/open-files (durable open-file set) ---
    pub async fn open_file_durable(
        &self,
        wt_id: &str,
        body: OpenFilesBody,
    ) -> Result<OpenFilesResult, WorktreeRouteError> {
        if body.all {
            return Err(WorktreeRouteError::Validation(
                "all is not valid on POST".to_string(),
            ));
        }
        let path_str = body.path.trim();
        if path_str.is_empty() {
            return Err(WorktreeRouteError::Validation("path required".to_string()));
        }

        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let rel = self.open_key(wt_id, &wt_path, path_str).await?;
        let old_key = match body.replaces.as_deref().map(str::trim) {
            Some(r) if !r.is_empty() => Some(
                self.open_key(wt_id, &wt_path, r)
                    .await
                    .unwrap_or_else(|_| r.to_string()),
            ),
            _ => None,
        };

        let wt_id_owned = wt_id.to_string();
        let rel_owned = rel.clone();
        let updated = self
            .store
            .mutate_project(&project.id, move |p| {
                let wt = p.worktrees.iter_mut().find(|w| w.id == wt_id_owned);
                let Some(wt) = wt else {
                    return Err(StoreError::Mutation("Worktree not found".to_string()));
                };
                apply_open_swap(&mut wt.open_files, rel_owned, old_key.as_deref());
                Ok(p.clone())
            })
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        let wt = updated
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let paths = wt.open_files.clone();

        self.broadcaster.send(ServerEvent::OpenFilesChanged {
            worktree_id: Some(wt_id.to_string()),
            project_id: None,
            paths: paths.clone(),
            client_id: body.client_id,
        });

        Ok(OpenFilesResult { paths })
    }

    // --- 24. DELETE /worktrees/:id/open-files (durable open-file set) ---
    pub async fn close_file_durable(
        &self,
        wt_id: &str,
        body: OpenFilesBody,
    ) -> Result<OpenFilesResult, WorktreeRouteError> {
        if body.replaces.is_some() {
            return Err(WorktreeRouteError::Validation(
                "replaces is not valid on DELETE".to_string(),
            ));
        }
        let path_str = body.path.trim();
        let clear_all = body.all;
        if !clear_all && path_str.is_empty() {
            return Err(WorktreeRouteError::Validation("path required".to_string()));
        }

        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let rel = if clear_all {
            String::new()
        } else {
            match resolve_inside_worktree(&wt_path, path_str) {
                Ok(_) => self.open_key(wt_id, &wt_path, path_str).await?,
                // An out-of-repo artifact tab: closable whenever it is stored, even
                // after its row was evicted or removed (Decision 6).
                Err(_)
                    if Path::new(path_str).is_absolute()
                        && project.worktrees.iter().any(|w| {
                            w.id == wt_id && w.open_files.iter().any(|f| f == path_str)
                        }) =>
                {
                    path_str.to_string()
                }
                Err(e) => return Err(e),
            }
        };

        let wt_id_owned = wt_id.to_string();
        let updated = self
            .store
            .mutate_project(&project.id, move |p| {
                let wt = p.worktrees.iter_mut().find(|w| w.id == wt_id_owned);
                let Some(wt) = wt else {
                    return Err(StoreError::Mutation("Worktree not found".to_string()));
                };
                if clear_all {
                    wt.open_files.clear();
                } else {
                    wt.open_files.retain(|f| f != &rel);
                }
                Ok(p.clone())
            })
            .await
            .map_err(|_| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;

        let wt = updated
            .worktrees
            .iter()
            .find(|w| w.id == wt_id)
            .ok_or_else(|| WorktreeRouteError::NotFound(format!("Worktree '{wt_id}' not found")))?;
        let paths = wt.open_files.clone();

        self.broadcaster.send(ServerEvent::OpenFilesChanged {
            worktree_id: Some(wt_id.to_string()),
            project_id: None,
            paths: paths.clone(),
            client_id: body.client_id,
        });

        Ok(OpenFilesResult { paths })
    }

    // --- 22. GET /worktrees/:id/gutter/* ---
    pub async fn gutter(
        &self,
        wt_id: &str,
        file_path: &str,
        scope: Option<&str>,
        base: Option<&str>,
    ) -> Result<GutterResult, WorktreeRouteError> {
        let project = self.find_project_for_worktree(wt_id).await?;
        let wt_path = self.paths.worktree_path(&project.id, wt_id);
        let abs_path = resolve_inside_worktree(&wt_path, file_path)?;
        confine_only(&wt_path, &abs_path)
            .await
            .map_err(gate_to_route_error)?;

        // Compute relative path for git commands
        let rel_path = abs_path
            .strip_prefix(&wt_path)
            .map_err(|_| {
                WorktreeRouteError::Unprocessable("path outside worktree root".to_string())
            })?
            .to_string_lossy()
            .to_string();

        // `branch` diffs against the base-branch fork point (same base the
        // diff/diffstat endpoints use), or the default branch's with
        // `base=default`; anything else is local (HEAD).
        let against = if scope == Some("branch") {
            let worktree = project
                .worktrees
                .iter()
                .find(|w| w.id == wt_id)
                .ok_or_else(|| WorktreeRouteError::NotFound("worktree not found".to_string()))?;
            let git_dir_str = wt_path.to_string_lossy().to_string();
            let sha =
                required_fork_point(&project, worktree, &git_dir_str, base, &[&wt_path]).await?;
            if !is_valid_commit_sha(&sha) {
                return Err(WorktreeRouteError::Unprocessable(
                    "Could not resolve base branch fork point".to_string(),
                ));
            }
            sha
        } else {
            "HEAD".to_string()
        };

        compute_git_gutter_against(&wt_path, &rel_path, &abs_path, file_path, &against)
            .await
            .map_err(|e| match e {
                GutterError::NotFound(msg) => WorktreeRouteError::NotFound(msg),
                GutterError::Unprocessable(msg) => WorktreeRouteError::Unprocessable(msg),
                GutterError::Internal(msg) => WorktreeRouteError::Internal(msg),
            })
    }

    /// Persisted `openFiles` entry for `path_str`: repo-relative inside the
    /// worktree; for an absolute path outside it, the canonical path of a LIVE
    /// artifact row of this worktree (anything else is 403).
    async fn open_key(
        &self,
        wt_id: &str,
        wt_path: &Path,
        path_str: &str,
    ) -> Result<String, WorktreeRouteError> {
        match resolve_inside_worktree(wt_path, path_str) {
            Ok(abs) => Ok(abs
                .strip_prefix(wt_path)
                .map_err(|_| {
                    WorktreeRouteError::Unprocessable("path outside worktree root".to_string())
                })?
                .to_string_lossy()
                .to_string()),
            Err(_) if Path::new(path_str).is_absolute() => artifact_open_path(
                self.artifacts.as_ref(),
                &ScopeKey::worktree(wt_id),
                path_str,
            )
            .await
            .map_err(gate_to_route_error),
            Err(e) => Err(e),
        }
    }

    // Helper: locate project containing worktree
    async fn find_project_for_worktree(
        &self,
        wt_id: &str,
    ) -> Result<ProjectRecord, WorktreeRouteError> {
        let all = self.store.get_all_projects().await;
        for p in all {
            if p.worktrees.iter().any(|w| w.id == wt_id) {
                return Ok(p);
            }
        }
        Err(WorktreeRouteError::NotFound(format!(
            "Worktree '{wt_id}' not found"
        )))
    }

    async fn fetch_origin(&self, repo_path: &str, base_branch: &str) -> Result<(), ()> {
        let mut cmd = Command::new(vst_proc::path_lookup::tool_program("git"));
        cmd.args(["fetch", "origin", base_branch])
            .current_dir(repo_path)
            .env("GIT_TERMINAL_PROMPT", "0");
        let _ = cmd.output().await;
        Ok(())
    }
}

#[derive(Debug)]
pub enum GutterError {
    NotFound(String),
    Unprocessable(String),
    Internal(String),
}

/// `git diff --no-color --find-renames HEAD -- <pathspecs>` in `root`.
async fn git_diff_against(
    root: &Path,
    base: &str,
    pathspecs: &[String],
) -> std::io::Result<std::process::Output> {
    let mut cmd = Command::new(vst_proc::path_lookup::tool_program("git"));
    cmd.current_dir(root).args([
        "-c",
        "color.diff=false",
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-color",
        "--find-renames",
        base,
        "--",
    ]);
    for p in pathspecs {
        cmd.arg(p);
    }
    cmd.output().await
}

/// Find the old path `rel_path` was renamed from, via `git status --porcelain`.
/// `--untracked-files=no` skips the untracked-file scan (the expensive part of
/// a repo-wide `git status`) — the rename pairing is preserved.
async fn find_rename_source(root: &Path, rel_path: &str) -> Option<String> {
    let status_output = Command::new(vst_proc::path_lookup::tool_program("git"))
        // Polled every ~2 s by the gutter: never take `index.lock` (an
        // agent's concurrent `git add`/`commit` would hit "index.lock exists").
        .args([
            "--no-optional-locks",
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=no",
        ])
        .current_dir(root)
        .output()
        .await
        .ok()?;
    if !status_output.status.success() {
        return None;
    }
    let bytes = status_output.stdout;
    let mut iter = bytes.split(|&b| b == 0);
    while let Some(item) = iter.next() {
        // Rename/copy entries carry a second null-terminated path; consume it
        // either way so it isn't misparsed as a standalone entry below.
        if item.len() > 3
            && (item[0] == b'R' || item[1] == b'R' || item[0] == b'C' || item[1] == b'C')
        {
            let new_p = String::from_utf8_lossy(&item[3..]);
            if let Some(old_item) = iter.next() {
                let old_p = String::from_utf8_lossy(old_item);
                // Only a rename's old path belongs in the diff pathspecs — a
                // copy's second path is the copy target, not a rename source.
                if (item[0] == b'R' || item[1] == b'R') && new_p == rel_path {
                    return Some(old_p.to_string());
                }
            }
        }
    }
    None
}

/// True when the diff output adds every line of the file (single hunk starting
/// at `-0,0` with only `+` lines) — a staged new file or a staged rename, where
/// HEAD may still hold the old path.
fn is_whole_file_added(diff_stdout: &str) -> bool {
    let mut in_hunk = false;
    for line in diff_stdout.lines() {
        if line.starts_with("@@") {
            if in_hunk {
                return false; // second hunk → not a pure full-add
            }
            in_hunk = true;
            if !line.contains("-0,0") {
                return false;
            }
        } else if in_hunk && (line.starts_with('-') || line.starts_with(' ')) {
            return false;
        }
    }
    in_hunk
}

/// Shared git gutter calculation for worktrees and projects.
pub async fn compute_git_gutter(
    root: &Path,
    rel_path: &str,
    abs_path: &Path,
    file_path: &str,
) -> Result<GutterResult, GutterError> {
    compute_git_gutter_against(root, rel_path, abs_path, file_path, "HEAD").await
}

/// Gutter marks relative to `base`: `"HEAD"` for local changes, or the
/// worktree's resolved base-branch fork sha for the branch scope.
pub async fn compute_git_gutter_against(
    root: &Path,
    rel_path: &str,
    abs_path: &Path,
    file_path: &str,
    base: &str,
) -> Result<GutterResult, GutterError> {
    // No line marks for a video or an oversized file: neither it nor its diff is read into memory (clients poll).
    let video = vst_artifacts::reader::video_mime(abs_path).is_some();
    let skip = tokio::fs::metadata(abs_path)
        .await
        .is_ok_and(|m| video || m.len() > crate::file_serving::HARD_LIMIT);
    if skip {
        return Ok(GutterResult::default());
    }

    // Explicit unborn-HEAD check: exit 128 from `git diff` is git's generic
    // fatal code (dubious ownership, a corrupt index, a bad pathspec) —
    // treating it as "unborn" paints the whole file as added even when HEAD
    // exists. `rev-parse --verify` fails only when there is no HEAD to diff
    // against.
    let head_check = Command::new(vst_proc::path_lookup::tool_program("git"))
        .args(["rev-parse", "--verify", "-q", "HEAD"])
        .current_dir(root)
        .output()
        .await
        .map_err(|e| GutterError::Internal(format!("Failed to run git rev-parse: {e}")))?;
    if !head_check.status.success() {
        // Only an unborn HEAD in a real repo means "everything is added". A
        // non-repo or an unreadable one (dubious ownership) fails `--git-dir`
        // too — that's an error, not a whole-file green gutter.
        let git_dir = Command::new(vst_proc::path_lookup::tool_program("git"))
            .args(["rev-parse", "--git-dir"])
            .current_dir(root)
            .output()
            .await
            .map_err(|e| GutterError::Internal(format!("Failed to run git rev-parse: {e}")))?;
        if !git_dir.status.success() {
            return Err(GutterError::Internal(
                "not a readable git repository".to_string(),
            ));
        }
        return read_all_added(abs_path, file_path).await;
    }

    let diff_output = git_diff_against(root, base, &[rel_path.to_string()])
        .await
        .map_err(|e| GutterError::Internal(format!("Failed to run git diff: {e}")))?;

    if !diff_output.status.success() && diff_output.status.code() != Some(1) {
        return Err(GutterError::Internal("git diff failed".to_string()));
    }

    let stdout_for_ambiguity_check = String::from_utf8_lossy(&diff_output.stdout);

    // Common case: a modified file with a real diff — parse it directly. The
    // rename lookup below (`git status`) is only needed when the diff can't be
    // the whole story: empty (file not at this path in HEAD — renamed or
    // untracked) or a whole-file add (staged rename: HEAD still has the old
    // path). Running `git status` on every request would cost a repo-wide
    // status per gutter poll (every 2s per open file).
    if !stdout_for_ambiguity_check.trim().is_empty()
        && !is_whole_file_added(&stdout_for_ambiguity_check)
    {
        return Ok(parse_diff_hunk(&stdout_for_ambiguity_check));
    }

    // Empty diff: a tracked file at this path has no changes; an untracked
    // one is either brand-new or a rename target (checked below).
    if stdout_for_ambiguity_check.trim().is_empty() {
        let check_tracked = Command::new(vst_proc::path_lookup::tool_program("git"))
            .args(["ls-files", "--error-unmatch", "--", rel_path])
            .current_dir(root)
            .output()
            .await
            .map_err(|e| GutterError::Internal(format!("Failed to run git ls-files: {e}")))?;

        if check_tracked.status.success() {
            return Ok(GutterResult::default());
        }
    }

    // Rename lookup: find the old path `rel_path` was renamed from and re-run
    // the diff with both paths so the rename's edits show as modifications
    // instead of a full add+delete.
    if let Some(old_p) = find_rename_source(root, rel_path).await {
        let both = git_diff_against(root, base, &[rel_path.to_string(), old_p])
            .await
            .map_err(|e| GutterError::Internal(format!("Failed to run git diff: {e}")))?;
        if !both.status.success() && both.status.code() != Some(1) {
            return Err(GutterError::Internal("git diff failed".to_string()));
        }
        let both_stdout = String::from_utf8_lossy(&both.stdout);
        if both_stdout.trim().is_empty() {
            // 100%-similarity rename: content unchanged → no marks.
            return Ok(GutterResult::default());
        }
        return Ok(parse_diff_hunk(&both_stdout));
    }

    // Untracked file (or a whole-file add with no rename): brand-new content.
    if stdout_for_ambiguity_check.trim().is_empty() {
        return read_all_added(abs_path, file_path).await;
    }
    Ok(parse_diff_hunk(&stdout_for_ambiguity_check))
}

pub async fn read_all_added(abs_path: &Path, file_path: &str) -> Result<GutterResult, GutterError> {
    match tokio::fs::read(abs_path).await {
        Ok(content) => {
            if let Ok(text) = String::from_utf8(content) {
                let line_count = text.lines().count() as u32;
                if line_count > 0 {
                    let capped = line_count.min(GUTTER_MAX_LINES);
                    let added = (1..=capped).collect();
                    Ok(GutterResult {
                        added,
                        deleted: vec![],
                        modified: vec![],
                    })
                } else {
                    Ok(GutterResult::default())
                }
            } else {
                Ok(GutterResult::default())
            }
        }
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                Err(GutterError::NotFound(format!(
                    "File not found: {file_path}"
                )))
            } else {
                Err(GutterError::Unprocessable(e.to_string()))
            }
        }
    }
}

/// Parse unified diff output into line-level gutter marks.
/// Implements the block-flush algorithm: accumulate additions and deletions,
/// flush on context lines or new hunks, classifying blocks as added/deleted/modified.
pub fn parse_diff_hunk(diff_stdout: &str) -> GutterResult {
    let mut added = Vec::new();
    let mut deleted = Vec::new();
    let mut modified = Vec::new();

    let mut new_line: u32 = 0;
    let mut in_hunk: bool = false;
    let mut dels: u32 = 0;
    let mut adds: Vec<u32> = Vec::new();
    let mut block_start: u32 = 0;

    for line in diff_stdout.lines() {
        if line.starts_with("@@") {
            // Flush accumulated changes at hunk boundary
            flush_block(
                &mut dels,
                &mut adds,
                &mut modified,
                &mut added,
                &mut deleted,
                block_start,
            );
            in_hunk = true;
            new_line = parse_new_start(line);
        } else if !in_hunk || line.starts_with('\\') {
            // Skip pre-hunk lines and "\ No newline at end of file"
            continue;
        } else if line.starts_with('+') {
            if dels == 0 && adds.is_empty() {
                block_start = new_line;
            }
            adds.push(new_line);
            new_line += 1;
        } else if line.starts_with('-') {
            if dels == 0 && adds.is_empty() {
                block_start = new_line;
            }
            dels += 1;
            // new_line is NOT advanced for a deletion
        } else {
            // Context line or other
            flush_block(
                &mut dels,
                &mut adds,
                &mut modified,
                &mut added,
                &mut deleted,
                block_start,
            );
            new_line += 1;
        }
    }

    // Final flush in case diff ends mid-block
    flush_block(
        &mut dels,
        &mut adds,
        &mut modified,
        &mut added,
        &mut deleted,
        block_start,
    );

    GutterResult {
        added,
        deleted,
        modified,
    }
}

/// Helper function to flush accumulated change blocks.
fn flush_block(
    dels: &mut u32,
    adds: &mut Vec<u32>,
    modified: &mut Vec<u32>,
    added: &mut Vec<u32>,
    deleted: &mut Vec<u32>,
    block_start: u32,
) {
    if *dels > 0 && !adds.is_empty() {
        // Replacement block: both adds and dels
        modified.extend(adds.iter());
    } else if !adds.is_empty() {
        // Pure insertion
        added.extend(adds.iter());
    } else if *dels > 0 {
        // Pure deletion
        deleted.push(block_start.saturating_sub(1));
    }
    *dels = 0;
    adds.clear();
}

/// Parse the "new" line number from a hunk header: `@@ -a,b +c,d @@`
/// Returns the line number after `+`, or 1 if parsing fails.
pub fn parse_new_start(hunk_line: &str) -> u32 {
    // Find the substring starting after '+' up to the next ',' or ' '
    if let Some(plus_pos) = hunk_line.find('+') {
        let after_plus = &hunk_line[plus_pos + 1..];
        let end_pos = after_plus
            .find(|c: char| c == ',' || c == ' ')
            .unwrap_or(after_plus.len());
        if let Ok(num) = after_plus[..end_pos].parse::<u32>() {
            return num;
        }
    }
    1 // Default to 1 on parse failure
}

#[derive(Debug)]
pub struct DiffResponse {
    pub etag: String,
    pub content: String,
}

pub use crate::search_util::truncate_snippet;

pub async fn serialize_worktree_json_with_store(
    store: &StoreHandle,
    project_id: &str,
    w: &WorktreeRecord,
) -> serde_json::Map<String, serde_json::Value> {
    let worktree = serialize_worktree_with_store(store, project_id, w).await;
    serde_json::to_value(worktree)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

async fn get_fs_stat(mount_point: &str) -> Result<DiskDevice, WorktreeRouteError> {
    let output = Command::new("df")
        .args(["-k", "-P", mount_point])
        .output()
        .await;

    if let Ok(out) = output {
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let lines: Vec<&str> = stdout.lines().collect();
            if lines.len() >= 2 {
                let parts: Vec<&str> = lines[1].split_whitespace().collect();
                // Format: Filesystem 1024-blocks Used Available Capacity Mounted_on
                if parts.len() >= 6 {
                    let total_1k: i64 = parts[1].parse().unwrap_or(0);
                    let used_1k: i64 = parts[2].parse().unwrap_or(0);
                    let avail_1k: i64 = parts[3].parse().unwrap_or(0);
                    let mount = parts[5].to_string();
                    return Ok(DiskDevice {
                        used_bytes: used_1k * 1024,
                        total_bytes: total_1k * 1024,
                        available_bytes: avail_1k * 1024,
                        mount_point: mount,
                    });
                }
            }
        }
    }

    Ok(DiskDevice {
        used_bytes: 0,
        total_bytes: 0,
        available_bytes: 0,
        mount_point: mount_point.to_string(),
    })
}

async fn dir_disk_usage(path: &Path) -> i64 {
    let mut cmd = Command::new("du");
    if cfg!(target_os = "macos") {
        cmd.arg("-sk");
    } else {
        cmd.arg("-sb");
    }
    cmd.arg(path);
    let output = match cmd.output().await {
        Ok(o) => o,
        Err(_) => return 0,
    };
    if !output.status.success() {
        return 0;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let first = stdout.split('\t').next().unwrap_or("0");
    let num: i64 = first.trim().parse().unwrap_or(0);
    if cfg!(target_os = "macos") {
        num * 1024
    } else {
        num
    }
}

/// Map git-layer submodule info to the REST shape. Shared by the worktree and
/// project (direct session) `/submodules` routes.
pub fn map_submodules(subs: Vec<vst_git::git::SubmoduleInfo>) -> Vec<SubmoduleInfo> {
    subs.into_iter()
        .map(|s| SubmoduleInfo {
            path: s.path,
            sha: s.sha,
            short_sha: s.short_sha,
            branch: s.branch,
            subject: s.subject,
            status: match s.status {
                vst_git::git::SubmoduleStatus::Clean => SubmoduleStatus::Clean,
                vst_git::git::SubmoduleStatus::Modified => SubmoduleStatus::Modified,
                vst_git::git::SubmoduleStatus::OutOfDate => SubmoduleStatus::OutOfDate,
                vst_git::git::SubmoduleStatus::Uninitialized => SubmoduleStatus::Uninitialized,
            },
            head_branch: s.head_branch,
            recorded: s.recorded,
            recorded_sha: s.recorded_sha,
            dirty: s.dirty,
            base: s.base.map(|b| SubmoduleBase {
                kind: match b.kind {
                    BaseKind::Same => SubmoduleBaseKind::Same,
                    BaseKind::Ahead => SubmoduleBaseKind::Ahead,
                    BaseKind::Differs => SubmoduleBaseKind::Differs,
                    BaseKind::New => SubmoduleBaseKind::New,
                    BaseKind::Missing => SubmoduleBaseKind::Missing,
                },
                ahead: b.ahead,
                behind: b.behind,
                pin: b.pin,
            }),
            probe_failed: s.probe_failed,
        })
        .collect()
}

#[cfg(test)]
mod redact_tests {
    use super::*;

    #[test]
    fn redact_paths_replaces_root() {
        assert_eq!(
            redact_paths("fatal: /a/b/wt/x: bad", &[Path::new("/a/b/wt")]),
            "fatal: <worktree>/x: bad"
        );
    }
}

/// Add `rel` to a durable open-files list. When `old` is present in the list the
/// path is swapped at the same index (or `old` is dropped if `rel` is already
/// open elsewhere); otherwise it is appended. The list never holds duplicates.
pub(crate) fn apply_open_swap(files: &mut Vec<String>, rel: String, old: Option<&str>) {
    if let Some(old) = old {
        if let Some(i) = files.iter().position(|f| f == old) {
            if files.contains(&rel) && old != rel {
                files.remove(i);
            } else {
                files[i] = rel;
            }
            return;
        }
    }
    if !files.contains(&rel) {
        files.push(rel);
    }
}

pub(crate) fn validate_route_dir(
    root: &Path,
    dir: Option<&str>,
) -> Result<String, vst_agents::context::DirValidationError> {
    vst_agents::context::validate_dir(root, dir.unwrap_or(""))
}

pub(crate) fn dir_err_to_worktree_route_error(
    e: vst_agents::context::DirValidationError,
) -> WorktreeRouteError {
    match e {
        vst_agents::context::DirValidationError::OutsideCheckout(_) => {
            WorktreeRouteError::Validation("dir_outside_checkout".to_string())
        }
        vst_agents::context::DirValidationError::NotFound(_) => {
            WorktreeRouteError::NotFound("dir_not_found".to_string())
        }
    }
}

pub(crate) fn filter_changed_paths_dir(paths: &mut Vec<ChangedPath>, dir: &str) {
    if dir.is_empty() {
        return;
    }
    let prefix = format!("{dir}/");
    paths.retain(|p| p.path == dir || p.path.starts_with(&prefix));
    for p in paths {
        if let Some(stripped) = p.path.strip_prefix(&prefix) {
            p.path = stripped.to_string();
        }
    }
}

pub(crate) fn join_route_file_path(dir: &str, file_path: &str) -> String {
    if dir.is_empty() {
        file_path.to_string()
    } else if file_path.is_empty() {
        dir.to_string()
    } else {
        format!("{dir}/{}", file_path.trim_start_matches('/'))
    }
}
