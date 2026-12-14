//! GitLab env token probe + `glab` token flow tests.
//!
//! The env token is injected into `resolve_default_accounts` — tests never
//! mutate process env, so they cannot depend on run order. `glab` is always a
//! stub script or a missing path.

#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use vst_scm::gitlab::auth::{resolve_default_accounts, AccountsOutcome, Glab, Resolution};
use vst_scm::ForgeAccount;

const CONFIG_GET: &str = "cat \"$D/token\" 2>/dev/null\nexit 0";

async fn mockito_guard() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let guard = LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    mockito::reset();
    guard
}

fn api_root() -> String {
    format!("{}/api/v4", mockito::server_url())
}

/// A `/user` mock answering `status` to `token`.
fn user_mock(token: &str, status: usize) -> mockito::Mock {
    mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", format!("Bearer {token}").as_str())
        .with_status(status)
        .create()
}

/// A stub `glab` serving the two commands the daemon runs. `$D` is `dir`.
fn fake_glab(dir: &Path, config_get: &str, api_user: &str) -> PathBuf {
    let path = dir.join("glab");
    let script = format!(
        "#!/bin/sh\nD='{dir}'\n\
         if [ \"$*\" = \"config get token --host gitlab.com\" ]; then\n{config_get}\n\
         elif [ \"$*\" = \"api user --hostname gitlab.com\" ]; then\n{api_user}\n\
         else\nexit 2\nfi\n",
        dir = dir.display()
    );
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn set_token(dir: &Path, token: &str) {
    std::fs::write(dir.join("token"), format!("{token}\n")).unwrap();
}

fn log_lines(dir: &Path, wanted: &str) -> usize {
    std::fs::read_to_string(dir.join("log"))
        .unwrap_or_default()
        .lines()
        .filter(|line| *line == wanted)
        .count()
}

async fn wait_for_line(dir: &Path, wanted: &str) {
    for _ in 0..400 {
        if log_lines(dir, wanted) > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("no `{wanted}` line in the stub log");
}

/// Resolve, retrying while a freshly written stub is still "Text file busy"
/// (Linux ETXTBSY under concurrent test threads; see `github/auth.rs`).
async fn resolve_full(glab: &Glab, api: &str, env: Option<&str>, known: bool) -> Resolution {
    let mut found = resolve_default_accounts(glab, api, env, known).await;
    for _ in 0..40 {
        match &found.outcome {
            AccountsOutcome::Transient(message) if message.contains("busy") => {
                tokio::time::sleep(Duration::from_millis(25)).await;
                found = resolve_default_accounts(glab, api, env, known).await;
            }
            _ => break,
        }
    }
    found
}

async fn resolve(glab: &Glab, api: &str, env: Option<&str>) -> AccountsOutcome {
    resolve_full(glab, api, env, false).await.outcome
}

fn accounts(login: &str, token: &str) -> AccountsOutcome {
    AccountsOutcome::Accounts(vec![ForgeAccount {
        login: login.into(),
        token: Some(token.into()),
    }])
}

fn assert_transient(outcome: &AccountsOutcome) {
    assert!(
        matches!(outcome, AccountsOutcome::Transient(_)),
        "{outcome:?}"
    );
}

// ---- env token ----------------------------------------------------------

#[tokio::test]
async fn env_bad_token_falls_back_to_glab() {
    let _guard = mockito_guard().await;
    let bad = user_mock("bad", 401).expect(1);
    let _good = user_mock("glpat-stored", 200);
    let tmp = tempfile::tempdir().unwrap();
    set_token(tmp.path(), "glpat-stored");
    let glab = Glab::new(fake_glab(tmp.path(), CONFIG_GET, "exit 0"));

    assert_eq!(
        resolve(&glab, &api_root(), Some("bad")).await,
        accounts("glab", "glpat-stored")
    );
    bad.assert();
}

#[tokio::test]
async fn env_good_token_skips_glab() {
    let _guard = mockito_guard().await;
    let good = user_mock("glpat-good", 200).expect(1);
    let glab = Glab::new("/nonexistent/glab");

    assert_eq!(
        resolve(&glab, &api_root(), Some("glpat-good")).await,
        accounts("env", "glpat-good")
    );
    good.assert();
}

#[tokio::test]
async fn missing_glab_without_env_token_is_no_credentials() {
    let glab = Glab::new("/nonexistent/glab");
    assert_eq!(
        resolve(&glab, "http://unused.invalid", None).await,
        AccountsOutcome::NoCredentials
    );
}

#[tokio::test]
async fn env_transient_probe_is_transient_not_no_credentials() {
    let _guard = mockito_guard().await;
    let probe = user_mock("tok", 503).expect(1);
    // The glab path would yield NoCredentials if reached — it must not be.
    let glab = Glab::new("/nonexistent/glab");
    assert_transient(&resolve(&glab, &api_root(), Some("tok")).await);
    probe.assert();
}

#[tokio::test]
async fn a_known_rejected_env_token_stays_rejected_through_a_transient_probe() {
    let _guard = mockito_guard().await;
    let _probe = user_mock("tok", 429);
    let glab = Glab::new("/nonexistent/glab");
    let found = resolve_full(&glab, &api_root(), Some("tok"), true).await;
    assert_eq!(found.outcome, AccountsOutcome::Rejected);
    assert!(found.env_rejected);
}

// ---- stored token -------------------------------------------------------

#[tokio::test]
async fn empty_config_output_is_signed_out_without_a_probe() {
    let _guard = mockito_guard().await;
    let probe = mockito::mock("GET", "/api/v4/user").expect(0).create();
    let tmp = tempfile::tempdir().unwrap();
    let glab = Glab::new(fake_glab(tmp.path(), "exit 0", "exit 0"));

    assert_eq!(
        resolve(&glab, &api_root(), None).await,
        AccountsOutcome::NoCredentials
    );
    probe.assert();
}

#[tokio::test]
async fn a_failing_or_unreadable_config_get_is_transient() {
    for config_get in [
        "echo glpat-partial\nexit 1",
        "echo 'some unexpected message'\nexit 0",
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let glab = Glab::new(fake_glab(tmp.path(), config_get, "exit 0"));
        let outcome = resolve(&glab, "http://unused.invalid", None).await;
        assert_transient(&outcome);
        assert!(
            !format!("{outcome:?}").contains("glpat-partial"),
            "output must never reach a message"
        );
    }
}

#[tokio::test]
async fn a_valid_stored_token_is_trimmed_and_never_runs_api_user() {
    let _guard = mockito_guard().await;
    let _ok = user_mock("glpat-stored", 200);
    let tmp = tempfile::tempdir().unwrap();
    set_token(tmp.path(), "glpat-stored");
    let glab = Glab::new(fake_glab(tmp.path(), CONFIG_GET, "echo ran >> \"$D/log\""));

    assert_eq!(
        resolve(&glab, &api_root(), None).await,
        accounts("glab", "glpat-stored")
    );
    assert_eq!(log_lines(tmp.path(), "ran"), 0);
}

#[tokio::test]
async fn a_transient_probe_keeps_the_stored_token() {
    let _guard = mockito_guard().await;
    let _busy = user_mock("glpat-stored", 503);
    let tmp = tempfile::tempdir().unwrap();
    set_token(tmp.path(), "glpat-stored");
    let glab = Glab::new(fake_glab(tmp.path(), CONFIG_GET, "exit 2"));

    assert_eq!(
        resolve(&glab, &api_root(), None).await,
        accounts("glab", "glpat-stored")
    );
}

// ---- refresh trigger ----------------------------------------------------

/// Resolve with a stored token `/user` rejects, running `api_user`.
async fn resolve_rejected(config_get: &str, api_user: &str) -> AccountsOutcome {
    let _old = user_mock("expired", 401);
    let tmp = tempfile::tempdir().unwrap();
    set_token(tmp.path(), "expired");
    let glab = Glab::new(fake_glab(tmp.path(), config_get, api_user));
    resolve(&glab, &api_root(), None).await
}

#[tokio::test]
async fn expired_glab_token_is_replaced_by_the_refreshed_one() {
    let _guard = mockito_guard().await;
    let _new = user_mock("fresh", 200);
    let outcome = resolve_rejected(CONFIG_GET, "echo fresh > \"$D/token\"").await;
    assert_eq!(outcome, accounts("glab", "fresh"));
}

#[tokio::test]
async fn a_refreshed_token_is_used_when_its_probe_is_transient() {
    let _guard = mockito_guard().await;
    let _new = user_mock("fresh", 503);
    let outcome = resolve_rejected(CONFIG_GET, "echo fresh > \"$D/token\"").await;
    assert_eq!(outcome, accounts("glab", "fresh"));
}

#[tokio::test]
async fn glab_token_rejected_twice_is_no_credentials() {
    let _guard = mockito_guard().await;
    // Unchanged token, whatever the trigger's exit status.
    for api_user in ["exit 0", "exit 1"] {
        assert_eq!(
            resolve_rejected(CONFIG_GET, api_user).await,
            AccountsOutcome::NoCredentials,
            "{api_user}"
        );
    }
    let _new = user_mock("revoked", 401);
    assert_eq!(
        resolve_rejected(CONFIG_GET, "echo revoked > \"$D/token\"").await,
        AccountsOutcome::NoCredentials
    );
}

#[tokio::test]
async fn a_token_gone_after_the_trigger_is_no_credentials() {
    let _guard = mockito_guard().await;
    assert_eq!(
        resolve_rejected(CONFIG_GET, "rm \"$D/token\"").await,
        AccountsOutcome::NoCredentials
    );
}

#[tokio::test]
async fn a_failed_re_read_is_transient() {
    let _guard = mockito_guard().await;
    let config_get = "[ -f \"$D/broken\" ] && exit 1\ncat \"$D/token\"\nexit 0";
    assert_transient(&resolve_rejected(config_get, ": > \"$D/broken\"").await);
}

#[tokio::test]
async fn a_trigger_that_cannot_be_spawned_is_transient() {
    let _guard = mockito_guard().await;
    let config_get = "cat \"$D/token\"\nchmod -x \"$D/glab\"\nexit 0";
    assert_transient(&resolve_rejected(config_get, "exit 0").await);
}

const SLOW_REFRESH: &str = "echo start >> \"$D/log\"\nsleep 1\necho end >> \"$D/log\"";

fn expired_slow_glab(dir: &Path) -> Glab {
    set_token(dir, "expired");
    Glab::new(fake_glab(dir, CONFIG_GET, SLOW_REFRESH))
}

#[tokio::test]
async fn a_slow_trigger_reads_transient_and_is_not_killed() {
    let _guard = mockito_guard().await;
    let _old = user_mock("expired", 401);
    let tmp = tempfile::tempdir().unwrap();
    let glab = expired_slow_glab(tmp.path())
        .with_refresh_limits(Duration::from_millis(100), Duration::from_secs(30));

    assert_transient(&resolve(&glab, &api_root(), None).await);
    wait_for_line(tmp.path(), "end").await;
}

#[tokio::test]
async fn dropping_the_resolution_does_not_stop_the_trigger() {
    let _guard = mockito_guard().await;
    let _old = user_mock("expired", 401);
    let tmp = tempfile::tempdir().unwrap();
    let glab = expired_slow_glab(tmp.path());
    let api = api_root();

    let caller = tokio::spawn(async move { resolve(&glab, &api, None).await });
    wait_for_line(tmp.path(), "start").await;
    caller.abort();
    assert!(caller.await.is_err(), "the caller must have been cancelled");
    wait_for_line(tmp.path(), "end").await;
}

#[tokio::test]
async fn only_one_trigger_runs_at_a_time() {
    let _guard = mockito_guard().await;
    let _old = user_mock("expired", 401);
    let tmp = tempfile::tempdir().unwrap();
    set_token(tmp.path(), "expired");
    // The child runs until the test creates `release` (bounded, so a failing
    // test leaves no process behind).
    let api_user = "echo start >> \"$D/log\"\n\
        i=0\n\
        while [ ! -f \"$D/release\" ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done\n\
        echo end >> \"$D/log\"";
    let glab = Glab::new(fake_glab(tmp.path(), CONFIG_GET, api_user))
        .with_refresh_limits(Duration::from_millis(100), Duration::from_secs(60));
    let api = api_root();

    let (first, concurrent) = tokio::join!(resolve(&glab, &api, None), resolve(&glab, &api, None));
    assert_transient(&first);
    assert_transient(&concurrent);
    // The first caller gave up waiting; the child is still running.
    wait_for_line(tmp.path(), "start").await;
    assert_transient(&resolve(&glab, &api, None).await);
    std::fs::write(tmp.path().join("release"), "").unwrap();
    wait_for_line(tmp.path(), "end").await;
    assert_eq!(log_lines(tmp.path(), "start"), 1);
}

#[tokio::test]
async fn a_hung_trigger_is_killed_and_a_new_one_may_start() {
    let _guard = mockito_guard().await;
    let _old = user_mock("expired", 401);
    let tmp = tempfile::tempdir().unwrap();
    set_token(tmp.path(), "expired");
    // `exec` replaces the shell, so the kill reaches the sleep itself.
    let api_user = "echo $$ > \"$D/pid\"\necho start >> \"$D/log\"\nexec sleep 30";
    let glab = Glab::new(fake_glab(tmp.path(), CONFIG_GET, api_user))
        .with_refresh_limits(Duration::from_millis(50), Duration::from_millis(300));

    assert_transient(&resolve(&glab, &api_root(), None).await);
    wait_for_line(tmp.path(), "start").await;
    let first_pid = std::fs::read_to_string(tmp.path().join("pid")).unwrap();

    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_transient(&resolve(&glab, &api_root(), None).await);
        if log_lines(tmp.path(), "start") > 1 {
            break;
        }
    }
    assert!(log_lines(tmp.path(), "start") > 1, "no second trigger");
    let alive = std::process::Command::new("kill")
        .args(["-0", first_pid.trim()])
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap()
        .success();
    assert!(!alive, "the hung child must be gone");
}
