//! GitLab credential resolution — `VST_GITLAB_TOKEN` → `GITLAB_TOKEN` → glab.
//!
//! Env tokens are validated with `GET /user` before use; rejected tokens fall through to glab.
//! `glab` is read with `config get token` (local, offline). Only when the API
//! refuses that token is `glab api user` run, so glab refreshes it; its output
//! is discarded. No `glab` text is parsed.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::process::Command;

use super::probe::{probe_gitlab_token, ProbeOutcome};
use crate::cli::{self, CliFailure};
use crate::credentials::{CachedOutcome, CredentialCache, ForgeAccount};

/// Account login for a token taken from the environment (or a host token).
pub(super) const ENV_LOGIN: &str = "env";
/// Account login for the token `glab` holds.
pub(super) const GLAB_LOGIN: &str = "glab";

/// Bound on `glab config get`.
pub const GLAB_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a caller waits for a `glab` token refresh.
pub const GLAB_REFRESH_WAIT: Duration = Duration::from_secs(10);
/// A refresh child still running after this long is hung, and is killed.
pub const GLAB_REFRESH_GIVE_UP: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq)]
pub enum AccountsOutcome {
    Accounts(Vec<ForgeAccount>),
    NoCredentials,
    /// The env token was refused and `glab` offers no other.
    Rejected,
    Transient(String),
}

/// What resolving the default accounts found.
pub struct Resolution {
    pub outcome: AccountsOutcome,
    /// This probe refused the env token; the caller should not probe it again soon.
    pub env_rejected: bool,
}

pub fn env_token() -> Option<String> {
    std::env::var("VST_GITLAB_TOKEN")
        .ok()
        .filter(|t| !t.trim().is_empty())
        .or_else(|| {
            std::env::var("GITLAB_TOKEN")
                .ok()
                .filter(|t| !t.trim().is_empty())
        })
        .map(|t| t.trim().to_string())
}

/// What one refresh trigger did. The child's exit status is deliberately not
/// used: only a re-read tells whether the token changed.
#[derive(Debug)]
enum Refresh {
    Finished,
    InProgress,
    Failed(String),
}

/// The `glab` binary. One per provider; shared by the poller, the `/pr` route
/// and doctor, so at most one refresh child runs at a time.
#[derive(Debug)]
pub struct Glab {
    path: PathBuf,
    refreshing: Arc<tokio::sync::Mutex<()>>,
    wait: Duration,
    give_up: Duration,
}

impl Glab {
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            refreshing: Arc::default(),
            wait: GLAB_REFRESH_WAIT,
            give_up: GLAB_REFRESH_GIVE_UP,
        }
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    /// Shorter refresh bounds (tests).
    #[doc(hidden)]
    #[must_use]
    pub fn with_refresh_limits(mut self, wait: Duration, give_up: Duration) -> Self {
        self.wait = wait;
        self.give_up = give_up;
        self
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(&self.path);
        cmd.args(args)
            .stdin(Stdio::null())
            // The fallback must not inherit the very env token that failed its
            // probe (or any forge token) into the glab child.
            .env_remove("VST_GITLAB_TOKEN")
            .env_remove("GITLAB_TOKEN")
            .env_remove("GITLAB_ACCESS_TOKEN")
            .env_remove("OAUTH_TOKEN")
            // Usage reporting and update checks are network calls that can
            // stall a background lookup.
            .env("GLAB_SEND_TELEMETRY", "false")
            .env("GLAB_CHECK_UPDATE", "false")
            .env("NO_COLOR", "1");
        cmd
    }

    /// `Ok(None)` = signed out (clean exit with empty output, or `glab` not
    /// installed). `Err` = could not tell. The output is never put in an error.
    async fn stored_token(&self) -> Result<Option<String>, String> {
        const LABEL: &str = "glab config get token";
        let cmd = self.command(&["config", "get", "token", "--host", "gitlab.com"]);
        let output = match cli::run(cmd, LABEL, GLAB_TIMEOUT).await {
            Ok(output) => output,
            Err(CliFailure::NotFound) => return Ok(None),
            Err(CliFailure::Failed(message)) => return Err(message),
        };
        if !output.status.success() {
            return Err(format!("`{LABEL}` failed: {}", output.status));
        }
        let unrecognized = || format!("unrecognized `{LABEL}` output");
        let token = std::str::from_utf8(&output.stdout)
            .map_err(|_| unrecognized())?
            .trim();
        if token.is_empty() {
            return Ok(None);
        }
        if token.chars().any(char::is_whitespace) {
            return Err(unrecognized());
        }
        Ok(Some(token.to_string()))
    }

    /// Run `glab api user` so `glab` refreshes and saves an expired OAuth
    /// token. The child is deliberately not kill-on-drop: the refresh spends a
    /// single-use refresh token before writing, so killing it in between signs
    /// the user out. Only a child hung past `give_up` is killed.
    async fn trigger_refresh(&self) -> Refresh {
        let Ok(guard) = Arc::clone(&self.refreshing).try_lock_owned() else {
            return Refresh::InProgress;
        };
        let mut cmd = self.command(&["api", "user", "--hostname", "gitlab.com"]);
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => return Refresh::Failed(err.to_string()),
        };
        let give_up = self.give_up;
        let task = tokio::spawn(async move {
            // Released only when the child is gone.
            let _guard = guard;
            if tokio::time::timeout(give_up, child.wait()).await.is_err() {
                tracing::warn!("`glab api user` is hung; killing it");
                // Both only fail when the child has already exited.
                let _ = child.start_kill();
                let _ = child.wait().await;
            }
        });
        // Dropping the handle on timeout (or caller cancellation) detaches the
        // task; it never cancels the child.
        match tokio::time::timeout(self.wait, task).await {
            Ok(_) => Refresh::Finished,
            Err(_) => Refresh::InProgress,
        }
    }
}

