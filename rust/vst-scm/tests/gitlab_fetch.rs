//! GitLab MR REST integration tests — mockito stands in for glab's `httpmock` stack.
//!
//! Fixtures under `tests/fixtures/gitlab/` mirror GitLab API v4 list-merge-requests
//! payloads (same fields glab's client-go tests use).

use std::fs;

use vst_scm::gitlab::auth::GitlabAccount;
use vst_scm::gitlab::fetch::fetch_batch_at;
use vst_scm::remote::ScmRepo;
use vst_scm::AccountMergedOutcome;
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
        provider: vst_scm::ScmProviderKind::Gitlab,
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
    let accounts = vec![GitlabAccount {
        login: "env".into(),
        token: Some("glpat-test".into()),
    }];

    let merged = fetch_batch_at(&test_config(&api_root), &queries, &accounts, deadline()).await;
    let key = gitlab_repo().query_key("feat-a");
    match merged.get(&key) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert_eq!(data.number, 7);
            assert!(data.url.contains("merge_requests/7"));
            assert_eq!(data.state, "open");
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
        &[GitlabAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    match merged.get(&gitlab_repo().query_key("feat-a")) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert_eq!(data.number, 9);
            assert!(data.merged);
            assert_eq!(data.state, "closed");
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
        &[GitlabAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
        deadline(),
    )
    .await;
    match merged.get(&gitlab_repo().query_key("feat-a")) {
        Some(AccountMergedOutcome::Pr(data)) => {
            assert!(!data.merged);
            assert_eq!(data.state, "closed");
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
        &[GitlabAccount {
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
        &[GitlabAccount {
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
        &[GitlabAccount {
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
        &[GitlabAccount {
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
        &[GitlabAccount {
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
