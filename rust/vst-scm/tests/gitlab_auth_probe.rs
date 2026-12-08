//! GitLab env token probe + glab fallback tests.
//!
//! The env token is injected into `list_default_accounts` — tests never
//! mutate process env, so they cannot depend on run order.

use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::Mutex;
use vst_scm::gitlab::auth::{list_default_accounts, AccountsOutcome, GitlabAccount};

async fn mockito_guard() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<Arc<Mutex<()>>> = std::sync::OnceLock::new();
    let lock = LOCK.get_or_init(|| Arc::new(Mutex::new(())));
    let guard = lock.lock().await;
    mockito::reset();
    guard
}

#[cfg(unix)]
fn fake_glab(dir: &std::path::Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("glab");
    std::fs::write(
        &path,
        "#!/bin/sh\nprintf '%s\n' '✓ Token found: glpat-from-glab' '✓ Configured gitlab.com'\nexit 0\n",
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[tokio::test]
#[cfg(unix)]
async fn env_bad_token_falls_back_to_glab() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _m = mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", "Bearer bad")
        .with_status(401)
        .create();

    let tmp = tempfile::tempdir().unwrap();
    let glab = fake_glab(tmp.path());

    let outcome = list_default_accounts(&glab, &api_root, Some("bad")).await;
    match outcome {
        AccountsOutcome::Accounts(accounts) => {
            assert_eq!(accounts.len(), 1);
            assert_eq!(accounts[0].login, "glab");
            assert_eq!(accounts[0].token.as_deref(), Some("glpat-from-glab"));
        }
        other => panic!("expected glab account, got {other:?}"),
    }
    _m.assert();
}

#[tokio::test]
async fn env_good_token_skips_glab() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _m = mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", "Bearer glpat-good")
        .with_status(200)
        .with_body(r#"{"id":1}"#)
        .create();

    let outcome = list_default_accounts(
        std::path::Path::new("glab-missing"),
        &api_root,
        Some("glpat-good"),
    )
    .await;
    match outcome {
        AccountsOutcome::Accounts(accounts) => {
            assert_eq!(
                accounts,
                vec![GitlabAccount {
                    login: "env".into(),
                    token: Some("glpat-good".into()),
                }]
            );
        }
        other => panic!("expected env account, got {other:?}"),
    }
    _m.assert();
}

#[tokio::test]
async fn missing_glab_without_env_token_is_no_credentials() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let outcome =
        list_default_accounts(std::path::Path::new("/nonexistent/glab"), &api_root, None).await;
    assert_eq!(outcome, AccountsOutcome::NoCredentials);
}

#[tokio::test]
async fn env_transient_probe_is_transient_not_no_credentials() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _m = mockito::mock("GET", "/api/v4/user")
        .with_status(503)
        .create();
    // glab path would yield NoCredentials if reached — it must not be.
    let outcome = list_default_accounts(
        std::path::Path::new("/nonexistent/glab"),
        &api_root,
        Some("tok"),
    )
    .await;
    assert!(
        matches!(outcome, AccountsOutcome::Transient(_)),
        "{outcome:?}"
    );
    _m.assert();
}
