//! GitLab provider host-token credential semantics.
//!
//! A rejected configured host token (MR API 401) must surface as an auth
//! error (`Auth`), never as missing credentials — whichever host it was
//! configured for, gitlab.com included. Transient failures stay `Transient`,
//! and the public gitlab.com default-accounts path keeps `Unauthorized`
//! (plus account-cache eviction and re-probe).

use std::collections::HashMap;

use vst_scm::gitlab::GitlabProvider;
use vst_scm::provider::ScmProvider;
use vst_scm::{pr_error_message, AccountMergedOutcome, GitLabConfig, PollBatchOutcome, ScmRepo};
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

fn self_managed_repo() -> ScmRepo {
    ScmRepo {
        provider: ForgeProvider::Gitlab,
        host: "gitlab.corp.example".to_string(),
        owner: "acme".to_string(),
        name: "repo".to_string(),
    }
}

fn self_managed_config(api_root: &str) -> GitLabConfig {
    GitLabConfig {
        allowed_hosts: vec!["gitlab.corp.example".to_string()],
        api_base: Some(api_root.to_string()),
        host_tokens: HashMap::from([(
            "gitlab.corp.example".to_string(),
            "rejected-token".to_string(),
        )]),
        env_token: None,
    }
}

fn deadline() -> tokio::time::Instant {
    tokio::time::Instant::now() + std::time::Duration::from_secs(10)
}

