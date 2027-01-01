//! Tests for `ProjectRoutes` (dispatch #7).
//!
//! Covers:
//! - Pure helpers: `expand_tilde`, `resolve_inside_dir` (traversal protection), `assert_safe_to_delete`, `serialize_project`
//! - `GET /projects` (ordering: oldest-first by created_at, tie-break on id)
//! - `GET /projects/:projectId/branches` (git repo with default/branches, non-git empty, 404 missing)
//! - `POST /projects` (register existing directory):
//!   - validation (empty, non-absolute, non-existent, already registered conflict)
//!   - custom prefix validation and collision
//!   - prefix generation & uniqueness
//!   - optional git setup
//! - `POST /projects/create` (create brand new project):
//!   - real git repo creation with git init & default branch
//!   - validation (empty name, path separators / \, .., dotfile, parent missing, existing dir conflict, existing id conflict)
//!   - start_agent in worktree mode: creates worktree, sets up session, emits `ProjectCreated`, `WorktreeCreated`, `SessionCreated`
//!   - start_agent in direct session mode: sets up direct session, emits `ProjectCreated`, `SessionCreated`
//! - `PATCH /projects/:id` (toggle hidden flag with idempotent fast-path, 404 missing)
//! - `DELETE /projects/:id` (releases sessions, removes worktrees, removes data dir, broadcasts delete events)
//! - `GET /projects/:projectId/tree` (lazy directory listing with ignore filter, 404 missing)
//! - `GET /projects/:projectId/file-list` (flat file listing via ripgrep/walk, 404 missing)
//! - `GET /projects/:projectId/files/*` (file contents, images, size limits, binary limit, ETag, 404 missing)

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use tempfile::tempdir;
use vst_agents::home::with_home;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_git::paths::Paths;
use vst_routes::projects::{
    assert_safe_to_delete, expand_tilde, resolve_inside_dir, serialize_project, ProjectRouteError,
    ProjectRoutes,
};
use vst_routes::worktrees::{FileResponse, WorktreeRoutes};
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::projects::{
    CreateNewProjectBody, CreateProjectBody, OpenFilesBody, PatchProjectBody, StartAgent,
};
use vst_types::rest::shared::Mode;
use vst_types::rest::worktrees::{CreateWorktreeBody, ResolveLinkBody, ResolveLinkResult};
use vst_types::{Channel, CliId, ProjectRecord};

fn test_env() -> (tempfile::TempDir, StoreHandle, Broadcaster, ProjectRoutes) {
    let dir = tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    let broadcaster = Broadcaster::new(32);
    let json_registry = Arc::new(JsonAgentRegistry::new());
    let tmux = vst_proc::test_support::isolated_tmux();
    let paths = Paths::with_home(dir.path().join(".vibe-station"));
    let routes = ProjectRoutes::new(
        store.clone(),
        broadcaster.clone(),
        json_registry,
        tmux,
        4000,
        Default::default(),
    )
    .with_paths(paths);
    (dir, store, broadcaster, routes)
}

fn init_git_repo(path: &Path) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(path)
            .status()
            .expect("git command failed");
        assert!(status.success(), "git command {:?} failed", args);
    };

    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test User"]);
    std::fs::write(path.join("README.md"), "# Initial Commit\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "Initial commit"]);
}

fn setup_temp_mode(home_path: &Path, mode_id: &str, cli: CliId) {
    let vst_dir = home_path.join(".vibe-station");
    std::fs::create_dir_all(&vst_dir).unwrap();
    let mode = Mode {
        id: mode_id.to_string(),
        name: mode_id.to_string(),
        cli,
        context: "test-context".to_string(),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        model: Some("test-model".to_string()),
        icon: None,
    };
    let modes_json = serde_json::to_string(&vec![mode]).unwrap();
    std::fs::write(vst_dir.join("modes.json"), modes_json).unwrap();
}

#[tokio::test]
async fn test_pure_helpers() {
    let temp = tempdir().unwrap();
    let home = temp.path().to_path_buf();

    {
        let _guard = with_home(home.clone());
        assert_eq!(expand_tilde("~"), home.to_string_lossy());
        assert_eq!(
            expand_tilde("~/foo/bar"),
            home.join("foo/bar").to_string_lossy()
        );
        assert_eq!(expand_tilde("/var/log"), "/var/log");
    }

    // resolve_inside_dir
    let root = temp.path().join("my-project");
    std::fs::create_dir_all(&root).unwrap();

    let resolved = resolve_inside_dir(&root, "src/main.rs").unwrap();
    assert_eq!(resolved, root.join("src/main.rs"));

    // Traversal rejection
    let err = resolve_inside_dir(&root, "../outside.txt").unwrap_err();
    match err {
        ProjectRouteError::AccessDenied(msg) => {
            assert!(msg.contains("Access denied"));
        }
        other => panic!("expected AccessDenied, got {other:?}"),
    }

    // assert_safe_to_delete
    let vst_home = home.join(".vibe-station");
    std::fs::create_dir_all(&vst_home).unwrap();
    let project_data_dir = vst_home.join("projects").join("my-proj");
    std::fs::create_dir_all(&project_data_dir).unwrap();

    // Valid data dir inside vst_home, not overlapping source
    assert!(assert_safe_to_delete(&project_data_dir, &vst_home, "/home/user/my-proj").is_ok());

    // Target outside vst_home
    assert!(assert_safe_to_delete(&home.join("other"), &vst_home, "").is_err());

    // Target is exactly vst_home
    assert!(assert_safe_to_delete(&vst_home, &vst_home, "").is_err());

    // serialize_project
    let rec = ProjectRecord {
        id: "p-rec".into(),
        absolute_path: "/abs/path".into(),
        prefix: "pr".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01".into(),
        hidden: Some(true),
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    let serialized = serialize_project(&rec);
    assert_eq!(serialized.id, "p-rec");
    assert!(serialized.hidden);
    assert!(serialized.is_git);
}

#[tokio::test]
async fn test_list_projects_order() {
    let (_dir, store, _broadcaster, routes) = test_env();

    // Create 3 projects with different created_at
    let p1 = ProjectRecord {
        id: "proj-b".into(),
        absolute_path: "/tmp/proj-b".into(),
        prefix: "pb".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-02T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    let p2 = ProjectRecord {
        id: "proj-a".into(),
        absolute_path: "/tmp/proj-a".into(),
        prefix: "pa".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    let p3 = ProjectRecord {
        id: "proj-c".into(),
        absolute_path: "/tmp/proj-c".into(),
        prefix: "pc".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-02T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };

    store.add_project(p1).await.unwrap();
    store.add_project(p2).await.unwrap();
    store.add_project(p3).await.unwrap();

    let list = routes.list_projects().await;
    assert_eq!(list.len(), 3);
    // Oldest first: p2 (2026-01-01), then p1 ("proj-b") and p3 ("proj-c") tie on created_at -> broken by id
    assert_eq!(list[0].id, "proj-a");
    assert_eq!(list[1].id, "proj-b");
    assert_eq!(list[2].id, "proj-c");
}

#[tokio::test]
async fn test_project_map_unknown_id_is_not_found() {
    let (_dir, _store, _broadcaster, routes) = test_env();
    let err = routes.get_project_map("nope").await.unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)), "{err:?}");
}

