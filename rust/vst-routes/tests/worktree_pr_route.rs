//! Regression tests for `WorktreeRoutes::pr` after the Phase 3 migration off
//! the deleted `fetch_prs_for_branches` / `resolve_github_remote` shims.
//!
//! Every classified outcome has its own response shape:
//! - `Pr`            → `PrLookupResult::Pr`
//! - `NoPr`          → `PrLookupResult::NoPr`
//! - `NotVisible`    → `PrLookupResult::Error{reason: Api}`
//! - `Auth`          → `PrLookupResult::Error{reason: Auth}`
//! - `Unauthorized`  → `PrLookupResult::NoCredentials`
//! - `Transient`     → `503` (the client retries later)
//! - unsupported host→ `PrLookupResult::Error{reason: Api}` (permanent)
//! - no forge remote → `PrLookupResult::UnsupportedRemote`
//!
//! Credentials are injected, so no test spawns a real `gh`.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_routes::worktrees::{WorktreeRouteError, WorktreeRoutes};
use vst_scm::config::GitLabConfig;
use vst_scm::github::auth::AccountsOutcome;
use vst_scm::gitlab::provider::GitlabProvider;
use vst_scm::ForgeAccount;
use vst_scm::GithubAccountSource as AccountSource;
use vst_scm::{GithubProvider, Multi};
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::worktrees::{PrErrorReason, PrLookupResult};
use vst_types::{
    ForgeProvider, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord, SessionType,
    WorktreeRecord,
};

fn init_repo_with_remote(path: &Path, remote: &str) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(path)
            .status()
            .expect("git command failed");
        assert!(status.success(), "git command {args:?} failed");
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test User"]);
    std::fs::write(path.join("README.md"), "# Initial Commit\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "Initial commit"]);
    run(&["remote", "add", "origin", remote]);
}

async fn seed_project(store: &StoreHandle, repo_path: &Path, branch: &str) {
    let session = SessionRecord {
        id: "sess-1".into(),
        worktree_id: Some("wt-1".into()),
        home: vst_types::HomeId::Project("proj-1".into()),
        is_main: true,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: "vst-sess-1".into(),
        use_tmux: true,
        channel: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".into(),
        },
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        draft_prompt: None,
        draft_config: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
    };
    let project = ProjectRecord {
        id: "proj-1".into(),
        absolute_path: repo_path.to_string_lossy().to_string(),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(1),
        worktrees: vec![WorktreeRecord {
            name_source: None,
            id: "wt-1".into(),
            name: None,
            branch: branch.into(),
            branch_is_placeholder: None,
            base_branch: "main".into(),
            base_sha: "a".repeat(40),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            pinned_at: None,
            hidden_at: None,
            sort_order: 0.0,
            terminal_seq: Some(0),
            agent_seq: Some(1),
            lsp_enabled: None,
            sessions: vec![session],
            open_files: vec![],
        }],
        next_worktree_num: Some(2),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    };
    store.add_project(project).await.expect("add project");
}

fn account() -> ForgeAccount {
    ForgeAccount {
        login: "acme".into(),
        token: Some("token-acme".into()),
    }
}

fn accounts(outcome: AccountsOutcome) -> AccountSource {
    Arc::new(move || {
        let outcome = outcome.clone();
        Box::pin(async move { outcome })
    })
}

fn make_routes(
    store: StoreHandle,
    account_source: AccountSource,
    base: impl Into<String>,
) -> WorktreeRoutes {
    make_routes_with_scm(
        store,
        Arc::new(Multi::with_providers(vec![Arc::new(
            GithubProvider::new(base).with_account_source(account_source),
        )])),
    )
}

fn make_routes_with_scm(store: StoreHandle, scm: Arc<Multi>) -> WorktreeRoutes {
    WorktreeRoutes::new(
        store,
        Broadcaster::new(16),
        Arc::new(JsonAgentRegistry::new()),
        vst_proc::test_support::isolated_tmux(),
        4000,
        scm,
        Default::default(),
    )
}

