//! GitLab doctor auth check — env probe + glab fallback.
//!
//! Credentials are injected through `check_gitlab_auth_with`; tests never
//! mutate process env or PATH, so they cannot depend on run order.

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::Mutex;
use vst_daemon::doctor::{check_gitlab_auth_with, DoctorStatus};

async fn mockito_guard() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<Arc<Mutex<()>>> = std::sync::OnceLock::new();
    let lock = LOCK.get_or_init(|| Arc::new(Mutex::new(())));
    let guard = lock.lock().await;
    mockito::reset();
    guard
}

fn fake_glab(dir: &std::path::Path) -> PathBuf {
    let path = dir.join("glab");
    std::fs::write(
        &path,
        "#!/bin/sh\nprintf '%s\n' '✓ Token found: glpat-glab' '✓ Configured gitlab.com'\nexit 0\n",
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[tokio::test]
async fn gitlab_auth_falls_back_to_glab_when_env_rejected() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    // The env token is probed exactly once now (no duplicate doctor probe).
    let _m = mockito::mock("GET", "/api/v4/user")
        .with_status(401)
        .expect(1)
        .create();

    let tmp = tempfile::tempdir().unwrap();
    let glab = fake_glab(tmp.path());

    let check = check_gitlab_auth_with(&glab, &api_root, Some("stale".to_string()), false).await;
    assert_eq!(check.status, DoctorStatus::Ok);
    assert!(check.message.contains("configured"), "{}", check.message);
    _m.assert();
}

#[tokio::test]
async fn gitlab_auth_ok_when_env_validated() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let _m = mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", "Bearer glpat-good")
        .with_status(200)
        .with_body(r#"{"id":1}"#)
        .create();

    let check = check_gitlab_auth_with(
        std::path::Path::new("/nonexistent/glab"),
        &api_root,
        Some("glpat-good".to_string()),
        false,
    )
    .await;
    assert_eq!(check.status, DoctorStatus::Ok);
    assert!(check.message.contains("configured"), "{}", check.message);
    _m.assert();
}