#[tokio::test]
async fn test_project_map_callers_share_only_a_run_that_started_after_them() {
    let (dir, store, _broadcaster, routes) = test_env();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    register_git_project(&store, "p", &repo).await;

    // One poll each, in order: `first` starts its run, then `late` and `third` queue behind it.
    let first = routes.get_project_map("p");
    let late = routes.get_project_map("p");
    let third = routes.get_project_map("p");
    tokio::pin!(first, late, third);
    tokio::select! {
        biased;
        _ = &mut first => panic!("first run finished in one poll"),
        () = std::future::ready(()) => {}
    }
    tokio::select! {
        biased;
        _ = &mut late => panic!("late caller did not wait"),
        () = std::future::ready(()) => {}
    }
    tokio::select! {
        biased;
        _ = &mut third => panic!("third caller did not wait"),
        () = std::future::ready(()) => {}
    }
    let before = first.await.unwrap();

    let commit = || {
        let status = Command::new("git")
            .args(["commit", "--allow-empty", "-m", "next"])
            .current_dir(&repo)
            .status()
            .unwrap();
        assert!(status.success());
    };

    // `late` has not been polled again, so its run sees this commit.
    commit();
    let after = late.await.unwrap();
    assert_ne!(before.main_sha, after.main_sha);

    // `third` was already waiting when that run started, so it shares the result.
    commit();
    let shared = third.await.unwrap();
    assert_eq!(shared.main_sha, after.main_sha);
}

#[tokio::test]
async fn test_list_project_branches() {
    let (dir, store, _broadcaster, routes) = test_env();

    // 404 case
    let err = routes
        .list_project_branches("non-existent")
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));

    // Non-git directory
    let non_git_dir = dir.path().join("not-git");
    std::fs::create_dir_all(&non_git_dir).unwrap();
    let p_non_git = ProjectRecord {
        id: "not-git".into(),
        absolute_path: non_git_dir.to_string_lossy().into(),
        prefix: "ng".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p_non_git).await.unwrap();

    let branches_res = routes.list_project_branches("not-git").await.unwrap();
    assert!(branches_res.branches.is_empty());
    assert!(branches_res.default_branch.is_none());

    // Git directory
    let git_dir = dir.path().join("real-git");
    std::fs::create_dir_all(&git_dir).unwrap();
    init_git_repo(&git_dir);

    let p_git = ProjectRecord {
        id: "real-git".into(),
        absolute_path: git_dir.to_string_lossy().into(),
        prefix: "rg".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p_git).await.unwrap();

    let branches_res = routes.list_project_branches("real-git").await.unwrap();
    assert_eq!(branches_res.default_branch.as_deref(), Some("main"));
    assert!(branches_res.branches.contains(&"main".to_string()));
}

#[tokio::test]
async fn test_git_init_initializes_and_persists() {
    let (dir, store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    // 404 on missing project
    let err = routes.git_init("missing").await.unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));

    // Register a non-git project
    let proj_dir = dir.path().join("not-yet-git");
    std::fs::create_dir_all(&proj_dir).unwrap();
    let p = ProjectRecord {
        id: "not-yet-git".into(),
        absolute_path: proj_dir.to_string_lossy().into(),
        prefix: "nyg".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();

    assert!(tokio::fs::metadata(proj_dir.join(".git")).await.is_err());

    let res = routes.git_init("not-yet-git").await.unwrap();
    assert!(res.ok);
    assert!(res.is_git);
    // Fix 1: the redetected default branch is returned (run_project_setup
    // renames the branch to `main`), not `null`.
    assert_eq!(res.default_branch.as_deref(), Some("main"));

    // `.git/` exists on disk afterward
    assert!(tokio::fs::metadata(proj_dir.join(".git")).await.is_ok());

    // is_git AND default_branch persisted in the store
    let persisted = store.get_project("not-yet-git").await.unwrap();
    assert!(persisted.is_git);
    assert_eq!(persisted.default_branch.as_deref(), Some("main"));

    // Fix 4: a ProjectUpdated broadcast goes out to other connected clients.
    let ev = rx
        .recv()
        .await
        .expect("expected a ProjectUpdated broadcast");
    match ev {
        ServerEvent::ProjectUpdated { project } => {
            assert_eq!(
                project.get("id").and_then(|v| v.as_str()),
                Some("not-yet-git")
            );
            assert_eq!(project.get("isGit").and_then(|v| v.as_bool()), Some(true));
        }
        other => panic!("expected ProjectUpdated, got {other:?}"),
    }
}