async fn mockito_guard() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let guard = LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    mockito::reset();
    guard
}

#[tokio::test]
async fn pr_returns_the_pr_when_visible() {
    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let _mock = mockito::mock("POST", "/graphql")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "data": {
                    "a0": {
                        "pullRequests": {
                            "nodes": [{
                                "number": 42,
                                "url": "https://github.com/acme/repo/pull/42",
                                "title": "PR 42",
                                "state": "OPEN",
                                "isDraft": false,
                                "merged": false,
                                "headRepositoryOwner": { "login": "acme" }
                            }]
                        }
                    }
                }
            })
            .to_string(),
        )
        .create();

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        mockito::server_url(),
    );

    let result = routes.pr("wt-1").await.expect("ok");
    match result {
        PrLookupResult::Pr { pr } => {
            assert_eq!(pr.number, 42);
            assert_eq!(pr.url, "https://github.com/acme/repo/pull/42");
            assert_eq!(pr.provider, Some(ForgeProvider::Github));
        }
        other => panic!("expected Pr, got {other:?}"),
    }
}

/// Looks up one PR node through the route and returns the wire `PrInfo`.
async fn route_pr_for_node(
    state: &str,
    merged: bool,
    draft: bool,
) -> vst_types::rest::worktrees::PrInfo {
    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let _mock = mockito::mock("POST", "/graphql")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({"data": {"a0": {"pullRequests": {"nodes": [{
                "number": 7,
                "url": "https://github.com/acme/repo/pull/7",
                "title": "PR 7",
                "state": state,
                "isDraft": draft,
                "merged": merged,
                "headRepositoryOwner": { "login": "acme" }
            }]}}}})
            .to_string(),
        )
        .create();
    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        mockito::server_url(),
    );
    match routes.pr("wt-1").await.expect("ok") {
        PrLookupResult::Pr { pr } => pr,
        other => panic!("expected Pr, got {other:?}"),
    }
}

#[tokio::test]
async fn pr_reports_a_merged_pr_as_closed_and_merged() {
    let pr = route_pr_for_node("MERGED", true, false).await;
    assert_eq!(pr.state, vst_types::rest::worktrees::PrInfoState::Closed);
    assert!(pr.merged);
}

#[tokio::test]
async fn pr_keeps_the_draft_flag_on_a_closed_draft() {
    let pr = route_pr_for_node("CLOSED", false, true).await;
    assert_eq!(pr.state, vst_types::rest::worktrees::PrInfoState::Closed);
    assert!(!pr.merged);
    assert!(pr.draft);
}

#[tokio::test]
async fn pr_returns_no_pr_for_an_empty_branch() {
    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let _mock = mockito::mock("POST", "/graphql")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(r#"{"data":{"a0":{"pullRequests":{"nodes":[]}}}}"#)
        .create();

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        mockito::server_url(),
    );

    assert_eq!(routes.pr("wt-1").await.expect("ok"), PrLookupResult::NoPr);
}

#[tokio::test]
async fn pr_returns_unsupported_error_for_a_github_enterprise_host() {
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.internal.invalid/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    // No fetch should happen at all — the host is permanently unsupported.
    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        "http://127.0.0.1:1",
    );

    match routes.pr("wt-1").await.expect("ok") {
        PrLookupResult::Error {
            reason, message, ..
        } => {
            assert_eq!(reason, PrErrorReason::Api);
            assert!(message.contains("unsupported"), "{message}");
        }
        other => panic!("expected an Api error, got {other:?}"),
    }
}

#[tokio::test]
async fn pr_returns_not_github_without_a_remote() {
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://bitbucket.org/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        "http://127.0.0.1:1",
    );

    assert_eq!(
        routes.pr("wt-1").await.expect("ok"),
        PrLookupResult::UnsupportedRemote
    );
}

