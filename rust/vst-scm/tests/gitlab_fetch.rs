//! GitLab MR REST integration tests — mockito stands in for glab's `httpmock` stack.
//!
//! Fixtures under `tests/fixtures/gitlab/` mirror GitLab API v4 list-merge-requests
//! payloads (same fields glab's client-go tests use).

use std::fs;

use vst_scm::gitlab::fetch::fetch_batch_at;
use vst_scm::remote::ScmRepo;
use vst_scm::AccountMergedOutcome;
use vst_scm::ForgeAccount;
use vst_scm::ForgePrState;
use vst_scm::GitLabConfig;

async fn mockito_guard() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let guard = LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    mockito::reset();
    guard
}

fn gitlab_repo() -> ScmRepo {
    ScmRepo {
        provider: vst_types::ForgeProvider::Gitlab,
        host: "gitlab.com".to_string(),
        owner: "acme".to_string(),
        name: "repo".to_string(),
    }
}

fn test_config(api_root: &str) -> GitLabConfig {
    GitLabConfig {
        api_base: Some(api_root.to_string()),
        ..GitLabConfig::default()
    }
}

fn deadline() -> tokio::time::Instant {
    tokio::time::Instant::now() + std::time::Duration::from_secs(10)
}

fn fixture(name: &str) -> String {
    let path = format!(
        "{}/tests/fixtures/gitlab/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    fs::read_to_string(path).unwrap_or_else(|e| panic!("read fixture {name}: {e}"))
}

#[tokio::test]
async fn mr_list_returns_open_pr() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::UrlEncoded(
            "source_branch".into(),
            "feat-a".into(),
        ))
        .match_header("Authorization", "Bearer glpat-test")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_open.json"))
        .create();

    let queries = vec![(gitlab_repo(), "feat-a".into())];
    let accounts = vec![ForgeAccount {
        login: "env".into(),
        token: Some("glpat-test".into()),
    }];

    let merged = fetch_batch_at(&test_config(&api_root), &queries, &accounts, deadline()).await;
    let key = gitlab_repo().query_key("feat-a");
    match merged.get(&key) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert_eq!(data.number, 7);
            assert!(data.url.contains("merge_requests/7"));
            assert_eq!(data.state, ForgePrState::Open);
        }
        other => panic!("expected Pr, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn mr_list_returns_merged_pr() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_merged.json"))
        .create();
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    match merged.get(&gitlab_repo().query_key("feat-a")) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert_eq!(data.number, 9);
            assert_eq!(data.state, ForgePrState::Merged);
        }
        other => panic!("expected merged Pr, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn mr_list_returns_closed_unmerged_pr() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let body =
        fixture("mr_list_merged.json").replace("\"state\": \"merged\"", "\"state\": \"closed\"");
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(body)
        .create();
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    match merged.get(&gitlab_repo().query_key("feat-a")) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert_eq!(data.state, ForgePrState::Closed);
        }
        other => panic!("expected closed Pr, got {other:?}"),
    }
}

#[tokio::test]
async fn malformed_only_page_is_transient_not_no_pr() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(r#"[{"unexpected":true}]"#)
        .create();
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    assert_eq!(
        merged.get(&gitlab_repo().query_key("feat-a")),
        Some(&AccountMergedOutcome::Transient)
    );
    _mock.assert();
}

#[tokio::test]
async fn empty_mr_list_is_no_pr() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_empty.json"))
        .create();

    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    let key = gitlab_repo().query_key("feat-a");
    assert_eq!(merged.get(&key), Some(&AccountMergedOutcome::NoPr));
}

#[tokio::test]
async fn http_401_is_unauthorized() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .create();

    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("bad".into()),
        }],
        deadline(),
    )
    .await;
    assert_eq!(
        merged.get(&gitlab_repo().query_key("feat-a")),
        Some(&AccountMergedOutcome::Unauthorized)
    );
}

