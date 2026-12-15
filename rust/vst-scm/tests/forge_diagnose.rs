//! `ScmProvider::diagnose` for both forges and `Multi::diagnose_all`.
//!
//! `gh`/`glab` are stub scripts or missing paths, the GitLab API is mockito
//! and nothing reads or writes process env.

#![cfg(unix)]

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use vst_scm::github::auth::AccountsOutcome;
use vst_scm::gitlab::GitlabProvider;
use vst_scm::provider::{BoxFuture, ScmProvider};
use vst_scm::remote::{RemoteClass, ResolvedRemote, ScmRepo};
use vst_scm::{
    AccountMergedOutcome, ForgeAccount, ForgeDiagnosis, GitLabConfig, GithubProvider, Merged,
    Multi, PollBatchOutcome, ToolCheck,
};
use vst_types::ForgeProvider;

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

fn user_mock(token: &str, status: usize) -> mockito::Mock {
    mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", format!("Bearer {token}").as_str())
        .with_status(status)
        .create()
}

fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// Diagnose, retrying while a freshly written stub is "Text file busy" (Linux):
/// that shows as a missing CLI or a busy transient.
async fn diagnose(provider: &dyn ScmProvider, cli_exists: bool) -> ForgeDiagnosis {
    let mut found = provider.diagnose().await;
    for _ in 0..40 {
        let busy = found.auth.message.contains("busy")
            || (cli_exists && found.cli.message.contains("not installed"));
        if !busy {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
        found = provider.diagnose().await;
    }
    found
}

fn deadline() -> tokio::time::Instant {
    tokio::time::Instant::now() + Duration::from_secs(10)
}

fn check(ok: bool, message: &str) -> ToolCheck {
    ToolCheck {
        ok,
        message: message.into(),
    }
}

// ---- GitHub -------------------------------------------------------------

fn gh_accounts(login: &str) -> AccountsOutcome {
    AccountsOutcome::Accounts(vec![ForgeAccount {
        login: login.into(),
        token: Some("tok".into()),
    }])
}

fn env_account() -> AccountsOutcome {
    gh_accounts("env:GITHUB_TOKEN")
}

/// Diagnose GitHub with `gh --version` reporting `version` (`None` = no `gh`)
/// and the resolver returning `outcome`.
async fn github(version: Option<&str>, outcome: AccountsOutcome) -> ForgeDiagnosis {
    let tmp = tempfile::tempdir().unwrap();
    let gh = match version {
        Some(version) => script(
            tmp.path(),
            "gh",
            &format!("echo 'gh version {version} (2024-11-14)'"),
        ),
        None => tmp.path().join("missing-gh"),
    };
    let provider = GithubProvider::new("http://127.0.0.1:1")
        .with_gh_path(gh)
        .with_account_source(Arc::new(move || {
            let outcome = outcome.clone();
            Box::pin(async move { outcome })
        }));
    diagnose(&provider, version.is_some()).await
}

#[tokio::test]
async fn gh_version_check() {
    let ok = github(Some("2.62.0"), AccountsOutcome::NoCredentials).await;
    assert_eq!(ok.cli, check(true, "gh 2.62"));
    let old = github(Some("2.39.1"), AccountsOutcome::NoCredentials).await;
    assert_eq!(old.cli, check(false, "gh 2.39 found, requires 2.40+"));
    let missing = github(None, AccountsOutcome::NoCredentials).await;
    assert_eq!(
        missing.cli,
        check(false, "gh CLI not installed (requires 2.40+)")
    );
}

#[tokio::test]
async fn github_env_token_alone_is_ok_whatever_the_cli_says() {
    for version in [Some("2.62.0"), Some("2.39.1"), None] {
        let found = github(version, env_account()).await;
        assert_eq!(
            found.auth,
            check(true, "PR status active via GITHUB_TOKEN env var"),
            "{version:?}"
        );
    }
}

#[tokio::test]
async fn github_auth_rows() {
    let failed_cli = github(None, gh_accounts("alice")).await;
    assert_eq!(
        failed_cli.auth,
        check(false, "requires gh CLI (see github-cli check)")
    );
    let logged_in = github(Some("2.62.0"), gh_accounts("alice")).await;
    assert_eq!(logged_in.auth, check(true, "Logged in as alice"));
    let signed_out = github(Some("2.62.0"), AccountsOutcome::NoCredentials).await;
    assert_eq!(
        signed_out.auth,
        check(false, "Not logged in — run gh auth login")
    );
    let transient = github(
        Some("2.62.0"),
        AccountsOutcome::Transient("gh timed out".into()),
    )
    .await;
    assert_eq!(
        transient.auth,
        check(false, "gh auth check failed: gh timed out")
    );
}

#[tokio::test]
async fn after_a_github_diagnose_a_poll_resolves_no_credentials_again() {
    let tmp = tempfile::tempdir().unwrap();
    let gh = script(tmp.path(), "gh", "echo 'gh version 2.62.0'");
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let provider = GithubProvider::new("http://127.0.0.1:1")
        .with_gh_path(gh)
        .with_account_source(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { gh_accounts("alice") })
        }))
        .with_fetcher(Arc::new(|_, _| Box::pin(async { Merged::new() })));

    assert!(provider.diagnose().await.auth.ok);
    let repo = ScmRepo {
        provider: ForgeProvider::Github,
        host: "github.com".into(),
        owner: "acme".into(),
        name: "repo".into(),
    };
    let _ = provider.poll(vec![(repo, "main".into())], deadline()).await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