/// Resolve GitLab.com credentials from the injected env token, then `glab`,
/// also reporting whether the env token was refused.
/// `known_rejected` says it was refused before (however long ago): only a
/// successful probe clears that, so a failed probe does not.
pub async fn resolve_default_accounts(
    glab: &Glab,
    api_base: &str,
    env_token: Option<&str>,
    known_rejected: bool,
) -> Resolution {
    let mut env_rejected = false;
    if let Some(token) = env_token {
        match probe_gitlab_token(api_base, token).await {
            ProbeOutcome::Valid => {
                let outcome = AccountsOutcome::Accounts(vec![ForgeAccount {
                    login: ENV_LOGIN.to_string(),
                    token: Some(token.to_string()),
                }]);
                return Resolution {
                    outcome,
                    env_rejected: false,
                };
            }
            ProbeOutcome::Rejected => {
                env_rejected = true;
                tracing::warn!(
                    "VST_GITLAB_TOKEN/GITLAB_TOKEN rejected by GitLab API; falling back to glab"
                );
            }
            ProbeOutcome::Transient if known_rejected => env_rejected = true,
            // A transient probe must not become no_credentials via a
            // signed-out glab: surface Transient so callers keep last-known.
            ProbeOutcome::Transient => {
                let outcome = AccountsOutcome::Transient(
                    "GitLab env token probe failed transiently".to_string(),
                );
                return Resolution {
                    outcome,
                    env_rejected: false,
                };
            }
        }
    }

    // "Nothing to use" means "rejected" when a token was refused, now or on
    // the earlier probe that made the caller skip it.
    let refused = env_rejected || (env_token.is_none() && known_rejected);
    let outcome = match glab_account(glab, api_base).await {
        AccountsOutcome::NoCredentials if refused => AccountsOutcome::Rejected,
        other => other,
    };
    Resolution {
        outcome,
        env_rejected,
    }
}

fn glab_accounts(token: String) -> AccountsOutcome {
    AccountsOutcome::Accounts(vec![ForgeAccount {
        login: GLAB_LOGIN.to_string(),
        token: Some(token),
    }])
}

/// The account `glab` offers for gitlab.com, refreshed once if the API
/// refuses the stored token (an OAuth access token expires after two hours).
/// A probe failing for any other reason does not condemn a token.
async fn glab_account(glab: &Glab, api_base: &str) -> AccountsOutcome {
    let stored = match glab.stored_token().await {
        Ok(Some(token)) => token,
        Ok(None) => return AccountsOutcome::NoCredentials,
        Err(message) => return AccountsOutcome::Transient(message),
    };
    if probe_gitlab_token(api_base, &stored).await != ProbeOutcome::Rejected {
        return glab_accounts(stored);
    }
    match glab.trigger_refresh().await {
        Refresh::Finished => {}
        Refresh::InProgress => {
            return AccountsOutcome::Transient("`glab` token refresh still running".to_string())
        }
        Refresh::Failed(message) => return AccountsOutcome::Transient(message),
    }
    match glab.stored_token().await {
        Err(message) => AccountsOutcome::Transient(message),
        Ok(None) => AccountsOutcome::NoCredentials,
        Ok(Some(fresh)) if fresh == stored => AccountsOutcome::NoCredentials,
        Ok(Some(fresh)) => {
            if probe_gitlab_token(api_base, &fresh).await == ProbeOutcome::Rejected {
                AccountsOutcome::NoCredentials
            } else {
                glab_accounts(fresh)
            }
        }
    }
}

pub type AccountCache = CredentialCache<AccountsOutcome>;

impl CachedOutcome for AccountsOutcome {
    fn cacheable(&self) -> bool {
        !matches!(self, Self::Transient(_))
    }

    fn is_missing(&self) -> bool {
        matches!(self, Self::NoCredentials | Self::Rejected)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::Instant;

    #[test]
    fn glab_children_get_no_token_env_and_no_background_calls() {
        let cmd = Glab::new("glab").command(&["config", "get"]);
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_os_string()),
                )
            })
            .collect();
        for name in [
            "VST_GITLAB_TOKEN",
            "GITLAB_TOKEN",
            "GITLAB_ACCESS_TOKEN",
            "OAUTH_TOKEN",
        ] {
            assert_eq!(envs.get(name), Some(&None), "{name} must be removed");
        }
        for (name, value) in [
            ("GLAB_SEND_TELEMETRY", "false"),
            ("GLAB_CHECK_UPDATE", "false"),
            ("NO_COLOR", "1"),
        ] {
            assert_eq!(envs.get(name), Some(&Some(value.into())), "{name}");
        }
    }

    #[test]
    fn account_cache_never_caches_transient() {
        let cache = AccountCache::default();
        let now = Instant::now();
        cache.put(now, AccountsOutcome::Transient("slow".into()));
        assert!(cache.get(now).is_none());
        cache.put(now, AccountsOutcome::NoCredentials);
        assert_eq!(cache.get(now), Some(AccountsOutcome::NoCredentials));
    }
}
