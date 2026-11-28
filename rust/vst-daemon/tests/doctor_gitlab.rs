//! GitLab doctor auth check — env probe + glab fallback.

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::Mutex;
use vst_daemon::doctor::{check_gitlab_auth, DoctorStatus};

async fn mockito_guard() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<Arc<Mutex<()>>> = std::sync::OnceLock::new();
    let lock = LOCK.get_or_init(|| Arc::new(Mutex::new(())));
    let guard = lock.lock().await;
    mockito::reset();
    guard
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, value: &str) -> Self {
        let previous = std::env::var(key).ok();
        unsafe { std::env::set_var(key, value) };
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        match &self.previous {
            Some(v) => unsafe { std::env::set_var(self.key, v) },
            None => unsafe { std::env::remove_var(self.key) },
        }
    }
}

fn fake_glab(dir: &std::path::Path, name: &str) -> PathBuf {
    let path = dir.join(name);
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
    let _m = mockito::mock("GET", "/api/v4/user")
        .with_status(401)
        .expect(2)
        .create();

    let tmp = tempfile::tempdir().unwrap();
    let glab = fake_glab(tmp.path(), "glab-test");
    let glab_dir = glab.parent().unwrap();
    let _path = EnvGuard::set("PATH", &format!("{}:{}", glab_dir.display(), std::env::var("PATH").unwrap_or_default()));

    // list_accounts_with uses glab_path "glab" — symlink name must be glab
    let glab_link = glab_dir.join("glab");
    if glab != glab_link {
        std::os::unix::fs::symlink(&glab, &glab_link).ok();
    }

    let _token = EnvGuard::set("GITLAB_TOKEN", "stale");
    let _api = EnvGuard::set("VST_GITLAB_API_BASE", &api_root);

    let check = check_gitlab_auth().await;
    assert_eq!(check.status, DoctorStatus::Ok);
    assert!(check.message.contains("configured"));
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

    let _token = EnvGuard::set("GITLAB_TOKEN", "glpat-good");
    let _api = EnvGuard::set("VST_GITLAB_API_BASE", &api_root);

    let check = check_gitlab_auth().await;
    assert_eq!(check.status, DoctorStatus::Ok);
    assert!(check.message.contains("GITLAB_TOKEN"));
    _m.assert();
}