// ---- GitLab -------------------------------------------------------------

/// A `glab` signed in with `token` (empty = signed out).
fn fake_glab(dir: &Path, token: &str) -> PathBuf {
    script(
        dir,
        "glab",
        &format!(
            "if [ \"$1\" = --version ]; then echo 'glab 1.50.0'\n\
             elif [ \"$1 $2\" = \"config get\" ]; then echo '{token}'\n\
             fi\nexit 0"
        ),
    )
}

fn gitlab_config(env_token: Option<&str>, host_token: Option<&str>) -> GitLabConfig {
    GitLabConfig {
        api_base: Some(api_root()),
        env_token: env_token.map(Into::into),
        host_tokens: host_token
            .map(|token| HashMap::from([("gitlab.com".to_string(), token.to_string())]))
            .unwrap_or_default(),
        ..GitLabConfig::default()
    }
}

/// Diagnose GitLab with a `glab` holding `stored` (`None` = no `glab`).
async fn gitlab(config: GitLabConfig, stored: Option<&str>) -> ForgeDiagnosis {
    let tmp = tempfile::tempdir().unwrap();
    let glab = match stored {
        Some(token) => fake_glab(tmp.path(), token),
        None => tmp.path().join("missing-glab"),
    };
    let provider = GitlabProvider::new(config).with_glab_path(glab);
    diagnose(&provider, stored.is_some()).await
}

#[tokio::test]
async fn gitlab_cli_check() {
    let _guard = mockito_guard().await;
    let _ok = user_mock("glpat-glab", 200);
    let found = gitlab(gitlab_config(None, None), Some("glpat-glab")).await;
    assert_eq!(found.cli, check(true, "glab 1.50.0"));
    let missing = gitlab(gitlab_config(None, None), None).await;
    assert_eq!(missing.cli, check(false, "glab CLI not installed"));
    assert_eq!(
        missing.auth,
        check(false, "Not logged in — run glab auth login")
    );
}

#[tokio::test]
async fn gitlab_env_validated_is_ok() {
    let _guard = mockito_guard().await;
    let _env = user_mock("glpat-good", 200);
    let found = gitlab(gitlab_config(Some("glpat-good"), None), None).await;
    assert_eq!(
        found.auth,
        check(true, "GitLab credentials configured (env)")
    );
}

#[tokio::test]
async fn gitlab_falls_back_to_glab_when_env_rejected() {
    let _guard = mockito_guard().await;
    let env = user_mock("stale", 401).expect(1);
    let _stored = user_mock("glpat-glab", 200);
    let found = gitlab(gitlab_config(Some("stale"), None), Some("glpat-glab")).await;
    assert_eq!(
        found.auth,
        check(true, "GitLab credentials configured (glab)")
    );
    env.assert();
}

#[tokio::test]
async fn gitlab_rejected_host_token_fails_whatever_else_is_signed_in() {
    let _guard = mockito_guard().await;
    let _bad = user_mock("glpat-bad", 401);
    let found = gitlab(gitlab_config(None, Some("glpat-bad")), Some("glpat-glab")).await;
    assert_eq!(
        found.auth,
        check(
            false,
            "VST_GITLAB_HOST_TOKENS: the token for gitlab.com was rejected"
        )
    );
}

#[tokio::test]
async fn gitlab_host_tokens_only_is_ok() {
    let _guard = mockito_guard().await;
    let _ok = user_mock("glpat-host", 200);
    let found = gitlab(gitlab_config(None, Some("glpat-host")), None).await;
    assert_eq!(
        found.auth,
        check(true, "MR status active via VST_GITLAB_HOST_TOKENS")
    );
}

#[tokio::test]
async fn gitlab_rejected_env_and_signed_out_says_rejected() {
    let _guard = mockito_guard().await;
    let _bad = user_mock("glpat-bad", 401);
    let found = gitlab(gitlab_config(Some("glpat-bad"), None), Some("")).await;
    assert!(!found.auth.ok);
    assert!(
        found.auth.message.contains("was rejected"),
        "{}",
        found.auth.message
    );
}

#[tokio::test]
async fn gitlab_transient_never_says_not_logged_in() {
    let _guard = mockito_guard().await;
    let _busy = user_mock("tok", 503);
    let found = gitlab(gitlab_config(Some("tok"), None), None).await;
    assert!(!found.auth.ok);
    assert!(
        found.auth.message.starts_with("glab auth check failed"),
        "{}",
        found.auth.message
    );
}

