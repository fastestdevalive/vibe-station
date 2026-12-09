//! GitLab credential resolution — `VST_GITLAB_TOKEN` → `GITLAB_TOKEN` → glab.
//!
//! Env tokens are validated with `GET /user` before use; rejected tokens fall through to glab.

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;

use super::probe::{probe_gitlab_token, ProbeOutcome};

pub const GLAB_TIMEOUT: Duration = Duration::from_secs(5);
pub const ACCOUNT_CACHE_TTL: Duration = Duration::from_secs(600);

#[derive(Clone, PartialEq)]
pub struct GitlabAccount {
    pub login: String,
    pub token: Option<String>,
}

impl std::fmt::Debug for GitlabAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GitlabAccount")
            .field("login", &self.login)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum AccountsOutcome {
    Accounts(Vec<GitlabAccount>),
    NoCredentials,
    Transient(String),
}

/// Parse `glab auth status --show-token` output for a token line.
pub fn parse_glab_token_line(output: &str) -> Option<String> {
    for line in output.lines() {
        let line = line.trim();
        // Only the exact credential markers — a line like
        // "Token scopes: api" is metadata, not the token.
        let Some(marker_end) = ["Token found:", "Token:"]
            .iter()
            .find_map(|marker| line.find(marker).map(|idx| idx + marker.len()))
        else {
            continue;
        };
        let val = line[marker_end..].trim();
        // glab masks the token with `***…` when --show-token is not honoured;
        // never accept the mask as a credential.
        if !val.is_empty() && !val.chars().all(|c| c == '*') {
            return Some(val.to_string());
        }
    }
    None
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

/// Why one `glab` exec failed (mirrors GitHub's `GhFailure` split).
enum GlabFailure {
    /// Binary not on PATH (`ErrorKind::NotFound`) — no credentials, not transient.
    NotFound,
    Other(String),
}

async fn run_glab(glab_path: &Path, args: &[&str]) -> Result<std::process::Output, GlabFailure> {
    let mut cmd = tokio::process::Command::new(glab_path);
    cmd.args(args)
        .kill_on_drop(true)
        // The fallback must not inherit the very env token that failed its
        // probe (or any forge token) into the glab child.
        .env_remove("VST_GITLAB_TOKEN")
        .env_remove("GITLAB_TOKEN");
    match tokio::time::timeout(GLAB_TIMEOUT, cmd.output()).await {
        Err(_) => Err(GlabFailure::Other(format!(
            "`glab {}` timed out",
            args.join(" ")
        ))),
        Ok(Err(err)) if err.kind() == std::io::ErrorKind::NotFound => Err(GlabFailure::NotFound),
        Ok(Err(err)) => Err(GlabFailure::Other(err.to_string())),
        Ok(Ok(output)) => Ok(output),
    }
}

/// Resolve GitLab.com credentials from the injected env token, then `glab`.
pub async fn list_default_accounts(
    glab_path: &Path,
    api_base: &str,
    env_token: Option<&str>,
) -> AccountsOutcome {
    if let Some(token) = env_token {
        match probe_gitlab_token(api_base, token).await {
            ProbeOutcome::Valid => {
                return AccountsOutcome::Accounts(vec![GitlabAccount {
                    login: "env".to_string(),
                    token: Some(token.to_string()),
                }]);
            }
            ProbeOutcome::Rejected => {
                tracing::warn!(
                    "VST_GITLAB_TOKEN/GITLAB_TOKEN rejected by GitLab API; falling back to glab"
                );
            }
            // A transient probe must not become no_credentials via a
            // signed-out glab: surface Transient so callers keep last-known.
            ProbeOutcome::Transient => {
                return AccountsOutcome::Transient(
                    "GitLab env token probe failed transiently".to_string(),
                );
            }
        }
    }

    match run_glab(
        glab_path,
        &["auth", "status", "--hostname", "gitlab.com", "--show-token"],
    )
    .await
    {
        Ok(output) => {
            let combined = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            if output.status.success() {
                if let Some(token) = parse_glab_token_line(&combined) {
                    return AccountsOutcome::Accounts(vec![GitlabAccount {
                        login: "glab".to_string(),
                        token: Some(token),
                    }]);
                }
            }
            let lowered = combined.to_lowercase();
            let signed_out = lowered.contains("not logged in")
                || lowered.contains("not logged into")
                || lowered.contains("not found among authenticated hosts");
            if signed_out {
                AccountsOutcome::NoCredentials
            } else if output.status.success() {
                // Ran cleanly but in a format we cannot parse: indeterminate,
                // never a cached sign-out.
                AccountsOutcome::Transient("unrecognized `glab auth status` output".to_string())
            } else {
                AccountsOutcome::Transient(format!("`glab auth status` failed: {}", output.status))
            }
        }
        Err(GlabFailure::NotFound) => AccountsOutcome::NoCredentials,
        Err(GlabFailure::Other(msg)) => AccountsOutcome::Transient(msg),
    }
}

#[derive(Debug)]
pub struct AccountCache {
    ttl: Duration,
    entry: Mutex<Option<(Instant, AccountsOutcome)>>,
}

impl Default for AccountCache {
    fn default() -> Self {
        Self {
            ttl: ACCOUNT_CACHE_TTL,
            entry: Mutex::new(None),
        }
    }
}

impl AccountCache {
    pub fn get(&self, now: Instant) -> Option<AccountsOutcome> {
        let guard = self.entry.lock().ok()?;
        let (at, outcome) = guard.as_ref()?;
        (now.saturating_duration_since(*at) < self.ttl).then(|| outcome.clone())
    }

    pub fn put(&self, now: Instant, outcome: AccountsOutcome) {
        // Transient is never cached (same rule as GitHub's AccountCache):
        // the next run must retry instead of serving a failure for 10 min.
        if matches!(outcome, AccountsOutcome::Transient(_)) {
            return;
        }
        if let Ok(mut guard) = self.entry.lock() {
            *guard = Some((now, outcome));
        }
    }

    pub fn invalidate(&self) {
        if let Ok(mut guard) = self.entry.lock() {
            *guard = None;
        }
    }

    pub fn invalidate_if_no_credentials(&self) {
        if let Ok(mut guard) = self.entry.lock() {
            if matches!(
                guard.as_ref().map(|(_, o)| o),
                Some(AccountsOutcome::NoCredentials)
            ) {
                *guard = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_glab_token_from_status_output() {
        let out = "gitlab.com\n✓ Logged in to gitlab.com as alice\n✓ Token found: glpat-abc123";
        assert_eq!(parse_glab_token_line(out).as_deref(), Some("glpat-abc123"));
    }

    #[test]
    fn parse_glab_token_rejects_masked_token() {
        let out = "✓ Token: **************************";
        assert_eq!(parse_glab_token_line(out), None);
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