#[tokio::test]
async fn pr_returns_api_error_when_no_account_can_see_the_repo() {
    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let _mock = mockito::mock("POST", "/graphql")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "data": { "a0": null },
                "errors": [{ "type": "NOT_FOUND", "path": ["a0"], "message": "not found" }]
            })
            .to_string(),
        )
        .create();

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        mockito::server_url(),
    );

    match routes.pr("wt-1").await.expect("ok") {
        PrLookupResult::Error {
            reason, message, ..
        } => {
            assert_eq!(reason, PrErrorReason::Api);
            assert!(message.contains("not visible"), "{message}");
        }
        other => panic!("expected an Api error, got {other:?}"),
    }
}

#[tokio::test]
async fn pr_returns_auth_error_for_insufficient_scopes() {
    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let _mock = mockito::mock("POST", "/graphql")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "data": { "a0": null },
                "errors": [{ "type": "INSUFFICIENT_SCOPES", "path": ["a0"], "message": "needs repo" }]
            })
            .to_string(),
        )
        .create();

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        mockito::server_url(),
    );

    match routes.pr("wt-1").await.expect("ok") {
        PrLookupResult::Error {
            reason, message, ..
        } => {
            assert_eq!(reason, PrErrorReason::Auth);
            assert_eq!(message, "GitHub token lacks the 'repo' scope");
        }
        other => panic!("expected an Auth error, got {other:?}"),
    }
}

#[tokio::test]
async fn pr_rechecks_credentials_and_can_relist_after_a_401() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let old = mockito::mock("POST", "/graphql")
        .match_header("Authorization", "Bearer old")
        .with_status(401)
        .expect(1)
        .create();
    let still_stale = mockito::mock("POST", "/graphql")
        .match_header("Authorization", "Bearer still-stale")
        .with_status(401)
        .expect(1)
        .create();
    let fresh = mockito::mock("POST", "/graphql")
        .match_header("Authorization", "Bearer fresh")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(r#"{"data":{"a0":{"pullRequests":{"nodes":[]}}}}"#)
        .expect(1)
        .create();

    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let source: AccountSource = Arc::new(move || {
        let token = match counter.fetch_add(1, Ordering::SeqCst) {
            0 | 1 => "old",
            2 => "still-stale",
            _ => "fresh",
        };
        Box::pin(async move {
            AccountsOutcome::Accounts(vec![ForgeAccount {
                token: Some(token.into()),
                ..account()
            }])
        })
    });
    let routes = make_routes(store, source, mockito::server_url());

    assert_eq!(
        routes.pr("wt-1").await.expect("ok"),
        PrLookupResult::NoCredentials
    );
    assert_eq!(routes.pr("wt-1").await.expect("ok"), PrLookupResult::NoPr);
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    old.assert();
    still_stale.assert();
    fresh.assert();
}

#[tokio::test]
async fn pr_is_503_on_a_transient_api_failure() {
    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let _mock = mockito::mock("POST", "/graphql")
        .with_status(500)
        .with_body("boom")
        .create();

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Accounts(vec![account()])),
        mockito::server_url(),
    );

    match routes.pr("wt-1").await {
        Err(WorktreeRouteError::ServiceUnavailable(message)) => {
            assert!(message.contains("transient"), "{message}");
        }
        other => panic!("expected ServiceUnavailable, got {other:?}"),
    }
}

#[tokio::test]
async fn pr_is_503_when_gh_times_out() {
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::Transient(
            "`gh auth status` timed out after 5s".into(),
        )),
        "http://127.0.0.1:1",
    );

    match routes.pr("wt-1").await {
        Err(WorktreeRouteError::ServiceUnavailable(message)) => {
            assert!(message.contains("timed out"), "{message}");
        }
        other => panic!("expected ServiceUnavailable, got {other:?}"),
    }
}

