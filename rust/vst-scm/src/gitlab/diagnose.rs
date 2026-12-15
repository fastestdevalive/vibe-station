//! `vst doctor`'s two GitLab rows: the `glab` CLI and the sign-in.

use std::path::Path;
use std::time::Duration;

use super::auth::{AccountsOutcome, GLAB_REFRESH_WAIT, GLAB_TIMEOUT};
use super::probe::{probe_gitlab_token, ProbeOutcome, PROBE_TIMEOUT};
use super::remote;
use crate::cli;
use crate::config::GitLabConfig;
use crate::provider::ToolCheck;

/// Budget for the doctor's credential resolution: the env probe, a read and
/// probe before and after a refresh, the wait for that refresh, and a second
/// of slack so an inner timeout reports first.
pub(super) const RESOLVE_BUDGET: Duration = Duration::from_secs(
    PROBE_TIMEOUT.as_secs()
        + 2 * (GLAB_TIMEOUT.as_secs() + PROBE_TIMEOUT.as_secs())
        + GLAB_REFRESH_WAIT.as_secs()
        + 1,
);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);

fn pass(message: impl Into<String>) -> ToolCheck {
    ToolCheck {
        ok: true,
        message: message.into(),
    }
}

fn fail(message: impl Into<String>) -> ToolCheck {
    ToolCheck {
        ok: false,
        message: message.into(),
    }
}

/// Check that `glab` is installed.
pub(super) async fn check_cli(glab_path: &Path) -> ToolCheck {
    let mut cmd = tokio::process::Command::new(glab_path);
    cmd.arg("--version");
    match cli::run(cmd, "glab --version", VERSION_TIMEOUT).await {
        Ok(output) if output.status.success() => pass(
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .next()
                .unwrap_or("glab")
                .trim(),
        ),
        _ => fail("glab CLI not installed"),
    }
}

/// The configured host tokens worth validating: only hosts we would actually
/// classify (a typo'd host absent from the allowlist is never sent anywhere).
fn allowed_host_tokens(config: &GitLabConfig) -> impl Iterator<Item = (&String, &String)> {
    config
        .host_tokens
        .iter()
        .filter(|(host, _)| remote::is_host_allowed(host, config))
}

/// A host token overrides every other credential for its host, so a rejected
/// one is a failure whatever else is signed in.
pub(super) async fn rejected_host_token(config: &GitLabConfig) -> Option<ToolCheck> {
    for (host, token) in allowed_host_tokens(config) {
        let base = config.api_base_for_host(host);
        if probe_gitlab_token(&base, token).await == ProbeOutcome::Rejected {
            return Some(fail(format!(
                "VST_GITLAB_HOST_TOKENS: the token for {host} was rejected"
            )));
        }
    }
    None
}

/// The sign-in row once no host token was rejected.
pub(super) fn auth_check(config: &GitLabConfig, outcome: &AccountsOutcome) -> ToolCheck {
    let has_host_tokens = allowed_host_tokens(config).next().is_some();
    if has_host_tokens && !matches!(outcome, AccountsOutcome::Accounts(_)) {
        // Self-managed hosts authenticate with VST_GITLAB_HOST_TOKENS,
        // which the default (gitlab.com) credential chain never sees.
        return pass("MR status active via VST_GITLAB_HOST_TOKENS");
    }
    outcome_check(outcome)
}

fn outcome_check(outcome: &AccountsOutcome) -> ToolCheck {
    let not_logged_in = || fail("Not logged in — run glab auth login");
    match outcome {
        AccountsOutcome::Rejected => {
            fail("GITLAB_TOKEN / VST_GITLAB_TOKEN was rejected, and glab is not signed in")
        }
        AccountsOutcome::Accounts(accounts) => {
            if !accounts.iter().any(|a| a.token.is_some()) {
                return not_logged_in();
            }
            let logins: Vec<&str> = accounts.iter().map(|a| a.login.as_str()).collect();
            pass(format!(
                "GitLab credentials configured ({})",
                logins.join(", ")
            ))
        }
        AccountsOutcome::NoCredentials => not_logged_in(),
        AccountsOutcome::Transient(message) => fail(format!("glab auth check failed: {message}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ForgeAccount;

    fn accounts(token: Option<&str>) -> AccountsOutcome {
        AccountsOutcome::Accounts(vec![ForgeAccount {
            login: "glab".into(),
            token: token.map(Into::into),
        }])
    }

    #[test]
    fn configured_account_is_ok() {
        let check = outcome_check(&accounts(Some("tok")));
        assert_eq!(check, pass("GitLab credentials configured (glab)"));
    }

    #[test]
    fn no_credentials_and_tokenless_accounts_are_not_logged_in() {
        for outcome in [AccountsOutcome::NoCredentials, accounts(None)] {
            let check = outcome_check(&outcome);
            assert!(!check.ok);
            assert!(check.message.contains("Not logged in"), "{}", check.message);
        }
    }

    #[test]
    fn transient_is_not_not_logged_in() {
        let check = outcome_check(&AccountsOutcome::Transient("glab timed out".into()));
        assert!(!check.ok);
        assert!(check.message.contains("timed out"), "{}", check.message);
        assert!(
            !check.message.contains("Not logged in"),
            "{}",
            check.message
        );
    }

    #[test]
    fn the_budget_is_the_sum_of_its_steps() {
        assert_eq!(RESOLVE_BUDGET, Duration::from_secs(30));
    }
}
