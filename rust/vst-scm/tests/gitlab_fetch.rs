//! GitLab MR REST integration tests — mockito stands in for glab's `httpmock` stack.
//!
//! Fixtures under `tests/fixtures/gitlab/` mirror GitLab API v4 list-merge-requests
//! payloads (same fields glab's client-go tests use).

use std::fs;

use vst_scm::github::AccountMergedOutcome;
use vst_scm::gitlab::auth::GitlabAccount;
use vst_scm::gitlab::fetch::fetch_batch_at;
use vst_scm::remote::ScmRepo;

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
        provider: "gitlab",
        host: "gitlab.com".to_string(),
        owner: "acme".to_string(),
        name: "repo".to_string(),
    }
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

    let _mock = mockito::mock(
        "GET",
        "/api/v4/projects/acme%2Frepo/merge_requests",
    )
    .match_query(mockito::Matcher::AllOf(vec![
        mockito::Matcher::UrlEncoded("state".into(), "opened".into()),
        mockito::Matcher::UrlEncoded("source_branch".into(), "feat-a".into()),
    ]))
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

    let merged = fetch_batch_at(Some(&api_root), &queries, &accounts).await;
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
async fn empty_mr_list_is_no_pr() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock(
        "GET",
        "/api/v4/projects/acme%2Frepo/merge_requests",
    )
    .match_query(mockito::Matcher::Any)
    .with_status(200)
    .with_header("content-type", "application/json")
    .with_body(fixture("mr_list_empty.json"))
    .create();

    let merged = fetch_batch_at(
        Some(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[GitlabAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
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
        Some(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[GitlabAccount {
            login: "env".into(),
            token: Some("bad".into()),
        }],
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
        Some(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[GitlabAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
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
        Some(&api_root),
        &[(gitlab_repo(), "feat-a".into())],
        &[GitlabAccount {
            login: "env".into(),
            token: Some("glpat-test".into()),
        }],
    )
    .await;
    assert_eq!(
        merged.get(&gitlab_repo().query_key("feat-a")),
        Some(&AccountMergedOutcome::Transient)
    );
}