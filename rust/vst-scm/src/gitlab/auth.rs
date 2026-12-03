//! GitLab credential resolution — `VST_GITLAB_TOKEN` → `GITLAB_TOKEN` → glab.
//!
//! Env tokens are validated with `GET /user` before use; rejected tokens fall through to glab.

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;

use super::probe::{probe_gitlab_token, ProbeOutcome, default_api_base};

pub const GLAB_TIMEOUT: Duration = Duration::from_secs(5);
pub const ACCOUNT_CACHE_TTL: Duration = Duration::from_secs(600);

#[derive(Clone, Debug, PartialEq)]
pub struct GitlabAccount {
    pub login: String,
    pub token: Option<String>,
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
        let token_idx = line.find("Token")?;
        let colon_idx = line[token_idx..].find(':')?;
        let val = line[token_idx + colon_idx + 1..].trim();
        if !val.is_empty() {
            return Some(val.to_string());
        }
    }
    None
}

pub fn env_token() -> Option<String> {
    std::env::var("VST_GITLAB_TOKEN")
        .ok()
        .filter(|t| !t.trim().is_empty())
        .or_else(|| std::env::var("GITLAB_TOKEN").ok().filter(|t| !t.trim().is_empty()))
        .map(|t| t.trim().to_string())
}

async fn run_glab(glab_path: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = tokio::process::Command::new(glab_path);
    cmd.args(args).kill_on_drop(true);
    match tokio::time::timeout(GLAB_TIMEOUT, cmd.output()).await {
        Err(_) => Err(format!("`glab {}` timed out", args.join(" "))),
        Ok(Err(err)) => Err(err.to_string()),
        Ok(Ok(output)) => Ok(output),
    }
}

/// Resolve GitLab credentials from env and optionally `glab`.
pub async fn list_accounts_with(
    glab_path: &Path,
    host_token: Option<&str>,
) -> AccountsOutcome {
    if let Some(token) = host_token.filter(|t| !t.is_empty()) {
        return AccountsOutcome::Accounts(vec![GitlabAccount {
            login: "env".to_string(),
            token: Some(token.to_string()),
        }]);
    }
    if let Some(token) = env_token() {
        match probe_gitlab_token(&default_api_base(), &token).await {
            ProbeOutcome::Valid => {
                return AccountsOutcome::Accounts(vec![GitlabAccount {
                    login: "env".to_string(),
                    token: Some(token),
                }]);
            }
            ProbeOutcome::Rejected => {
                tracing::warn!(
                    "VST_GITLAB_TOKEN/GITLAB_TOKEN rejected by GitLab API; falling back to glab"
                );
            }
            ProbeOutcome::Transient => {
                tracing::warn!(
                    "GitLab env token probe transient; falling back to glab"
                );
            }
        }
    }

    match run_glab(glab_path, &["auth", "status", "--show-token"]).await {
        Ok(output) if output.status.success() => {
            let combined = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            if let Some(token) = parse_glab_token_line(&combined) {
                AccountsOutcome::Accounts(vec![GitlabAccount {
                    login: "glab".to_string(),
                    token: Some(token),
                }])
            } else {
                AccountsOutcome::NoCredentials
            }
        }
        Ok(_) => AccountsOutcome::NoCredentials,
        Err(msg) => AccountsOutcome::Transient(msg),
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
        if let Ok(guard) = self.entry.lock() {
            if matches!(guard.as_ref().map(|(_, o)| o), Some(AccountsOutcome::NoCredentials)) {
                drop(guard);
                self.invalidate();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_glab_token_from_status_output() {
        let out = "✓ Token found: glpat-abc123\n✓ Configured gitlab.com";
        assert_eq!(
            parse_glab_token_line(out).as_deref(),
            Some("glpat-abc123")
        );
    }
}