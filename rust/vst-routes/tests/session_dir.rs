//! Regression test: worktree creation with an invalid `dir` rolls back the git branch
//! so retrying with the same branch succeeds.

use std::sync::Arc;

use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_git::paths::Paths;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::{CliId, ProjectRecord};

#[tokio::test]
async fn worktree_create_bad_dir_rolls_back_so_same_branch_retry_succeeds() {
    let tmp = tempdir().unwrap();
    let _guard = vst_agents::home::with_home(tmp.path().to_path_buf());
    std::fs::create_dir_all(tmp.path().join(".vibe-station")).unwrap();
    let store = StoreHandle::open(tmp.path().join("vibe-station.db")).unwrap();

    let repo = tmp.path().join("repo");
    std::fs::create_dir_all(repo.join("apps/web")).unwrap();
    std::fs::write(repo.join("apps/web/index.ts"), "export {};\n").unwrap();

    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "t@example.com"],
        &["config", "user.name", "Test"],
        &["add", "."],
        &["commit", "-m", "init"],
    ] {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed");
    }

    store
        .add_project(ProjectRecord {
            id: "p1".into(),
            absolute_path: repo.display().to_string(),
            prefix: "p1".into(),
            is_git: true,
            default_branch: Some("main".into()),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            direct_sessions: vec![],
            direct_session_seq: Some(0),
            worktrees: vec![],
            next_worktree_num: Some(0),
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        })
        .await
        .unwrap();

    let mut wr = vst_routes::worktrees::WorktreeRoutes::new(
        store,
        Broadcaster::new(32),
        Arc::new(JsonAgentRegistry::new()),
        vst_proc::test_support::isolated_tmux(),
        0,
        Arc::new(vst_scm::Multi::with_providers(Vec::new())),
        Default::default(),
    );
    let paths = Paths::with_home(tmp.path().to_path_buf());
    wr.paths = paths.clone();

    let mk_body = |dir: &str| vst_types::rest::worktrees::CreateWorktreeBody {
        project_id: "p1".into(),
        mode_id: None,
        cli: Some(CliId::Claude),
        model: None,
        dir: Some(dir.into()),
        branch: Some("retry-branch".into()),
        base_branch: None,
        prompt: None,
        use_tmux: None,
        channel: None,
        name: None,
        source_agent_id: None,
        skip_auto_turn: Some(true),
        account_id: None,
        permission_choice: None,
        space_id: None,
    };

    // 1. Bad dir -> Validation("dir_not_found"), branch must NOT be left behind.
    let err = wr
        .create_worktree(mk_body("apps/web/index.ts"))
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        vst_routes::worktrees::WorktreeRouteError::Validation(ref c) if c == "dir_not_found"
    ));

    // 2. Retry with the same branch and a folder the base branch lacks -> created in the new checkout.
    let wt = wr
        .create_worktree(mk_body("apps/new/deep"))
        .await
        .expect("retry with same branch after dir_not_found must succeed");
    assert_eq!(wt.branch, "retry-branch");
    assert!(paths
        .worktree_path("p1", &wt.id)
        .join("apps/new/deep")
        .is_dir());
}