#[tokio::test]
async fn rejected_self_managed_token_surfaces_auth_not_no_credentials() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .create();

    let provider = GitlabProvider::new(self_managed_config(&api_root));
    let outcome = provider
        .poll(vec![(self_managed_repo(), "feat-a".into())], deadline())
        .await;

    match outcome {
        PollBatchOutcome::Merged(merged) => {
            assert_eq!(
                merged.get(&self_managed_repo().query_key("feat-a")),
                Some(&AccountMergedOutcome::Auth),
                "rejected self-managed token must be Auth, not NoCredentials/Unauthorized"
            );
        }
        other => panic!("expected Merged, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn transient_self_managed_failure_stays_transient() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(503)
        .create();

    let provider = GitlabProvider::new(self_managed_config(&api_root));
    let outcome = provider
        .poll(vec![(self_managed_repo(), "feat-a".into())], deadline())
        .await;

    match outcome {
        PollBatchOutcome::Merged(merged) => {
            assert_eq!(
                merged.get(&self_managed_repo().query_key("feat-a")),
                Some(&AccountMergedOutcome::Transient)
            );
        }
        other => panic!("expected Merged, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn public_gitlab_com_401_stays_unauthorized() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _probe = mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", "Bearer glpat-good")
        .with_status(200)
        .with_body(r#"{"id":1,"username":"alice"}"#)
        .create();
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .create();

    let repo = ScmRepo {
        provider: ForgeProvider::Gitlab,
        host: "gitlab.com".to_string(),
        owner: "acme".to_string(),
        name: "repo".to_string(),
    };
    let config = GitLabConfig {
        api_base: Some(api_root),
        env_token: Some("glpat-good".to_string()),
        ..GitLabConfig::default()
    };
    let provider = GitlabProvider::new(config);
    let outcome = provider
        .poll(vec![(repo.clone(), "feat-a".into())], deadline())
        .await;

    match outcome {
        PollBatchOutcome::Merged(merged) => {
            assert_eq!(
                merged.get(&repo.query_key("feat-a")),
                Some(&AccountMergedOutcome::Unauthorized),
                "public gitlab.com 401 behavior must not change"
            );
        }
        other => panic!("expected Merged, got {other:?}"),
    }
    _mock.assert();
}

#[tokio::test]
async fn host_token_on_gitlab_com_401_surfaces_auth_without_probe() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    // The default-accounts probe must never run for a host-token lookup.
    let _probe = mockito::mock("GET", "/api/v4/user")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_body(r#"{"id":1,"username":"alice"}"#)
        .expect(0)
        .create();
    // The configured host token — not the env token — authenticates the MR call.
    let _mock = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_header("Authorization", "Bearer gitlab-com-host-token")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .expect(1)
        .create();

    let repo = ScmRepo {
        provider: ForgeProvider::Gitlab,
        host: "gitlab.com".to_string(),
        owner: "acme".to_string(),
        name: "repo".to_string(),
    };
    let config = GitLabConfig {
        api_base: Some(api_root),
        host_tokens: HashMap::from([(
            "gitlab.com".to_string(),
            "gitlab-com-host-token".to_string(),
        )]),
        env_token: Some("glpat-good".to_string()),
        ..GitLabConfig::default()
    };
    let provider = GitlabProvider::new(config);
    let outcome = provider
        .poll(vec![(repo.clone(), "feat-a".into())], deadline())
        .await;

    match outcome {
        PollBatchOutcome::Merged(merged) => {
            assert_eq!(
                merged.get(&repo.query_key("feat-a")),
                Some(&AccountMergedOutcome::Auth),
                "rejected gitlab.com host token must be Auth, not Unauthorized"
            );
        }
        other => panic!("expected Merged, got {other:?}"),
    }
    _mock.assert();
    _probe.assert();
}

#[tokio::test]
async fn mixed_public_and_self_managed_401s_stay_split_across_polls() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    // Public default-accounts probe: once per poll, because each public 401
    // evicts the cache and the next poll re-probes (eviction preserved).
    let _probe = mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", "Bearer glpat-good")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_body(r#"{"id":1,"username":"alice"}"#)
        .expect(2)
        .create();
    // Public MR call carries the env token and stays Unauthorized.
    let _public = mockito::mock("GET", "/api/v4/projects/acme%2Fpub/merge_requests")
        .match_header("Authorization", "Bearer glpat-good")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .expect(2)
        .create();
    // Self-managed MR call carries the host token and remaps to Auth.
    let _self_managed = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_header("Authorization", "Bearer rejected-token")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .expect(2)
        .create();

    let public_repo = ScmRepo {
        provider: ForgeProvider::Gitlab,
        host: "gitlab.com".to_string(),
        owner: "acme".to_string(),
        name: "pub".to_string(),
    };
    let config = GitLabConfig {
        allowed_hosts: vec!["gitlab.corp.example".to_string()],
        api_base: Some(api_root),
        host_tokens: HashMap::from([(
            "gitlab.corp.example".to_string(),
            "rejected-token".to_string(),
        )]),
        env_token: Some("glpat-good".to_string()),
    };
    let provider = GitlabProvider::new(config);

    for _ in 0..2 {
        let outcome = provider
            .poll(
                vec![
                    (public_repo.clone(), "feat-a".into()),
                    (self_managed_repo(), "feat-a".into()),
                ],
                deadline(),
            )
            .await;
        match outcome {
            PollBatchOutcome::Merged(merged) => {
                assert_eq!(
                    merged.get(&public_repo.query_key("feat-a")),
                    Some(&AccountMergedOutcome::Unauthorized),
                    "public 401 must stay Unauthorized"
                );
                assert_eq!(
                    merged.get(&self_managed_repo().query_key("feat-a")),
                    Some(&AccountMergedOutcome::Auth),
                    "self-managed 401 must remap to Auth"
                );
            }
            other => panic!("expected Merged, got {other:?}"),
        }
    }
    _probe.assert();
    _public.assert();
    _self_managed.assert();
}

#[tokio::test]
async fn auth_message_and_self_managed_401_leaves_public_cache_intact() {
    // Sequence: public success, self-managed 401, public success. The final
    // public poll must not re-probe: the self-managed 401 evicts nothing.
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());

    let _probe = mockito::mock("GET", "/api/v4/user")
        .match_header("Authorization", "Bearer glpat-good")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_body(r#"{"id":1,"username":"alice"}"#)
        .expect(1)
        .create();
    let _public = mockito::mock("GET", "/api/v4/projects/acme%2Fpub/merge_requests")
        .match_header("Authorization", "Bearer glpat-good")
        .match_query(mockito::Matcher::Any)
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body("[]")
        .expect(2)
        .create();
    let _self_managed = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_header("Authorization", "Bearer rejected-token")
        .match_query(mockito::Matcher::Any)
        .with_status(401)
        .expect(1)
        .create();

    let public_repo = ScmRepo {
        provider: ForgeProvider::Gitlab,
        host: "gitlab.com".to_string(),
        owner: "acme".to_string(),
        name: "pub".to_string(),
    };
    let config = GitLabConfig {
        allowed_hosts: vec!["gitlab.corp.example".to_string()],
        api_base: Some(api_root),
        host_tokens: HashMap::from([(
            "gitlab.corp.example".to_string(),
            "rejected-token".to_string(),
        )]),
        env_token: Some("glpat-good".to_string()),
    };
    let provider = GitlabProvider::new(config);

    let outcome = provider
        .poll(vec![(public_repo.clone(), "feat-a".into())], deadline())
        .await;
    assert!(
        matches!(outcome, PollBatchOutcome::Merged(_)),
        "public success first, got {outcome:?}"
    );

    let outcome = provider
        .poll(vec![(self_managed_repo(), "feat-a".into())], deadline())
        .await;
    match outcome {
        PollBatchOutcome::Merged(merged) => {
            let auth = merged
                .get(&self_managed_repo().query_key("feat-a"))
                .cloned()
                .expect("self-managed key present");
            assert_eq!(auth, AccountMergedOutcome::Auth);
            assert_eq!(
                pr_error_message(ForgeProvider::Gitlab, &auth),
                "GitLab token rejected or cannot access this repository"
            );
        }
        other => panic!("expected Merged, got {other:?}"),
    }

    let outcome = provider
        .poll(vec![(public_repo.clone(), "feat-a".into())], deadline())
        .await;
    assert!(
        matches!(outcome, PollBatchOutcome::Merged(_)),
        "public success after self-managed 401, got {outcome:?}"
    );

    _probe.assert();
    _public.assert();
    _self_managed.assert();
}

#[tokio::test]
#[cfg(unix)]
async fn a_cached_glab_token_that_stops_working_is_replaced_within_the_poll() {
    use std::os::unix::fs::PermissionsExt;
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let mr_path = "/api/v4/projects/acme%2Frepo/merge_requests";
    let user = |token: &str, status: usize| {
        mockito::mock("GET", "/api/v4/user")
            .match_header("Authorization", format!("Bearer {token}").as_str())
            .with_status(status)
            .create()
    };
    let mrs = |token: &str, status: usize| {
        mockito::mock("GET", mr_path)
            .match_query(mockito::Matcher::Any)
            .match_header("Authorization", format!("Bearer {token}").as_str())
            .with_status(status)
            .with_body("[]")
            .create()
    };

    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("token"), "stale\n").unwrap();
    let glab = tmp.path().join("glab");
    std::fs::write(
        &glab,
        format!(
            "#!/bin/sh\nD='{d}'\n\
             if [ \"$1 $2\" = \"config get\" ]; then cat \"$D/token\"; exit 0; fi\n\
             if [ \"$1 $2\" = \"api user\" ]; then echo fresh > \"$D/token\"; echo ran >> \"$D/log\"; exit 0; fi\n\
             exit 2\n",
            d = tmp.path().display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&glab, std::fs::Permissions::from_mode(0o755)).unwrap();

    let config = GitLabConfig {
        api_base: Some(api_root),
        ..GitLabConfig::default()
    };
    let repo = ScmRepo {
        host: "gitlab.com".to_string(),
        ..self_managed_repo()
    };
    let provider = GitlabProvider::new(config).with_glab_path(glab);
    let poll = || async {
        match provider
            .poll(vec![(repo.clone(), "feat-a".into())], deadline())
            .await
        {
            PollBatchOutcome::Merged(merged) => merged.get(&repo.query_key("feat-a")).cloned(),
            other => panic!("expected Merged, got {other:?}"),
        }
    };

    {
        let _user = user("stale", 200);
        let _mrs = mrs("stale", 200);
        let mut outcome = poll().await;
        // A freshly written stub can be "Text file busy" for a moment.
        for _ in 0..40 {
            if outcome != Some(AccountMergedOutcome::Transient) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            outcome = poll().await;
        }
        assert_eq!(outcome, Some(AccountMergedOutcome::NoPr));
    }
    mockito::reset();
    let _user_old = user("stale", 401);
    let _mrs_old = mrs("stale", 401);
    let _user_new = user("fresh", 200);
    let _mrs_new = mrs("fresh", 200);

    assert_eq!(poll().await, Some(AccountMergedOutcome::NoPr));
    let log = std::fs::read_to_string(tmp.path().join("log")).unwrap();
    assert_eq!(log.lines().count(), 1, "{log}");
}

/// A refused env token with no `glab` is an auth error, and is probed once:
/// re-probing on every lookup gets the machine rate-limited.
#[tokio::test]
async fn a_rejected_env_token_is_reported_as_auth_and_probed_once() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let probe = mockito::mock("GET", "/api/v4/user")
        .with_status(401)
        .expect(1)
        .create();
    let repo = ScmRepo {
        host: "gitlab.com".to_string(),
        ..self_managed_repo()
    };
    let config = GitLabConfig {
        api_base: Some(api_root),
        env_token: Some("glpat-bad".to_string()),
        ..GitLabConfig::default()
    };
    let provider = GitlabProvider::new(config).with_glab_path("/nonexistent/glab");

    for _ in 0..3 {
        // A user click clears cached failures; the env token stays refused.
        provider.invalidate_if_no_credentials();
        let outcome = provider
            .poll(vec![(repo.clone(), "feat-a".into())], deadline())
            .await;
        match outcome {
            PollBatchOutcome::Merged(merged) => assert_eq!(
                merged.get(&repo.query_key("feat-a")),
                Some(&AccountMergedOutcome::Auth)
            ),
            other => panic!("expected Merged, got {other:?}"),
        }
    }
    probe.assert();
}

/// A rejected env token stays rejected until a probe succeeds, even when the
/// re-probe is throttled. The clock is only paused to jump; probes run on the
/// real clock.
#[tokio::test]
async fn a_rejected_env_token_stays_rejected_until_a_probe_succeeds() {
    let _guard = mockito_guard().await;
    let api_root = format!("{}/api/v4", mockito::server_url());
    let repo = ScmRepo {
        host: "gitlab.com".to_string(),
        ..self_managed_repo()
    };
    let config = GitLabConfig {
        api_base: Some(api_root),
        env_token: Some("glpat-bad".to_string()),
        ..GitLabConfig::default()
    };
    let provider = GitlabProvider::new(config).with_glab_path("/nonexistent/glab");
    let poll = || async {
        match provider
            .poll(vec![(repo.clone(), "feat-a".into())], deadline())
            .await
        {
            PollBatchOutcome::Merged(merged) => merged.get(&repo.query_key("feat-a")).cloned(),
            other => panic!("expected Merged, got {other:?}"),
        }
    };
    let jump = || async {
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(601)).await;
        tokio::time::resume();
    };
    let user = |status: usize| {
        mockito::mock("GET", "/api/v4/user")
            .with_status(status)
            .expect(1)
            .create()
    };

    let rejected = user(401);
    assert_eq!(poll().await, Some(AccountMergedOutcome::Auth));
    rejected.assert();
    drop(rejected);

    jump().await;
    let throttled = user(429);
    assert_eq!(poll().await, Some(AccountMergedOutcome::Auth));
    throttled.assert();
    drop(throttled);

    jump().await;
    let valid = user(200);
    let _mrs = mockito::mock("GET", "/api/v4/projects/acme%2Frepo/merge_requests")
        .match_query(mockito::Matcher::Any)
        .match_header("Authorization", "Bearer glpat-bad")
        .with_status(200)
        .with_body("[]")
        .create();
    assert_eq!(poll().await, Some(AccountMergedOutcome::NoPr));
    valid.assert();
    drop(valid);

    // The memo is cleared: a throttled probe is transient again.
    jump().await;
    let _throttled = user(429);
    assert_eq!(poll().await, Some(AccountMergedOutcome::Transient));
}