#[tokio::test]
async fn http_503_is_transient() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(503)
        .create();

    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    assert_eq!(
        merged.get(&gitlab_repo().query_key("feat-a")),
        Some(&AccountMergedOutcome::Transient)
    );
}

#[tokio::test]
async fn http_429_is_transient() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(429)
        .create();

    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    assert_eq!(
        merged.get(&gitlab_repo().query_key("feat-a")),
        Some(&AccountMergedOutcome::Transient)
    );
}

#[tokio::test]
async fn merged_mr_query_sends_branch_pagination_and_ordering() {
    // Pins the merged-MR query shape: branch + pagination + newest-first.
    // (The `state=` absence that keeps merged MRs visible is pinned by the
    // `mr_list_url_has_no_state_filter` unit test; here we pin what IS sent.)
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::AllOf(vec![
            mockito::Matcher::UrlEncoded("source_branch".into(), "feat-a".into()),
            mockito::Matcher::UrlEncoded("per_page".into(), "20".into()),
            mockito::Matcher::UrlEncoded("order_by".into(), "updated_at".into()),
            mockito::Matcher::UrlEncoded("sort".into(), "desc".into()),
        ]))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_merged.json"))
        .expect(1)
        .create();
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    match merged.get(&gitlab_repo().query_key("feat-a")) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert_eq!(data.number, 9);
            assert_eq!(data.state, ForgePrState::Merged);
        }
        other => panic!("expected merged Pr, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn fork_mr_row_is_skipped_for_newest_eligible() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let body = r#"[
        {"iid": 11, "title": "Fork", "state": "opened", "draft": false,
         "web_url": "https://gitlab.com/other/repo/-/merge_requests/11",
         "source_project_id": 2002, "target_project_id": 1001},
        {"iid": 7, "title": "Add widget", "state": "opened", "draft": false,
         "web_url": "https://gitlab.com/acme/repo/-/merge_requests/7",
         "source_project_id": 1001, "target_project_id": 1001}
    ]"#;
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(body)
        .create();
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    match merged.get(&gitlab_repo().query_key("feat-a")) {
        Some(AccountMergedOutcome::Pr(data)) => assert_eq!(data.number, 7),
        other => panic!("expected fork to be skipped, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn newest_mr_row_wins_when_several_eligible() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    // Newest-first page: merged MR listed before an older open one.
    let body = r#"[
        {"iid": 9, "title": "Add widget", "state": "merged", "draft": false,
         "web_url": "https://gitlab.com/acme/repo/-/merge_requests/9",
         "source_project_id": 1001, "target_project_id": 1001},
        {"iid": 7, "title": "Add widget", "state": "opened", "draft": false,
         "web_url": "https://gitlab.com/acme/repo/-/merge_requests/7",
         "source_project_id": 1001, "target_project_id": 1001}
    ]"#;
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(body)
        .create();
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    match merged.get(&gitlab_repo().query_key("feat-a")) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert_eq!(data.number, 9);
            assert_eq!(data.state, ForgePrState::Merged);
        }
        other => panic!("expected newest (merged) MR, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn expired_deadline_is_transient_without_request() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_open.json"))
        .expect(0)
        .create();
    // Let the deadline lapse before fetching: no request may go out.
    let deadline = tokio::time::Instant::now();
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline,
    )
    .await;
    assert_eq!(
        merged.get(&gitlab_repo().query_key("feat-a")),
        Some(&AccountMergedOutcome::Transient)
    );
    _mock.assert();
}

#[tokio::test]
async fn empty_query_batch_makes_no_requests() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .expect(0)
        .create();
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[],
        &[ForgeAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    assert!(merged.is_empty());
    _mock.assert();
}

