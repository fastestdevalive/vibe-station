//! Forge-neutral lookup outcomes and account precedence.

use crate::remote::ScmQueryKey;
use std::collections::HashMap;
use vst_types::ForgeProvider;

/// The one user-visible message for a per-key lookup outcome. The poller
/// and the ad-hoc PR route both call this so their wording cannot diverge.
pub fn pr_error_message(kind: ForgeProvider, outcome: &AccountMergedOutcome) -> String {
    match outcome {
        AccountMergedOutcome::NotVisible => {
            "repo not visible to any configured forge account".to_string()
        }
        AccountMergedOutcome::Auth => match kind {
            ForgeProvider::Github => "GitHub token lacks the 'repo' scope".to_string(),
            ForgeProvider::Gitlab => {
                "GitLab token rejected or cannot access this repository".to_string()
            }
        },
        AccountMergedOutcome::NoCredentials => {
            format!(
                "no credentials available for this {} host",
                kind.display_name()
            )
        }
        AccountMergedOutcome::Unauthorized => {
            format!("{} credentials rejected", kind.display_name())
        }
        AccountMergedOutcome::Transient => {
            format!("{} API request failed transiently", kind.display_name())
        }
        AccountMergedOutcome::NoPr => format!("no {} PR/MR for this branch", kind.display_name()),
        AccountMergedOutcome::Pr(_) => String::new(),
    }
}

/// The message for a permanently unsupported forge host.
pub fn unsupported_message(host: &str, reason: &str) -> String {
    format!("unsupported forge host {host}: {reason}")
}

/// Message for a batch-level clean zero-credential resolution.
pub fn no_credentials_message(kind: ForgeProvider) -> String {
    format!("no {} credentials available", kind.display_name())
}

pub type Merged = HashMap<ScmQueryKey, AccountMergedOutcome>;

#[derive(Debug, PartialEq)]
pub enum PollBatchOutcome {
    Merged(Merged),
    NoCredentials,
    Transient(String),
}

/// Forge-side state of a PR/MR. `Merged` implies closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ForgePrState {
    Open,
    Closed,
    Merged,
}

/// A single PR lookup result.
#[derive(Clone, Debug, PartialEq)]
pub struct PrData {
    pub number: i64,
    pub url: String,
    pub title: String,
    pub state: ForgePrState,
    pub draft: bool,
}

/// Outcome of one account's lookup for one `(repo, branch)`, and — after
/// merging — the deterministic result across every account (Decision 7).
#[derive(Clone, Debug, PartialEq)]
pub enum AccountMergedOutcome {
    Pr(PrData),
    NoPr,
    /// The repo/alias was not visible to this account (null alias, NOT_FOUND,
    /// FORBIDDEN or 401). Never collapsed to `NoPr`.
    NotVisible,
    /// `INSUFFICIENT_SCOPES`: the token lacks the `repo` scope.
    Auth,
    /// Timeout / 5xx / network / rate limit — keep the last-known value.
    Transient,
    /// No account is configured for this host.
    NoCredentials,
    /// Every account returned 401.
    Unauthorized,
}

pub(crate) fn merge_account_results<'a>(
    queries: impl Iterator<Item = ScmQueryKey>,
    logins: impl Iterator<Item = &'a str>,
    per_account: &[Merged],
) -> Merged {
    let logins: Vec<_> = logins.collect();
    let mut order: Vec<_> = (0..logins.len()).collect();
    queries
        .map(|key| {
            order.sort_by_key(|&index| (!logins[index].eq_ignore_ascii_case(&key.owner), index));
            let candidates: Vec<_> = order
                .iter()
                .filter_map(|&index| per_account.get(index).and_then(|map| map.get(&key)))
                .collect();
            (key, merge_candidates(&candidates))
        })
        .collect()
}

fn merge_candidates(candidates: &[&AccountMergedOutcome]) -> AccountMergedOutcome {
    // 1. Any non-null alias (Pr or NoPr) beats null.
    for candidate in candidates {
        match candidate {
            AccountMergedOutcome::Pr(_) | AccountMergedOutcome::NoPr => {
                return (*candidate).clone();
            }
            _ => {}
        }
    }

    if candidates.is_empty() {
        // No account could look (no usable token): treat like an all-401 run.
        return AccountMergedOutcome::Unauthorized;
    }

    // 2. Some transient and nothing visible ⇒ transient (keep last-known value).
    if candidates
        .iter()
        .any(|c| matches!(c, AccountMergedOutcome::Transient))
    {
        return AccountMergedOutcome::Transient;
    }

    // 3. Every non-visible account reported INSUFFICIENT_SCOPES ⇒ Auth.
    if candidates
        .iter()
        .all(|c| matches!(c, AccountMergedOutcome::Auth))
    {
        return AccountMergedOutcome::Auth;
    }

    // 4. Every account 401 ⇒ Unauthorized.
    if candidates
        .iter()
        .all(|c| matches!(c, AccountMergedOutcome::Unauthorized))
    {
        return AccountMergedOutcome::Unauthorized;
    }

    AccountMergedOutcome::NotVisible
}
