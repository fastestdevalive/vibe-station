//! GitLab REST v4 batch MR fetch.
//!
//! The API base comes from `GitLabConfig::api_base_for_host` — the
//! production `VST_GITLAB_API_BASE` override when set, else per-host.

use std::collections::HashMap;
use std::time::Duration;

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use tokio::time::Instant;

use crate::config::GitLabConfig;
use crate::outcome::{merge_account_results, AccountMergedOutcome, Merged};
use crate::remote::{ScmQueryKey, ScmRepo};

use super::auth::GitlabAccount;
use super::map::RestMr;

pub const REST_TIMEOUT: Duration = Duration::from_secs(20);

/// Max MR requests in flight at once per account batch.
pub const MAX_CONCURRENT_REQUESTS: usize = 8;

/// Process-wide cap across ALL batches/hosts, so parallel host fetches
/// cannot multiply the per-batch limit.
fn global_request_permits() -> std::sync::Arc<tokio::sync::Semaphore> {
    static PERMITS: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    PERMITS
        .get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_REQUESTS)))
        .clone()
}

fn mr_list_url(base: &str, owner: &str, name: &str, branch: &str) -> String {
    let project = encode_project_path(owner, name);
    // No state filter: merged/closed MRs must stay visible (GitHub parity —
    // its GraphQL query has no state filter either). Newest first.
    format!(
        "{base}/projects/{project}/merge_requests?source_branch={branch}&per_page=20&order_by=updated_at&sort=desc",
        branch = utf8_percent_encode(branch, NON_ALPHANUMERIC)
    )
}

fn encode_project_path(owner: &str, name: &str) -> String {
    let path = format!("{owner}/{name}");
    utf8_percent_encode(&path, NON_ALPHANUMERIC).to_string()
}

fn status_to_outcome(status: u16) -> AccountMergedOutcome {
    match status {
        401 => AccountMergedOutcome::Unauthorized,
        403 => AccountMergedOutcome::Auth,
        404 => AccountMergedOutcome::NotVisible,
        _ => AccountMergedOutcome::Transient,
    }
}

async fn list_mrs_outcome(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    owner: &str,
    name: &str,
    branch: &str,
    deadline: Instant,
) -> AccountMergedOutcome {
    let url = mr_list_url(base, owner, name, branch);
    // Wait for a global permit until the deadline (never drop a lookup
    // that could still finish), then recompute the remaining budget.
    let wait = deadline.saturating_duration_since(Instant::now());
    if wait.is_zero() {
        return AccountMergedOutcome::Transient;
    }
    let Ok(Ok(_permit)) =
        tokio::time::timeout(wait, global_request_permits().acquire_owned()).await
    else {
        return AccountMergedOutcome::Transient;
    };
    let timeout = REST_TIMEOUT.min(deadline.saturating_duration_since(Instant::now()));
    if timeout.is_zero() {
        return AccountMergedOutcome::Transient;
    }
    let response = match tokio::time::timeout(
        timeout,
        client
            .get(&url)
            // OAuth device-flow tokens (glab default) require Bearer; PATs accept both.
            .header("Authorization", format!("Bearer {token}"))
            .send(),
    )
    .await
    {
        Ok(Ok(r)) => r,
        _ => return AccountMergedOutcome::Transient,
    };
    let status = response.status().as_u16();
    if !response.status().is_success() {
        return status_to_outcome(status);
    }
    // The deadline also bounds reading the body: headers arriving in time
    // must not let a stalled body spend the client's full 20 s.
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return AccountMergedOutcome::Transient;
    }
    let Ok(rows) =
        (match tokio::time::timeout(remaining, response.json::<Vec<serde_json::Value>>()).await {
            Ok(Ok(rows)) => Ok(rows),
            _ => Err(()),
        })
    else {
        return AccountMergedOutcome::Transient;
    };
    // Parse rows one by one (GitHub's per-node tolerance): one malformed
    // sibling must not hide a valid row. But a NON-empty page where every
    // row is malformed is Transient, not NoPr — it must not erase a known MR.
    let mut parsed = 0usize;
    let outcome = rows
        .iter()
        .filter_map(|row| serde_json::from_value::<RestMr>(row.clone()).ok())
        .inspect(|_| parsed += 1)
        .find_map(|mr| super::map::map_mr(&mr));
    match outcome {
        Some(outcome) => outcome,
        // No eligible row, and at least one candidate could not even be
        // classified (malformed): the page is inconclusive — preserve the
        // last-known MR instead of clearing it.
        None if parsed < rows.len() => AccountMergedOutcome::Transient,
        None => AccountMergedOutcome::NoPr,
    }
}

/// Fetch MRs for each `(repo, branch)` query.
///
/// Requests run with bounded concurrency; the deadline applies per request,
/// so results that already finished survive a later timeout.
pub async fn fetch_batch_at(
    config: &GitLabConfig,
    queries: &[(ScmRepo, String)],
    accounts: &[GitlabAccount],
    deadline: Instant,
) -> Merged {
    if queries.is_empty() {
        return HashMap::new();
    }
    let client = match reqwest::Client::builder()
        .user_agent("vibe-station/vst-scm")
        .timeout(REST_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(_) => {
            return queries
                .iter()
                .map(|(repo, branch)| (repo.query_key(branch), AccountMergedOutcome::Transient))
                .collect();
        }
    };

    let mut per_account: Vec<HashMap<ScmQueryKey, AccountMergedOutcome>> =
        Vec::with_capacity(accounts.len());

    for account in accounts {
        let mut map = HashMap::new();
        let Some(token) = account.token.as_deref() else {
            per_account.push(map);
            continue;
        };
        // Bounded-concurrency window over this account's queries.
        let mut iter = queries.iter().enumerate();
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..MAX_CONCURRENT_REQUESTS {
            if let Some((index, (repo, branch))) = iter.next() {
                let client = client.clone();
                let base = config.api_base_for_host(&repo.host);
                let token = token.to_string();
                let owner = repo.owner.clone();
                let name = repo.name.clone();
                let branch = branch.clone();
                set.spawn(async move {
                    (
                        index,
                        list_mrs_outcome(&client, &base, &token, &owner, &name, &branch, deadline)
                            .await,
                    )
                });
            }
        }
        while let Some(joined) = set.join_next().await {
            if let Ok((index, outcome)) = joined {
                let (repo, branch) = &queries[index];
                map.insert(repo.query_key(branch), outcome);
            }
            if let Some((index, (repo, branch))) = iter.next() {
                let client = client.clone();
                let base = config.api_base_for_host(&repo.host);
                let token = token.to_string();
                let owner = repo.owner.clone();
                let name = repo.name.clone();
                let branch = branch.clone();
                set.spawn(async move {
                    (
                        index,
                        list_mrs_outcome(&client, &base, &token, &owner, &name, &branch, deadline)
                            .await,
                    )
                });
            }
        }
        per_account.push(map);
    }

    merge_account_results(
        queries.iter().map(|(repo, branch)| repo.query_key(branch)),
        accounts.iter().map(|account| account.login.as_str()),
        &per_account,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mr_list_url_has_no_state_filter() {
        let url = mr_list_url("https://gitlab.com/api/v4", "acme", "repo", "feat-a");
        assert!(!url.contains("state="), "{url}");
        // Branch travels percent-encoded (NON_ALPHANUMERIC).
        assert!(url.contains("source_branch=feat%2Da"), "{url}");
        assert!(url.contains("order_by=updated_at"), "{url}");
    }
}