#[tokio::test]
async fn concurrent_branch_queries_all_resolve() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let endpoint = "/api/v4/projects/acme%2Frepo/merge_requests";
    let mock_a = mockito::mock("GET", endpoint)
        .match_query(mockito::Matcher::UrlEncoded(
            "source_branch".into(),
            "feat-a".into(),
        ))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_open.json"))
        .expect(1)
        .create();
    let mock_b = mockito::mock("GET", endpoint)
        .match_query(mockito::Matcher::UrlEncoded(
            "source_branch".into(),
            "feat-b".into(),
        ))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_empty.json"))
        .expect(1)
        .create();
    let mock_c = mockito::mock("GET", endpoint)
        .match_query(mockito::Matcher::UrlEncoded(
            "source_branch".into(),
            "feat-c".into(),
        ))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(fixture("mr_list_merged.json"))
        .expect(1)
        .create();
    let account = ForgeAccount {
        login: "env".into(),
        token: Some("glpat-test".into()),
    };
    let merged = fetch_batch_at(
        &test_config(&api_root),
        &[
            (gitlab_repo(), "feat-a".into()),
            (gitlab_repo(), "feat-b".into()),
            (gitlab_repo(), "feat-c".into()),
        ],
        &[account],
        deadline(),
    )
    .await;
    assert!(matches!(merged.get(&gitlab_repo().query_key("feat-a")),
            Some(AccountMergedOutcome::Pr(pr)) if pr.number == 7));
    assert_eq!(
        merged.get(&gitlab_repo().query_key("feat-b")),
        Some(&AccountMergedOutcome::NoPr)
    );
    assert!(matches!(merged.get(&gitlab_repo().query_key("feat-c")),
            Some(AccountMergedOutcome::Pr(pr)) if pr.number == 9 && pr.state == ForgePrState::Merged));
    mock_a.assert();
    mock_b.assert();
    mock_c.assert();
}

#[tokio::test]
async fn provider_uses_host_tokens_for_same_project_path_on_different_hosts() {
    use vst_scm::gitlab::GitlabProvider;
    use vst_scm::provider::ScmProvider;
    use vst_scm::{GitLabConfig, PollBatchOutcome};

    let _guard = mockito_guard().await;
    let endpoint = "/api/v4/projects/acme%2Frepo/merge_requests";
    let first = mockito::mock("GET", endpoint)
        .match_query(mockito::Matcher::Any)
        .match_header("Authorization", "Bearer first-token")
        .with_status(200)
        .with_body(fixture("mr_list_open.json"))
        .create();
    let second = mockito::mock("GET", endpoint)
        .match_query(mockito::Matcher::Any)
        .match_header("Authorization", "Bearer second-token")
        .with_status(200)
        .with_body("[]")
        .create();
    let first_repo = ScmRepo {
        host: "first.example.test".into(),
        ..gitlab_repo()
    };
    let second_repo = ScmRepo {
        host: "second.example.test".into(),
        ..gitlab_repo()
    };
    let provider = GitlabProvider::new(GitLabConfig {
        api_base: Some(format!("{}/api/v4", mockito::server_url())),
        allowed_hosts: vec![first_repo.host.clone(), second_repo.host.clone()],
        host_tokens: [
            (first_repo.host.clone(), "first-token".into()),
            (second_repo.host.clone(), "second-token".into()),
        ]
        .into(),
        ..GitLabConfig::default()
    });

    let PollBatchOutcome::Merged(merged) = provider
        .poll(
            vec![
                (first_repo.clone(), "feat-a".into()),
                (second_repo.clone(), "feat-a".into()),
            ],
            tokio::time::Instant::now() + std::time::Duration::from_secs(5),
        )
        .await
    else {
        panic!("expected per-host results");
    };

    assert!(matches!(merged.get(&first_repo.query_key("feat-a")),
        Some(AccountMergedOutcome::Pr(pr)) if pr.number == 7));
    assert_eq!(
        merged.get(&second_repo.query_key("feat-a")),
        Some(&AccountMergedOutcome::NoPr)
    );
    first.assert();
    second.assert();
}