#[tokio::test]
async fn a_rejected_env_token_found_by_diagnose_is_not_probed_again_by_the_poll() {
    let _guard = mockito_guard().await;
    let probe = mockito::mock("GET", "/api/v4/user")
        .with_status(401)
        .expect(1)
        .create();
    let provider = GitlabProvider::new(gitlab_config(Some("glpat-bad"), None))
        .with_glab_path("/nonexistent/glab");

    assert!(provider.diagnose().await.auth.message.contains("rejected"));
    // Drops the cached `Rejected`, so only the memo can prevent a probe.
    provider.invalidate_if_no_credentials();
    let repo = ScmRepo {
        provider: ForgeProvider::Gitlab,
        host: "gitlab.com".into(),
        owner: "acme".into(),
        name: "repo".into(),
    };
    match provider
        .poll(vec![(repo.clone(), "main".into())], deadline())
        .await
    {
        PollBatchOutcome::Merged(merged) => assert_eq!(
            merged.get(&repo.query_key("main")),
            Some(&AccountMergedOutcome::Auth)
        ),
        other => panic!("expected Merged, got {other:?}"),
    }
    probe.assert();
}

#[tokio::test]
async fn after_a_gitlab_diagnose_a_poll_resolves_no_credentials_again() {
    let _guard = mockito_guard().await;
    let _ok = user_mock("glpat-glab", 200);
    let _mrs = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_body("[]")
        .create();
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("log");
    let glab = script(
        tmp.path(),
        "glab",
        &format!(
            "if [ \"$1 $2\" = \"config get\" ]; then echo read >> '{}'; echo glpat-glab; fi\nexit 0",
            log.display()
        ),
    );
    let provider = GitlabProvider::new(gitlab_config(None, None)).with_glab_path(glab);
    assert!(diagnose(&provider, true).await.auth.ok);
    let reads = || std::fs::read_to_string(&log).unwrap().lines().count();
    let after_diagnose = reads();

    let repo = ScmRepo {
        provider: ForgeProvider::Gitlab,
        host: "gitlab.com".into(),
        owner: "acme".into(),
        name: "repo".into(),
    };
    let _ = provider.poll(vec![(repo, "main".into())], deadline()).await;
    assert_eq!(reads(), after_diagnose);
}

// ---- registry -----------------------------------------------------------

/// A forge whose diagnosis waits for `gate`, then opens `opens`.
struct Fake {
    kind: ForgeProvider,
    gate: Option<Arc<tokio::sync::Notify>>,
    opens: Option<Arc<tokio::sync::Notify>>,
    panics: bool,
}

impl ScmProvider for Fake {
    fn kind(&self) -> ForgeProvider {
        self.kind
    }

    fn classify(&self, _remote: &ResolvedRemote) -> RemoteClass {
        RemoteClass::Unknown
    }

    fn poll(
        &self,
        _queries: Vec<(ScmRepo, String)>,
        _deadline: tokio::time::Instant,
    ) -> BoxFuture<'_, PollBatchOutcome> {
        Box::pin(async { PollBatchOutcome::NoCredentials })
    }

    fn invalidate_if_no_credentials(&self) {}

    fn diagnose(&self) -> BoxFuture<'_, ForgeDiagnosis> {
        Box::pin(async {
            if let Some(gate) = &self.gate {
                gate.notified().await;
            }
            if let Some(opens) = &self.opens {
                opens.notify_one();
            }
            assert!(!self.panics, "boom");
            ForgeDiagnosis {
                cli: check(true, self.kind.as_str()),
                auth: check(true, self.kind.as_str()),
            }
        })
    }
}

#[tokio::test]
async fn diagnose_all_runs_concurrently_and_keeps_registry_order() {
    // The first provider finishes only after the second has run.
    let gate = Arc::new(tokio::sync::Notify::new());
    let scm = Multi::with_providers(vec![
        Arc::new(Fake {
            kind: ForgeProvider::Github,
            gate: Some(gate.clone()),
            opens: None,
            panics: false,
        }),
        Arc::new(Fake {
            kind: ForgeProvider::Gitlab,
            gate: None,
            opens: Some(gate),
            panics: false,
        }),
    ]);
    let found = tokio::time::timeout(Duration::from_secs(5), scm.diagnose_all())
        .await
        .expect("providers must run concurrently");
    let kinds: Vec<_> = found.iter().map(|(kind, _)| *kind).collect();
    assert_eq!(kinds, ForgeProvider::ALL);
    assert_eq!(found[0].1.cli, check(true, "github"));
}

#[tokio::test]
async fn a_panicked_provider_yields_failed_rows() {
    let scm = Multi::with_providers(vec![Arc::new(Fake {
        kind: ForgeProvider::Gitlab,
        gate: None,
        opens: None,
        panics: true,
    })]);
    let found = scm.diagnose_all().await;
    assert_eq!(found.len(), 1);
    assert!(!found[0].1.cli.ok && !found[0].1.auth.ok);
}