#[tokio::test]
async fn pr_returns_no_credentials_when_signed_out() {
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let routes = make_routes(
        store,
        accounts(AccountsOutcome::NoCredentials),
        "http://127.0.0.1:1",
    );

    assert_eq!(
        routes.pr("wt-1").await.expect("ok"),
        PrLookupResult::NoCredentials
    );
}

#[tokio::test]
async fn pr_rechecks_credentials_after_a_cached_signed_out_result() {
    let _guard = mockito_guard().await;
    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://github.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let graphql = mockito::mock("POST", "/graphql")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({ "data": { "a0": { "pullRequests": { "nodes": [] } } } })
                .to_string(),
        )
        .expect(1)
        .create();

    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = calls.clone();
    let source: AccountSource = Arc::new(move || {
        let n = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async move {
            if n == 0 {
                AccountsOutcome::NoCredentials
            } else {
                AccountsOutcome::Accounts(vec![account()])
            }
        })
    });
    let routes = make_routes(store, source, mockito::server_url());

    assert_eq!(
        routes.pr("wt-1").await.expect("ok"),
        PrLookupResult::NoCredentials
    );
    // The user clicks Refresh again after `gh auth login`.
    assert_eq!(routes.pr("wt-1").await.expect("ok"), PrLookupResult::NoPr);
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    graphql.assert();
}

// ---- GitLab (mockito — glab httpmock-style fixtures) ------------------------

fn mock_gitlab_env_token_probe() -> mockito::Mock {
    mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", "Bearer glpat-test")
        .with_status(200)
        .with_body(r#"{"id":1}"#)
        .create()
}

fn gitlab_multi(api_root: &str) -> Arc<Multi> {
    Arc::new(Multi::with_providers(vec![Arc::new(GitlabProvider::new(
        GitLabConfig {
            api_base: Some(api_root.to_string()),
            env_token: Some("glpat-test".to_string()),
            ..GitLabConfig::default()
        },
    ))]))
}

#[tokio::test]
async fn pr_returns_gitlab_mr_when_visible() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _probe = mock_gitlab_env_token_probe();

    let body = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../vst-scm/tests/fixtures/gitlab/mr_list_open.json"),
    )
    .expect("fixture");
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(body)
        .create();

    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://gitlab.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let routes = make_routes_with_scm(store, gitlab_multi(&api_root));

    match routes.pr("wt-1").await.expect("ok") {
        PrLookupResult::Pr { pr } => {
            assert_eq!(pr.number, 7);
            assert_eq!(pr.provider, Some(ForgeProvider::Gitlab));
            assert!(pr.url.contains("gitlab.com"));
            assert!(pr.url.contains("merge_requests/7"));
        }
        other => panic!("expected Pr, got {other:?}"),
    }
}

#[tokio::test]
async fn pr_returns_no_mr_and_reuses_cached_gitlab_credentials() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let probe = mock_gitlab_env_token_probe().expect(1);

    let mr = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body("[]")
        .expect(2)
        .create();

    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://gitlab.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;

    let routes = make_routes_with_scm(store, gitlab_multi(&api_root));

    for _ in 0..2 {
        assert_eq!(routes.pr("wt-1").await.expect("ok"), PrLookupResult::NoPr);
    }
    probe.assert();
    mr.assert();
}

#[tokio::test]
async fn pr_gitlab_401_surfaces_no_credentials() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _probe = mock_gitlab_env_token_probe();

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .create();

    let dir = tempdir().unwrap();
    let repo = tempdir().unwrap();
    init_repo_with_remote(repo.path(), "https://gitlab.com/acme/repo.git");
    let store = StoreHandle::open(dir.path().join("test.db")).unwrap();
    seed_project(&store, repo.path(), "feat-a").await;
    let routes = make_routes_with_scm(store, gitlab_multi(&api_root));

    assert_eq!(
        routes.pr("wt-1").await.expect("ok"),
        PrLookupResult::NoCredentials
    );
}
