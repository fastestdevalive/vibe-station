//! GitLab env token probe + glab fallback tests.

use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::Mutex;
use vst_scm::gitlab::auth::{list_accounts_with, AccountsOutcome, GitlabAccount};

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
        // SAFETY: tests run serialised under mockito_guard.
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

    let _token = EnvGuard::set("GITLAB_TOKEN", "bad");
    let _api = EnvGuard::set("VST_GITLAB_API_BASE", &api_root);

    let outcome = list_accounts_with(&glab, None).await;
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

    let _token = EnvGuard::set("GITLAB_TOKEN", "glpat-good");
    let _api = EnvGuard::set("VST_GITLAB_API_BASE", &api_root);

    let outcome = list_accounts_with(std::path::Path::new("glab-missing"), None).await;
    match outcome {
        AccountsOutcome::Accounts(accounts) => {
            assert_eq!(accounts, vec![GitlabAccount {
                login: "env".into(),
                token: Some("glpat-good".into()),
            }]);
        }
        other => panic!("expected env account, got {other:?}"),
    }
    _m.assert();
}