#[tokio::test]
async fn test_git_init_makes_project_usable_for_worktree_creation() {
    // Fix 1 (BLOCKING): git_init must run FULL project setup (initial commit +
    // `main` branch), not a bare `git init`, so a subsequent worktree creation
    // against the recovered project actually succeeds instead of failing with
    // "Base branch 'main' not found".
    let temp_home = tempdir().unwrap();
    let _guard = with_home(temp_home.path().to_path_buf());
    setup_temp_mode(temp_home.path(), "test-mode", CliId::Claude);

    let dir = tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    let broadcaster = Broadcaster::new(32);
    let json_registry = Arc::new(JsonAgentRegistry::new());
    let tmux = vst_proc::test_support::isolated_tmux();
    let project_paths = Paths::with_home(dir.path().join(".vibe-station"));
    let proj_routes = ProjectRoutes::new(
        store.clone(),
        broadcaster.clone(),
        json_registry.clone(),
        tmux.clone(),
        4000,
        Default::default(),
    )
    .with_paths(project_paths);

    let proj_dir = dir.path().join("recovered");
    std::fs::create_dir_all(&proj_dir).unwrap();
    let p = ProjectRecord {
        id: "recovered".into(),
        absolute_path: proj_dir.to_string_lossy().into(),
        prefix: "rec".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();

    let res = proj_routes.git_init("recovered").await.unwrap();
    assert_eq!(res.default_branch.as_deref(), Some("main"));

    // Now a worktree CAN be created against the recovered project.
    let mut wt_routes = WorktreeRoutes::new(
        store.clone(),
        broadcaster,
        json_registry,
        tmux,
        4000,
        Arc::new(vst_scm::Multi::with_providers(Vec::new())),
        Default::default(),
    );
    wt_routes.paths = Paths::with_home(dir.path().join(".vst-wt"));

    let created = wt_routes
        .create_worktree(CreateWorktreeBody {
            project_id: "recovered".into(),
            mode_id: Some("test-mode".into()),
            cli: None,
            dir: None,
            model: None,
            branch: Some("feat/recovered".into()),
            base_branch: Some("main".into()),
            prompt: None,
            use_tmux: None,
            channel: Some(Channel::Json),
            name: Some("Recovered".into()),
            source_agent_id: None,
            skip_auto_turn: Some(true),
            account_id: None,
            permission_choice: None,
            space_id: None,
        })
        .await
        .expect("worktree creation should succeed against a git-init-recovered project");

    assert_eq!(created.project_id, "recovered");
    assert_eq!(created.branch, "feat/recovered");
}

#[tokio::test]
async fn test_create_project_register_existing() {
    let (dir, _store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    // 1. Validation: empty path
    let err = routes
        .create_project(CreateProjectBody {
            path: "   ".into(),
            name: None,
            prefix: None,
            setup: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 2. Validation: invalid prefix
    let err = routes
        .create_project(CreateProjectBody {
            path: "/tmp/foo".into(),
            name: None,
            prefix: Some("TOOLONGPREFIX".into()),
            setup: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 3. Validation: relative path
    let err = routes
        .create_project(CreateProjectBody {
            path: "relative/path".into(),
            name: None,
            prefix: None,
            setup: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 4. Validation: non-existent path
    let err = routes
        .create_project(CreateProjectBody {
            path: dir.path().join("does-not-exist").to_string_lossy().into(),
            name: None,
            prefix: None,
            setup: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 5. Valid registration with git repo
    let proj_dir = dir.path().join("my-existing-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);

    let created = routes
        .create_project(CreateProjectBody {
            path: proj_dir.to_string_lossy().into(),
            name: Some("My Existing Proj".into()),
            prefix: Some("mep".into()),
            setup: None,
        })
        .await
        .unwrap();

    assert_eq!(created.id, "my-existing-proj");
    assert_eq!(created.prefix, "mep");
    assert!(created.is_git);
    assert_eq!(created.default_branch.as_deref(), Some("main"));

    // Check broadcast event
    let event = rx.try_recv().expect("broadcast event expected");
    match event {
        ServerEvent::ProjectCreated { project } => {
            assert_eq!(
                project.get("id").and_then(|v| v.as_str()),
                Some("my-existing-proj")
            );
        }
        other => panic!("expected ProjectCreated, got {other:?}"),
    }

    // 6. Conflict: duplicate path
    let err = routes
        .create_project(CreateProjectBody {
            path: proj_dir.to_string_lossy().into(),
            name: Some("Different Name".into()),
            prefix: None,
            setup: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Conflict { .. }));

    // 7. Conflict: prefix collision
    let other_dir = dir.path().join("other-proj");
    std::fs::create_dir_all(&other_dir).unwrap();
    init_git_repo(&other_dir);

    let err = routes
        .create_project(CreateProjectBody {
            path: other_dir.to_string_lossy().into(),
            name: Some("Other Proj".into()),
            prefix: Some("mep".into()), // same as earlier
            setup: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Conflict { .. }));
}

#[tokio::test]
async fn test_create_new_project_validation() {
    let (dir, _store, _broadcaster, routes) = test_env();

    // 1. Empty name
    let err = routes
        .create_new_project(CreateNewProjectBody {
            name: "  ".into(),
            dir: Some(dir.path().to_string_lossy().into()),
            start_agent: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 2. Path separators in name
    let err = routes
        .create_new_project(CreateNewProjectBody {
            name: "foo/bar".into(),
            dir: Some(dir.path().to_string_lossy().into()),
            start_agent: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 3. Dotfile in name
    let err = routes
        .create_new_project(CreateNewProjectBody {
            name: ".hidden".into(),
            dir: Some(dir.path().to_string_lossy().into()),
            start_agent: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 4. Traversal '..'
    let err = routes
        .create_new_project(CreateNewProjectBody {
            name: "foo..bar".into(),
            dir: Some(dir.path().to_string_lossy().into()),
            start_agent: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // 5. Worktree branch validation ('main' collision)
    let err = routes
        .create_new_project(CreateNewProjectBody {
            name: "valid-name".into(),
            dir: Some(dir.path().to_string_lossy().into()),
            start_agent: Some(StartAgent {
                mode_id: "test-mode".into(),
                prompt: Some("do work".into()),
                use_worktree: Some(true),
                branch: Some("main".into()),
                permission_choice: None,
            }),
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));
}

#[tokio::test]
async fn test_create_new_project_real_git_success() {
    let (dir, store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    let parent_dir = dir.path().join("repos");
    std::fs::create_dir_all(&parent_dir).unwrap();

    let result = routes
        .create_new_project(CreateNewProjectBody {
            name: "Brand New App".into(),
            dir: Some(parent_dir.to_string_lossy().into()),
            start_agent: None,
        })
        .await
        .unwrap();

    assert_eq!(result.project.id, "brand-new-app");
    assert!(result.project.is_git);
    assert_eq!(result.project.default_branch.as_deref(), Some("main"));
    assert!(result.worktree.is_none());
    assert!(result.session.is_none());

    // Verify persisted in store
    let persisted = store.get_project("brand-new-app").await.unwrap();
    assert_eq!(persisted.id, "brand-new-app");
    assert_eq!(persisted.prefix, "bna");
    assert!(Path::new(&persisted.absolute_path).exists());
    assert!(Path::new(&persisted.absolute_path).join(".git").exists());

    // Verify broadcast event
    let event = rx.try_recv().expect("broadcast event expected");
    match event {
        ServerEvent::ProjectCreated { project } => {
            assert_eq!(
                project.get("id").and_then(|v| v.as_str()),
                Some("brand-new-app")
            );
        }
        other => panic!("expected ProjectCreated, got {other:?}"),
    }

    // Conflict: creating again with same name
    let err = routes
        .create_new_project(CreateNewProjectBody {
            name: "Brand New App".into(),
            dir: Some(parent_dir.to_string_lossy().into()),
            start_agent: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Conflict { .. }));
}

#[tokio::test]
async fn test_create_new_project_with_start_agent_worktree() {
    let (dir, store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    let home = dir.path().join("fake-home");
    std::fs::create_dir_all(&home).unwrap();
    setup_temp_mode(&home, "claude-mode", CliId::Claude);

    let parent_dir = dir.path().join("repos");
    std::fs::create_dir_all(&parent_dir).unwrap();

    let _guard = with_home(home);

    let result = routes
        .create_new_project(CreateNewProjectBody {
            name: "App With Worktree".into(),
            dir: Some(parent_dir.to_string_lossy().into()),
            start_agent: Some(StartAgent {
                mode_id: "claude-mode".into(),
                prompt: Some("build feature".into()),
                use_worktree: Some(true),
                branch: Some("feat-1".into()),
                permission_choice: None,
            }),
        })
        .await
        .unwrap();

    assert_eq!(result.project.id, "app-with-worktree");
    let wt = result.worktree.expect("expected worktree in result");
    assert_eq!(wt.branch, "feat-1");
    let sess = result.session.expect("expected session in result");
    assert_eq!(sess.worktree_id.as_deref(), Some(wt.id.as_str()));

    // Verify persisted
    let persisted = store.get_project("app-with-worktree").await.unwrap();
    assert_eq!(persisted.worktrees.len(), 1);
    assert_eq!(persisted.worktrees[0].sessions.len(), 1);

    // Verify events: ProjectCreated, WorktreeCreated, SessionCreated
    let mut received_proj = false;
    let mut received_wt = false;
    let mut received_sess = false;

    while let Ok(event) = rx.try_recv() {
        match event {
            ServerEvent::ProjectCreated { project } => {
                if project.get("id").and_then(|v| v.as_str()) == Some("app-with-worktree") {
                    received_proj = true;
                }
            }
            ServerEvent::WorktreeCreated { worktree } => {
                if worktree.get("id").and_then(|v| v.as_str()) == Some(&wt.id) {
                    received_wt = true;
                }
            }
            ServerEvent::SessionCreated { session_id, .. } => {
                if session_id == sess.id {
                    received_sess = true;
                }
            }
            _ => {}
        }
    }

    assert!(received_proj, "ProjectCreated event missing");
    assert!(received_wt, "WorktreeCreated event missing");
    assert!(received_sess, "SessionCreated event missing");
}

#[tokio::test]
async fn test_create_new_project_with_start_agent_direct() {
    let (dir, store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    let home = dir.path().join("fake-home");
    std::fs::create_dir_all(&home).unwrap();
    setup_temp_mode(&home, "cursor-mode", CliId::Cursor);

    let parent_dir = dir.path().join("repos");
    std::fs::create_dir_all(&parent_dir).unwrap();

    let _guard = with_home(home);

    let result = routes
        .create_new_project(CreateNewProjectBody {
            name: "App Direct".into(),
            dir: Some(parent_dir.to_string_lossy().into()),
            start_agent: Some(StartAgent {
                mode_id: "cursor-mode".into(),
                prompt: Some("direct fix".into()),
                use_worktree: Some(false),
                branch: None,
                permission_choice: None,
            }),
        })
        .await
        .unwrap();

    assert_eq!(result.project.id, "app-direct");
    assert!(result.worktree.is_none());
    let sess = result.session.expect("expected direct session");
    assert!(sess.worktree_id.is_none());
    assert_eq!(sess.project_id.as_deref(), Some("app-direct"));

    let persisted = store.get_project("app-direct").await.unwrap();
    assert_eq!(persisted.direct_sessions.len(), 1);

    // Verify events: ProjectCreated, SessionCreated
    let mut received_proj = false;
    let mut received_sess = false;

    while let Ok(event) = rx.try_recv() {
        match event {
            ServerEvent::ProjectCreated { project } => {
                if project.get("id").and_then(|v| v.as_str()) == Some("app-direct") {
                    received_proj = true;
                }
            }
            ServerEvent::SessionCreated { session_id, .. } => {
                if session_id == sess.id {
                    received_sess = true;
                }
            }
            _ => {}
        }
    }

    assert!(received_proj, "ProjectCreated event missing");
    assert!(received_sess, "SessionCreated event missing");
}

#[tokio::test]
async fn create_new_project_start_agent_claude_defaults_to_json() {
    // 2.T14 — round-2 M2: startAgent with a claude mode, no override -> the
    // created agent session's channel is Json (not the previously-hardcoded
    // Channel::Tmux), via the effective-default helper.
    let (dir, store, _broadcaster, routes) = test_env();
    let home = dir.path().join("fake-home");
    std::fs::create_dir_all(&home).unwrap();
    setup_temp_mode(&home, "claude-mode", CliId::Claude);

    let parent_dir = dir.path().join("repos");
    std::fs::create_dir_all(&parent_dir).unwrap();

    let _guard = with_home(home);

    let result = routes
        .create_new_project(CreateNewProjectBody {
            name: "App Claude Direct".into(),
            dir: Some(parent_dir.to_string_lossy().into()),
            start_agent: Some(StartAgent {
                mode_id: "claude-mode".into(),
                prompt: Some("direct fix".into()),
                use_worktree: Some(false),
                branch: None,
                permission_choice: None,
            }),
        })
        .await
        .unwrap();

    let sess = result.session.expect("expected direct session");
    assert_eq!(sess.channel, Channel::Json);

    // Persisted direct session also carries the Json channel.
    let persisted = store.get_project(&result.project.id).await.unwrap();
    assert_eq!(persisted.direct_sessions.len(), 1);
    assert_eq!(persisted.direct_sessions[0].channel, Some(Channel::Json));
}

#[tokio::test]
async fn test_patch_project_hidden() {
    let (dir, store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    let p = ProjectRecord {
        id: "patch-proj".into(),
        absolute_path: dir.path().join("patch-proj").to_string_lossy().into(),
        prefix: "pp".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();

    // 404 on missing
    let err = routes
        .patch_project(
            "missing",
            PatchProjectBody {
                hidden: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));

    // Toggle hidden = true
    let res = routes
        .patch_project(
            "patch-proj",
            PatchProjectBody {
                hidden: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(res.ok);
    assert!(res.project.hidden);

    // Verify broadcast
    let event = rx.try_recv().expect("broadcast expected");
    match event {
        ServerEvent::ProjectUpdated { project } => {
            assert_eq!(
                project.get("id").and_then(|v| v.as_str()),
                Some("patch-proj")
            );
            assert_eq!(project.get("hidden").and_then(|v| v.as_bool()), Some(true));
        }
        other => panic!("expected ProjectUpdated, got {other:?}"),
    }

    // Idempotent fast-path: toggle hidden = true again (no broadcast)
    let res2 = routes
        .patch_project(
            "patch-proj",
            PatchProjectBody {
                hidden: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(res2.ok);
    assert!(res2.project.hidden);
    assert!(
        rx.try_recv().is_err(),
        "unexpected broadcast on idempotent patch"
    );
}

#[tokio::test]
async fn test_patch_project_lsp_enabled() {
    let (dir, store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    let p = ProjectRecord {
        id: "patch-proj-lsp".into(),
        absolute_path: dir.path().join("patch-proj-lsp").to_string_lossy().into(),
        prefix: "ppl".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();

    // 404 on missing
    let err = routes
        .patch_lsp_enabled(
            "missing",
            vst_routes::projects::PatchProjectLspEnabledBody { enabled: true },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));

    // 1. PATCH with enabled: true
    let res = routes
        .patch_lsp_enabled(
            "patch-proj-lsp",
            vst_routes::projects::PatchProjectLspEnabledBody { enabled: true },
        )
        .await
        .unwrap();
    assert!(res.ok);
    assert!(res.project.lsp_enabled);

    // Verify broadcast
    let event = rx.try_recv().expect("broadcast expected");
    match event {
        ServerEvent::ProjectUpdated { project } => {
            assert_eq!(
                project.get("id").and_then(|v| v.as_str()),
                Some("patch-proj-lsp")
            );
            assert_eq!(
                project.get("lspEnabled").and_then(|v| v.as_bool()),
                Some(true)
            );
        }
        other => panic!("expected ProjectUpdated, got {other:?}"),
    }

    // Verify persisted in DB
    let p_db = store.get_project("patch-proj-lsp").await.unwrap();
    assert_eq!(p_db.lsp_enabled, Some(true));

    // 2. Idempotent repeated patch does not re-broadcast
    let res2 = routes
        .patch_lsp_enabled(
            "patch-proj-lsp",
            vst_routes::projects::PatchProjectLspEnabledBody { enabled: true },
        )
        .await
        .unwrap();
    assert!(res2.ok);
    assert!(res2.project.lsp_enabled);
    assert!(
        rx.try_recv().is_err(),
        "unexpected broadcast on idempotent patch"
    );

    // 3. PATCH with enabled: false
    let res3 = routes
        .patch_lsp_enabled(
            "patch-proj-lsp",
            vst_routes::projects::PatchProjectLspEnabledBody { enabled: false },
        )
        .await
        .unwrap();
    assert!(res3.ok);
    assert!(!res3.project.lsp_enabled);

    let event3 = rx.try_recv().expect("broadcast expected");
    match event3 {
        ServerEvent::ProjectUpdated { project } => {
            assert_eq!(
                project.get("lspEnabled").and_then(|v| v.as_bool()),
                Some(false)
            );
        }
        other => panic!("expected ProjectUpdated, got {other:?}"),
    }

    let p_db3 = store.get_project("patch-proj-lsp").await.unwrap();
    assert_eq!(p_db3.lsp_enabled, Some(false));
}

#[tokio::test]
async fn test_delete_project() {
    let (dir, store, broadcaster, routes) = test_env();
    let mut rx = broadcaster.subscribe();

    let p_dir = dir.path().join("del-proj");
    std::fs::create_dir_all(&p_dir).unwrap();
    init_git_repo(&p_dir);

    // Create a data directory for this project
    let data_dir = routes.paths.project_dir("del-proj");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::write(data_dir.join("test.txt"), "hello").unwrap();

    let p = ProjectRecord {
        id: "del-proj".into(),
        absolute_path: p_dir.to_string_lossy().into(),
        prefix: "dp".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();

    // 404 missing
    let err = routes.delete_project("missing").await.unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));

    // Populate the project's file-search index so deletion has something to evict.
    std::fs::write(p_dir.join("cached.rs"), "x").unwrap();
    let hit = routes
        .file_search
        .search("proj:del-proj", &p_dir, "cached", 10)
        .await;
    assert_eq!(hit.files, vec!["cached.rs".to_string()]);

    // Delete del-proj
    routes.delete_project("del-proj").await.unwrap();

    // Verify removed from store
    assert!(store.get_project("del-proj").await.is_none());

    // Verify data dir removed
    assert!(!data_dir.exists());

    // Verify the project's file-search index was evicted.
    let after = routes
        .file_search
        .search("proj:del-proj", &p_dir.join("nowhere"), "", 10)
        .await;
    assert!(after.files.is_empty());

    // Verify ProjectDeleted broadcast
    let event = rx.try_recv().expect("broadcast expected");
    match event {
        ServerEvent::ProjectDeleted { project_id } => {
            assert_eq!(project_id, "del-proj");
        }
        other => panic!("expected ProjectDeleted, got {other:?}"),
    }
}

#[tokio::test]
async fn test_tree_file_list_and_get_file() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("fs-proj");
    std::fs::create_dir_all(proj_dir.join("src")).unwrap();
    std::fs::write(proj_dir.join("src").join("main.rs"), "fn main() {}\n").unwrap();
    std::fs::write(proj_dir.join("README.md"), "# FS Proj\n").unwrap();
    std::fs::write(proj_dir.join(".secret"), "shh\n").unwrap();

    let p = ProjectRecord {
        id: "fs-proj".into(),
        absolute_path: proj_dir.to_string_lossy().into(),
        prefix: "fp".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();

    // Tree: root, hide_dotfiles = true
    let tree_entries = routes.tree("fs-proj", None, Some(false)).await.unwrap();
    let names: Vec<_> = tree_entries.iter().map(|e| e.name.as_str()).collect();
    assert!(names.contains(&"README.md"));
    assert!(names.contains(&"src"));
    assert!(!names.contains(&".secret"));

    // File list
    let file_list_res = routes.file_list("fs-proj").await.unwrap();
    assert!(file_list_res
        .files
        .iter()
        .any(|f| f == "README.md" || f.ends_with("README.md")));

    // Get file text
    let resp = routes.get_file("fs-proj", "README.md").await.unwrap();
    match resp {
        FileResponse::Text { content, etag } => {
            assert_eq!(content, "# FS Proj\n");
            assert!(!etag.is_empty());
        }
        other => panic!("expected Text response, got {other:?}"),
    }

    // Get file 404
    let err = routes
        .get_file("fs-proj", "non-existent.txt")
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));

    // Get file traversal rejected
    let err = routes
        .get_file("fs-proj", "../outside.txt")
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::AccessDenied(_)));
}

#[tokio::test]
async fn test_get_file_video_in_root_any_size_and_out_of_root() {
    let (dir, store, _broadcaster, routes) = test_env();
    let proj_dir = dir.path().join("vid-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    std::fs::write(proj_dir.join("clip.mp4"), vec![7u8; 64]).unwrap();
    let big = std::fs::File::create(proj_dir.join("big.mp4")).unwrap();
    big.set_len(50 * 1024 * 1024 + 1).unwrap();
    let outside = dir.path().join("outside.mp4");
    std::fs::write(&outside, vec![1u8; 8]).unwrap();

    store
        .add_project(ProjectRecord {
            id: "vid-proj".into(),
            absolute_path: proj_dir.to_string_lossy().into(),
            prefix: "vp".into(),
            is_git: false,
            default_branch: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            direct_sessions: vec![],
            direct_session_seq: Some(0),
            worktrees: vec![],
            next_worktree_num: Some(1),
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        })
        .await
        .unwrap();

    match routes.get_file("vid-proj", "clip.mp4").await.unwrap() {
        FileResponse::Video { mime, len, .. } => {
            assert_eq!(mime, "video/mp4");
            assert_eq!(len, 64);
        }
        other => panic!("expected Video, got {other:?}"),
    }
    let big = routes.get_file("vid-proj", "big.mp4").await.unwrap();
    assert!(matches!(big, FileResponse::Video { .. }), "{big:?}");

    // Unregistered out-of-root video: refused, never served.
    let err = routes
        .get_file("vid-proj", &outside.to_string_lossy())
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::AccessDenied(_)), "{err:?}");
}

// ── Phase 2: project git-status routes (changed-paths / gutter / diff / commits) ──

/// Register a git repo (already initialized via `init_git_repo`) as a project.
async fn register_git_project(store: &StoreHandle, id: &str, proj_dir: &Path) {
    let p = ProjectRecord {
        id: id.into(),
        absolute_path: proj_dir.to_string_lossy().into(),
        prefix: "gp".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();
}

#[tokio::test]
async fn test_changed_paths_local_and_branch_validation() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("git-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "git-proj", &proj_dir).await;

    // Modify a tracked file and add an untracked file.
    std::fs::write(proj_dir.join("README.md"), "# Modified\n").unwrap();
    std::fs::write(proj_dir.join("untracked.txt"), "new\n").unwrap();

    // 2.T1 — local scope (default) returns both, with correct porcelain chars.
    let paths = routes
        .changed_paths("git-proj", None, None, None)
        .await
        .unwrap();
    let readme = paths
        .iter()
        .find(|p| p.path == "README.md")
        .expect("README.md in changed paths");
    assert_eq!(readme.status, "M");
    let untracked = paths
        .iter()
        .find(|p| p.path == "untracked.txt")
        .expect("untracked.txt in changed paths");
    assert_eq!(untracked.status, "?");

    // 2.T2 — branch scope is rejected with Validation for project routes.
    let err = routes
        .changed_paths("git-proj", Some("branch"), None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));
}

#[tokio::test]
async fn test_changed_paths_commit_scope() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("commit-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "commit-proj", &proj_dir).await;

    // Make a second commit that modifies README.md and adds a new file.
    std::fs::write(proj_dir.join("README.md"), "# Second\n").unwrap();
    std::fs::write(proj_dir.join("added.txt"), "added\n").unwrap();
    let add = Command::new("git")
        .args(["add", "."])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(add.success());
    let commit = Command::new("git")
        .args(["commit", "-m", "Second commit"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(commit.success());

    let sha_out = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&proj_dir)
        .output()
        .unwrap();
    let sha = String::from_utf8_lossy(&sha_out.stdout).trim().to_string();

    // 2.T3 — commit scope returns the diff-name-status for that commit.
    let paths = routes
        .changed_paths("commit-proj", Some("commit"), Some(&sha), None)
        .await
        .unwrap();
    let readme = paths
        .iter()
        .find(|p| p.path == "README.md")
        .expect("README.md in commit diff");
    assert_eq!(readme.status, "M");
    let added = paths
        .iter()
        .find(|p| p.path == "added.txt")
        .expect("added.txt in commit diff");
    assert_eq!(added.status, "A");

    // Unresolvable sha -> Unprocessable, not 500.
    let err = routes
        .changed_paths("commit-proj", Some("commit"), Some("deadbee"), None)
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Unprocessable { .. }));
}

#[tokio::test]
async fn test_gutter_project_scope() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("gutter-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "gutter-proj", &proj_dir).await;

    // Create a tracked file with 3 lines and commit it.
    let file_path = proj_dir.join("file.rs");
    std::fs::write(&file_path, "line 1\nline 2\nline 3\n").unwrap();
    let add = Command::new("git")
        .args(["add", "file.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(add.success());
    let commit = Command::new("git")
        .args(["commit", "-m", "Add file.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(commit.success());

    // 2.T4 — single-line edit on line 1 -> modified: [1].
    std::fs::write(&file_path, "changed line\nline 2\nline 3\n").unwrap();
    let result = routes.gutter("gutter-proj", "file.rs").await.unwrap();
    assert_eq!(result.modified, vec![1]);
    assert!(result.added.is_empty());
    assert!(result.deleted.is_empty());
}

#[tokio::test]
async fn test_gutter_project_scope_staged() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("gutter-staged-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "gutter-staged-proj", &proj_dir).await;

    let file_path = proj_dir.join("file.rs");
    std::fs::write(&file_path, "line 1\nline 2\nline 3\n").unwrap();
    Command::new("git")
        .args(["add", "file.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    Command::new("git")
        .args(["commit", "-m", "Initial commit"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();

    // Modify file and stage it
    std::fs::write(&file_path, "changed line 1\nline 2\nline 3\n").unwrap();
    Command::new("git")
        .args(["add", "file.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();

    // Gutter should reflect staged modification against HEAD
    let result = routes
        .gutter("gutter-staged-proj", "file.rs")
        .await
        .unwrap();
    assert_eq!(result.modified, vec![1]);
    assert!(result.added.is_empty());
    assert!(result.deleted.is_empty());
}

#[tokio::test]
async fn test_gutter_skips_videos_and_oversized_files() {
    let dir = tempfile::tempdir().unwrap();
    init_git_repo(dir.path());
    // Text content, so that without the guard every one would get "added" marks.
    let huge = vec![b'x'; vst_routes::file_serving::HARD_LIMIT as usize + 1];
    for (name, content, staged) in [
        ("clip.mp4", b"one\ntwo\n".as_slice(), true),
        ("big.log", &huge, true),
        ("new.webm", b"one\n", false),
    ] {
        let path = dir.path().join(name);
        std::fs::write(&path, content).unwrap();
        if staged {
            let add = Command::new("git")
                .args(["add", name])
                .current_dir(dir.path())
                .status()
                .unwrap();
            assert!(add.success());
        }
        let marks = vst_routes::worktrees::compute_git_gutter(dir.path(), name, &path, name)
            .await
            .unwrap();
        assert!(marks.added.is_empty(), "{name}");
    }
}

#[tokio::test]
async fn test_gutter_project_scope_rename() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("gutter-rename-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "gutter-rename-proj", &proj_dir).await;

    // Create a multi-line file and commit it
    let old_file = proj_dir.join("old.rs");
    let content =
        "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n";
    std::fs::write(&old_file, content).unwrap();
    Command::new("git")
        .args(["add", "old.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    Command::new("git")
        .args(["commit", "-m", "Add old.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();

    // Rename old.rs to new.rs and stage the rename
    Command::new("git")
        .args(["mv", "old.rs", "new.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();

    // Modify one line in new.rs
    let new_file = proj_dir.join("new.rs");
    let modified =
        "line 1\nchanged line 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n";
    std::fs::write(&new_file, modified).unwrap();

    // Gutter on new.rs should detect the rename and report modified: [2], NOT treat all lines as added
    let result = routes.gutter("gutter-rename-proj", "new.rs").await.unwrap();
    assert_eq!(result.modified, vec![2]);
    assert!(result.added.is_empty());
    assert!(result.deleted.is_empty());
}

/// A rename edited below git's similarity threshold: `git diff --find-renames`
/// can't pair the files, so the diff contains the old file's full deletion
/// plus the new file's full addition — the gutter carries a noisy mix of
/// deleted and added marks. Documents the known behavior (treating it as
/// all-added would hide the deletion).
#[tokio::test]
async fn test_gutter_project_scope_heavily_edited_rename() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("gutter-heavy-rename-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "gutter-heavy-rename-proj", &proj_dir).await;

    let old_file = proj_dir.join("old.rs");
    let content =
        "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n";
    std::fs::write(&old_file, content).unwrap();
    Command::new("git")
        .args(["add", "old.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    Command::new("git")
        .args(["commit", "-m", "Add old.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();

    // Rename, then rewrite every line so git's rename detection (default 50%
    // similarity) can't pair old.rs with new.rs.
    Command::new("git")
        .args(["mv", "old.rs", "new.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    let new_file = proj_dir.join("new.rs");
    let rewritten = "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\ntheta\niota\nkappa\n";
    std::fs::write(&new_file, rewritten).unwrap();

    let result = routes
        .gutter("gutter-heavy-rename-proj", "new.rs")
        .await
        .unwrap();
    assert!(
        !result.deleted.is_empty(),
        "heavily edited rename should still show the old file's deletions"
    );
    assert!(
        !result.added.is_empty(),
        "heavily edited rename should show the new file's additions"
    );
}

#[tokio::test]
async fn test_gutter_unborn_repo_exit_128_all_added() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("unborn-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    // git init without any commit => unborn HEAD
    Command::new("git")
        .args(["init"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    register_git_project(&store, "unborn-proj", &proj_dir).await;

    // Create a 3-line file
    let file = proj_dir.join("hello.txt");
    std::fs::write(&file, "first\nsecond\nthird\n").unwrap();

    let result = routes.gutter("unborn-proj", "hello.txt").await.unwrap();
    assert_eq!(result.added, vec![1, 2, 3]);
    assert!(result.modified.is_empty());
    assert!(result.deleted.is_empty());
}

/// Negative test for the explicit `rev-parse --verify HEAD` unborn check: a
/// corrupt index makes `git diff` exit 128 even though HEAD exists — the
/// gutter must surface an error, not paint the whole file as added (the old
/// "exit 128 = unborn" heuristic did exactly that).
#[tokio::test]
async fn test_gutter_corrupt_index_is_not_unborn_all_added() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("corrupt-index-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "corrupt-index-proj", &proj_dir).await;

    let file = proj_dir.join("hello.txt");
    std::fs::write(&file, "first\nsecond\nthird\n").unwrap();
    Command::new("git")
        .args(["add", "hello.txt"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    Command::new("git")
        .args(["commit", "-m", "Add hello.txt"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();

    // Corrupt the index: `git rev-parse --verify -q HEAD` still succeeds
    // (it reads the ref, not the index), but `git diff HEAD` exits 128.
    std::fs::write(proj_dir.join(".git").join("index"), "garbage").unwrap();

    let err = routes
        .gutter("corrupt-index-proj", "hello.txt")
        .await
        .expect_err("corrupt index must not be treated as an unborn repo");
    assert!(
        matches!(err, ProjectRouteError::Internal(_)),
        "expected Internal error, got {err:?}"
    );
}

/// A failed `rev-parse --verify HEAD` only means "unborn" inside a readable
/// repo — outside one (or under dubious ownership) the gutter must error, not
/// paint the whole file as added.
#[tokio::test]
async fn test_gutter_non_repo_is_not_unborn_all_added() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("hello.txt");
    std::fs::write(&file, "first\nsecond\n").unwrap();
    let err =
        vst_routes::worktrees::compute_git_gutter(dir.path(), "hello.txt", &file, "hello.txt")
            .await
            .expect_err("a non-repo must not be treated as an unborn repo");
    assert!(
        matches!(err, vst_routes::worktrees::GutterError::Internal(_)),
        "expected Internal error"
    );
}

#[tokio::test]
async fn test_diff_project_scope() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("diff-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "diff-proj", &proj_dir).await;

    // Create a tracked file and commit it.
    let file_path = proj_dir.join("file.rs");
    std::fs::write(&file_path, "original\n").unwrap();
    let add = Command::new("git")
        .args(["add", "file.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(add.success());
    let commit = Command::new("git")
        .args(["commit", "-m", "Add file.rs"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(commit.success());

    // Modify it locally.
    std::fs::write(&file_path, "modified\n").unwrap();

    // 2.T5 — local diff matches `git diff HEAD -- file.rs`.
    let diff_res = routes
        .diff("diff-proj", "file.rs", None, None, None)
        .await
        .unwrap();
    let expected = Command::new("git")
        .args(["diff", "HEAD", "--", "file.rs"])
        .current_dir(&proj_dir)
        .output()
        .unwrap();
    let expected_str = String::from_utf8_lossy(&expected.stdout);
    assert_eq!(diff_res.content, expected_str);
    assert!(!diff_res.etag.is_empty());

    // 2.T6 — branch scope is rejected with Validation.
    let err = routes
        .diff("diff-proj", "file.rs", Some("branch"), None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));
}

#[tokio::test]
async fn test_commits_project_scope() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("commits-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "commits-proj", &proj_dir).await;

    // Two more commits after the initial one -> 3 total.
    for i in 0..2 {
        std::fs::write(proj_dir.join(format!("file{i}.txt")), format!("{i}\n")).unwrap();
        let add = Command::new("git")
            .args(["add", "."])
            .current_dir(&proj_dir)
            .status()
            .unwrap();
        assert!(add.success());
        let commit = Command::new("git")
            .args(["commit", "-m", &format!("Commit {i}")])
            .current_dir(&proj_dir)
            .status()
            .unwrap();
        assert!(commit.success());
    }

    // 2.T7 — exactly 3 commits, most-recent-first, all is_on_branch.
    let result = routes.commits("commits-proj", None, None).await.unwrap();
    assert_eq!(result.commits.len(), 3);
    assert!(result.commits.iter().all(|c| c.is_on_branch));
    assert_eq!(result.commits[0].subject, "Commit 1");
    assert_eq!(result.commits[1].subject, "Commit 0");
    assert_eq!(result.commits[2].subject, "Initial commit");
}

#[tokio::test]
async fn test_non_git_project_short_circuit() {
    let (dir, store, _broadcaster, routes) = test_env();

    // 2.T9 — plain non-git dir, is_git: false.
    let proj_dir = dir.path().join("non-git-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    let p = ProjectRecord {
        id: "non-git-proj".into(),
        absolute_path: proj_dir.to_string_lossy().into(),
        prefix: "ng".into(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(p).await.unwrap();

    // changed_paths -> Ok([])
    let paths = routes
        .changed_paths("non-git-proj", None, None, None)
        .await
        .unwrap();
    assert!(paths.is_empty());

    // gutter -> empty GutterResult
    let gutter = routes.gutter("non-git-proj", "file.rs").await.unwrap();
    assert!(gutter.added.is_empty());
    assert!(gutter.deleted.is_empty());
    assert!(gutter.modified.is_empty());

    // commits -> Ok([])
    let commits = routes.commits("non-git-proj", None, None).await.unwrap();
    assert!(commits.commits.is_empty());

    // diff -> Err(Unprocessable) (422), NOT Internal (500).
    let err = routes
        .diff("non-git-proj", "file.rs", None, None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Unprocessable { .. }));
}

#[tokio::test]
async fn test_project_in_git_subdir_paths_project_relative() {
    let (dir, store, _broadcaster, routes) = test_env();

    // Create a git repo whose ROOT contains a project subdirectory, and register
    // the PROJECT at the subdirectory (NOT the repo root) — the exact scenario
    // where `git status`/`git diff` report repo-root-relative paths.
    let repo_root = dir.path().join("repo");
    std::fs::create_dir_all(repo_root.join("subproj")).unwrap();
    init_git_repo(&repo_root);

    let proj_dir = repo_root.join("subproj");
    register_git_project(&store, "subproj", &proj_dir).await;

    // A tracked file INSIDE the project subdir and a tracked file OUTSIDE it
    // (at the repo root, above the subdirectory).
    std::fs::write(proj_dir.join("inside.rs"), "line 1\nline 2\nline 3\n").unwrap();
    std::fs::write(repo_root.join("outside.txt"), "outside\n").unwrap();
    let add = Command::new("git")
        .args(["add", "."])
        .current_dir(&repo_root)
        .status()
        .unwrap();
    assert!(add.success());
    let commit = Command::new("git")
        .args(["commit", "-m", "track files"])
        .current_dir(&repo_root)
        .status()
        .unwrap();
    assert!(commit.success());

    // Modify a file INSIDE the project, a file OUTSIDE it, and add an untracked
    // file inside the project.
    std::fs::write(proj_dir.join("inside.rs"), "changed line\nline 2\nline 3\n").unwrap();
    std::fs::write(repo_root.join("outside.txt"), "changed outside\n").unwrap();
    std::fs::write(proj_dir.join("untracked.txt"), "new\n").unwrap();

    // 1) changed_paths — only the in-project files, project-relative (no repo-root
    //    `subproj/` prefix, no out-of-project `outside.txt`).
    let paths = routes
        .changed_paths("subproj", None, None, None)
        .await
        .unwrap();
    assert!(
        paths.iter().any(|p| p.path == "inside.rs"),
        "inside.rs must appear project-relative, got {paths:?}"
    );
    assert!(
        paths.iter().any(|p| p.path == "untracked.txt"),
        "untracked.txt must appear project-relative, got {paths:?}"
    );
    assert!(
        !paths.iter().any(|p| p.path.contains("outside.txt")),
        "out-of-project file must not appear, got {paths:?}"
    );
    assert!(
        !paths.iter().any(|p| p.path.contains("subproj/")),
        "paths must be project-relative (no repo-root prefix), got {paths:?}"
    );

    // 2) gutter — a call on the in-project file returns REAL content (not empty),
    //    proving the project-relative path resolution works end-to-end.
    let gutter = routes.gutter("subproj", "inside.rs").await.unwrap();
    assert_eq!(
        gutter.modified,
        vec![1],
        "gutter must resolve project-relative path to real lines"
    );

    // 3) diff — real content (not empty, not a doubled `subproj/subproj/...` path).
    let diff_res = routes
        .diff("subproj", "inside.rs", None, None, None)
        .await
        .unwrap();
    assert!(
        diff_res.content.contains("changed line"),
        "diff must resolve project-relative path and return real content, got {:?}",
        diff_res.content
    );
}

#[tokio::test]
async fn test_gutter_traversal_returns_access_denied_403() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("traversal-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    init_git_repo(&proj_dir);
    register_git_project(&store, "traversal-proj", &proj_dir).await;

    // Path traversal must be rejected with AccessDenied (403), not 422 — and the
    // message must be single (not doubled), matching the worktree gutter route.
    let err = routes
        .gutter("traversal-proj", "../../etc/passwd")
        .await
        .unwrap_err();
    match err {
        ProjectRouteError::AccessDenied(msg) => {
            assert!(msg.contains("Access denied"), "got {msg:?}");
            assert!(
                msg.matches("Access denied").count() == 1,
                "message must not be doubled, got {msg:?}"
            );
        }
        other => panic!("expected AccessDenied (403), got {other:?}"),
    }
}

/// 3.T1: Integration test — project search against fixture project directory
#[tokio::test]
async fn test_project_search_integration() {
    if std::process::Command::new("rg")
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_err()
    {
        eprintln!("SKIP: rg not found on PATH");
        return;
    }

    let (_dir, store, _broadcaster, routes) = test_env();
    let proj_dir = tempdir().unwrap();
    let p_path = proj_dir.path();

    tokio::fs::write(p_path.join("hello.txt"), "hello foo world\ngoodbye world\n")
        .await
        .unwrap();
    tokio::fs::create_dir_all(p_path.join("sub")).await.unwrap();
    tokio::fs::write(p_path.join("sub/deep.txt"), "another foo here\n")
        .await
        .unwrap();

    let project = ProjectRecord {
        id: "proj-search".into(),
        prefix: "sp".into(),
        absolute_path: p_path.to_string_lossy().to_string(),
        is_git: false,
        default_branch: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(project).await.unwrap();

    let result = routes
        .search("proj-search", "foo", false, true, true, None, None)
        .await
        .unwrap();

    assert_eq!(result.total_matches, 2);
    assert!(!result.truncated);
    let paths: Vec<&str> = result.files.iter().map(|f| f.path.as_str()).collect();
    assert!(paths.contains(&"hello.txt") || paths.contains(&"./hello.txt"));
    assert!(
        paths.contains(&"sub/deep.txt") || paths.contains(&"./sub/deep.txt"),
        "expected sub/deep.txt in paths: {paths:?}"
    );

    // Empty q -> Validation error
    let err = routes
        .search("proj-search", "", false, false, false, None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)));

    // Nonexistent project -> NotFound
    let err = routes
        .search("nonexistent-proj", "foo", false, false, false, None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));
}

#[tokio::test]
async fn test_submodule_commit_scope_project() {
    let (dir, store, _broadcaster, routes) = test_env();

    let proj_dir = dir.path().join("sub-proj");
    let sub_dir = dir.path().join("sub-repo");
    std::fs::create_dir_all(&proj_dir).unwrap();
    std::fs::create_dir_all(&sub_dir).unwrap();
    init_git_repo(&sub_dir);
    // c2 in the submodule (c1 is init_git_repo's initial commit).
    std::fs::write(sub_dir.join("c2.txt"), "c2\n").unwrap();
    let add = Command::new("git")
        .args(["add", "."])
        .current_dir(&sub_dir)
        .status()
        .unwrap();
    assert!(add.success());
    let commit = Command::new("git")
        .args(["commit", "-m", "c2"])
        .current_dir(&sub_dir)
        .status()
        .unwrap();
    assert!(commit.success());
    let c2 = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&sub_dir)
        .output()
        .unwrap();
    let c2 = String::from_utf8_lossy(&c2.stdout).trim().to_string();

    init_git_repo(&proj_dir);
    let sub = Command::new("git")
        .args([
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            sub_dir.to_str().unwrap(),
            "vendor/widget",
        ])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(sub.success());
    let commit = Command::new("git")
        .args(["commit", "-q", "-m", "add vendor/widget submodule"])
        .current_dir(&proj_dir)
        .status()
        .unwrap();
    assert!(commit.success());

    register_git_project(&store, "sub-proj", &proj_dir).await;

    // 1. commits(submodule) — project scope has no base to pin against, so every
    //    submodule commit is on-branch.
    let result = routes
        .commits("sub-proj", None, Some("vendor/widget"))
        .await
        .unwrap();
    assert_eq!(result.commits.len(), 2);
    assert!(result.commits.iter().all(|c| c.is_on_branch));
    assert_eq!(result.commits[0].sha, c2);
    assert!(!result.base_pin_missing);

    // 1b. The project's submodule list has no base, so no range status.
    let subs = routes.submodules("sub-proj").await.unwrap().submodules;
    assert_eq!(subs.len(), 1);
    assert!(subs[0].base.is_none());
    assert!(!subs[0].probe_failed);
    assert!(subs[0].recorded);
    assert_eq!(subs[0].dirty, 0);
    assert!(subs[0].head_branch.is_some());

    // 2. changed_paths commit scope runs inside the submodule.
    let paths = routes
        .changed_paths("sub-proj", Some("commit"), Some(&c2), Some("vendor/widget"))
        .await
        .unwrap();
    assert!(
        paths.iter().any(|p| p.path == "c2.txt"),
        "c2 commit must report c2.txt, got {paths:?}"
    );

    // 3. diff commit scope runs inside the submodule.
    let diff = routes
        .diff(
            "sub-proj",
            "c2.txt",
            Some("commit"),
            Some(&c2),
            Some("vendor/widget"),
        )
        .await
        .unwrap();
    assert!(diff.content.contains("c2"));

    // 4. Unknown submodule -> 422.
    let err = routes
        .commits("sub-proj", None, Some("vendor/other"))
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Unprocessable { .. }));
    // 5. local scope + submodule -> 422.
    let err = routes
        .changed_paths("sub-proj", Some("local"), None, Some("vendor/widget"))
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Unprocessable { .. }));
    let err = routes
        .diff(
            "sub-proj",
            "c2.txt",
            Some("local"),
            None,
            Some("vendor/widget"),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Unprocessable { .. }));
}

#[tokio::test]
async fn test_project_file_search_missing_dir_404() {
    let (_dir, store, _broadcaster, routes) = test_env();
    let base = tempdir().unwrap();
    let project = ProjectRecord {
        id: "p1".to_string(),
        prefix: "tp".to_string(),
        absolute_path: base.path().join("gone").to_string_lossy().to_string(),
        is_git: false,
        default_branch: Some("main".to_string()),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(1),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(project).await.unwrap();
    let err = routes.file_search("p1", "main", None).await.unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)), "{err:?}");
}

#[tokio::test]
async fn test_project_file_search() {
    let (_dir, store, _broadcaster, routes) = test_env();
    let proj_dir = tempdir().unwrap();
    std::fs::create_dir_all(proj_dir.path().join("src")).unwrap();
    std::fs::write(proj_dir.path().join("src/main.rs"), "fn main() {}").unwrap();
    std::fs::write(proj_dir.path().join("README.md"), "# Project").unwrap();

    let project = ProjectRecord {
        id: "p1".to_string(),
        prefix: "tp".to_string(),
        absolute_path: proj_dir.path().to_string_lossy().to_string(),
        is_git: false,
        default_branch: Some("main".to_string()),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(1),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(project).await.unwrap();

    let res = routes.file_search("p1", "main", None).await.unwrap();
    assert!(!res.files.is_empty());
    assert_eq!(res.files[0], "src/main.rs");

    let res_empty = routes.file_search("p1", "", None).await.unwrap();
    assert!(res_empty.files.contains(&"src/main.rs".to_string()));
    assert!(res_empty.files.contains(&"README.md".to_string()));

    let err = routes
        .file_search("unknown_p", "main", None)
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::NotFound(_)));
}

fn pofb(path: &str, replaces: Option<&str>, all: bool) -> OpenFilesBody {
    OpenFilesBody {
        path: path.into(),
        replaces: replaces.map(String::from),
        all,
        client_id: None,
    }
}

#[tokio::test]
async fn test_project_open_files_swap_and_clear_all() {
    let (dir, store, b, routes) = test_env();
    let proj_dir = dir.path().join("of-proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    register_git_project(&store, "of-proj", &proj_dir).await;

    for n in ["a", "b", "c"] {
        routes
            .open_file_durable("of-proj", pofb(n, None, false))
            .await
            .unwrap();
    }
    let mut rx = b.subscribe();
    let from_ui = OpenFilesBody {
        client_id: Some("window-1".into()),
        ..pofb("d", Some("b"), false)
    };
    let res = routes.open_file_durable("of-proj", from_ui).await.unwrap();
    assert_eq!(res.paths, vec!["a", "d", "c"]);
    // The origin reaches the event, so windows can tell a UI change from a CLI one.
    assert!(matches!(
        rx.try_recv(),
        Ok(ServerEvent::OpenFilesChanged { client_id: Some(id), .. }) if id == "window-1"
    ));
    let res = routes
        .open_file_durable("of-proj", pofb("a", Some("c"), false))
        .await
        .unwrap();
    assert_eq!(res.paths, vec!["a", "d"]);

    let err = routes
        .close_file_durable("of-proj", pofb("", None, false))
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)), "{err:?}");
    let mut rx = b.subscribe();
    let res = routes
        .close_file_durable("of-proj", pofb("", None, true))
        .await
        .unwrap();
    assert!(res.paths.is_empty());
    assert_one_open_files_changed(&mut rx, "of-proj", &[]);
}

/// Exactly ONE `openFiles:changed` for the project, carrying the full list.
fn assert_one_open_files_changed(
    rx: &mut tokio::sync::broadcast::Receiver<ServerEvent>,
    project: &str,
    want: &[&str],
) {
    match rx.try_recv() {
        Ok(ServerEvent::OpenFilesChanged {
            project_id, paths, ..
        }) => {
            assert_eq!(project_id.as_deref(), Some(project));
            assert_eq!(paths, want);
        }
        other => panic!("expected one OpenFilesChanged, got {other:?}"),
    }
    assert!(rx.try_recv().is_err(), "expected exactly one broadcast");
}

#[tokio::test]
async fn test_project_open_files_shared_body_rules() {
    let (dir, store, _b, routes) = test_env();
    let proj_dir = dir.path().join("of-proj2");
    std::fs::create_dir_all(&proj_dir).unwrap();
    register_git_project(&store, "of-proj2", &proj_dir).await;
    routes
        .open_file_durable("of-proj2", pofb("a", None, false))
        .await
        .unwrap();

    let err = routes
        .open_file_durable("of-proj2", pofb("x", None, true))
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)), "{err:?}");
    let err = routes
        .close_file_durable("of-proj2", pofb("a", Some("a"), false))
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::Validation(_)), "{err:?}");
    let err = routes
        .open_file_durable("of-proj2", pofb("../../etc/passwd", Some("a"), false))
        .await
        .unwrap_err();
    assert!(matches!(err, ProjectRouteError::AccessDenied(_)), "{err:?}");
    assert_eq!(
        routes.list_open_files("of-proj2").await.unwrap().paths,
        vec!["a"]
    );
}

#[tokio::test]
async fn test_project_resolve_link() {
    let (_dir, store, _bc, routes) = test_env();
    let proj_dir = tempdir().unwrap();
    let root = proj_dir.path();
    tokio::fs::create_dir_all(root.join("src")).await.unwrap();
    tokio::fs::write(root.join("src/lib.rs"), "pub fn ok() {}\n")
        .await
        .unwrap();

    let project = ProjectRecord {
        id: "proj-res".into(),
        prefix: "PR".into(),
        absolute_path: root.to_string_lossy().into_owned(),
        is_git: false,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(1),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(project).await.unwrap();

    let link = |path: &str| {
        let body = ResolveLinkBody {
            path: path.into(),
            cwd: None,
        };
        routes.resolve_link("proj-res", body)
    };
    assert!(matches!(
        link("src/lib.rs").await,
        Ok(ResolveLinkResult::Found { rel, .. }) if rel == "src/lib.rs"
    ));
    let outside = link("../../etc/passwd").await.unwrap();
    assert_eq!(outside, ResolveLinkResult::Outside);
    let missing = link("nonexistent.rs").await.unwrap();
    assert_eq!(missing, ResolveLinkResult::NotFound);
}
