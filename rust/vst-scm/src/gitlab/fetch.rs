//! GitLab REST v4 batch MR fetch.
//!
//! Test override: set `VST_GITLAB_API_BASE` to a mock root (e.g. mockito
//! `server_url() + "/api/v4"`) — same idea as glab's `httpmock.RoundTripper`.

use std::collections::HashMap;
use std::time::Duration;

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};

use crate::github::{merge_account_results, AccountMergedOutcome, GithubAccount, Query};
use crate::outcome::Merged;
use crate::remote::{ScmQueryKey, ScmRepo};

use super::auth::GitlabAccount;
use super::map::RestMr;

pub const REST_TIMEOUT: Duration = Duration::from_secs(20);

fn encode_project_path(owner: &str, name: &str) -> String {
    let path = format!("{owner}/{name}");
    utf8_percent_encode(&path, NON_ALPHANUMERIC).to_string()
}

fn api_base(host: &str) -> String {
    if let Ok(override_base) = std::env::var("VST_GITLAB_API_BASE") {
        let trimmed = override_base.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if host.eq_ignore_ascii_case("gitlab.com") {
        "https://gitlab.com/api/v4".to_string()
    } else {
        format!("https://{host}/api/v4")
    }
}

fn status_to_outcome(status: u16) -> AccountMergedOutcome {
    match status {
        401 => AccountMergedOutcome::Unauthorized,
        403 => AccountMergedOutcome::Auth,
        404 => AccountMergedOutcome::NotVisible,
        429 | 500..=599 => AccountMergedOutcome::Transient,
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
) -> AccountMergedOutcome {
    let project = encode_project_path(owner, name);
    let url = format!(
        "{base}/projects/{project}/merge_requests?state=opened&source_branch={branch}&per_page=5&order_by=updated_at&sort=desc",
        branch = utf8_percent_encode(branch, NON_ALPHANUMERIC)
    );
    let response = match client
        .get(&url)
        // OAuth device-flow tokens (glab default) require Bearer; PATs accept both.
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return AccountMergedOutcome::Transient,
    };
    let status = response.status().as_u16();
    if !response.status().is_success() {
        return status_to_outcome(status);
    }
    let mrs = response.json::<Vec<RestMr>>().await.unwrap_or_default();
    mrs.iter()
        .find_map(|mr| super::map::map_mr(mr, true))
        .unwrap_or(AccountMergedOutcome::NoPr)
}

/// Fetch MRs for each `(repo, branch)` query using GitLab REST.
pub async fn fetch_batch(queries: &[(ScmRepo, String)], accounts: &[GitlabAccount]) -> Merged {
    fetch_batch_at(None, queries, accounts).await
}

/// Same as [`fetch_batch`], with an optional API root override (tests).
pub async fn fetch_batch_at(
    api_base_override: Option<&str>,
    queries: &[(ScmRepo, String)],
    accounts: &[GitlabAccount],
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
                .map(|(repo, branch)| {
                    (
                        repo.query_key(branch),
                        AccountMergedOutcome::Transient,
                    )
                })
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
        for (repo, branch) in queries {
            let key = repo.query_key(branch);
            let base = api_base_override
                .filter(|b| !b.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| api_base(&repo.host));
            let outcome = list_mrs_outcome(&client, &base, token, &repo.owner, &repo.name, branch)
                .await;
            map.insert(key, outcome);
        }
        per_account.push(map);
    }

    if per_account.is_empty() {
        return queries
            .iter()
            .map(|(repo, branch)| {
                (
                    repo.query_key(branch),
                    AccountMergedOutcome::Unauthorized,
                )
            })
            .collect();
    }

    // Reuse GitHub merge semantics (first visible wins; transient/auth rollups).
    let gh_queries: Vec<Query> = queries
        .iter()
        .map(|(repo, branch)| Query::new(&repo.owner, &repo.name, branch))
        .collect();
    let gh_accounts: Vec<GithubAccount> = accounts
        .iter()
        .map(|a| GithubAccount {
            login: a.login.clone(),
            token: a.token.clone(),
        })
        .collect();
    let legacy_maps: Vec<HashMap<(String, String), AccountMergedOutcome>> = per_account
        .into_iter()
        .map(|m| {
            m.into_iter()
                .map(|(k, v)| (k.legacy_github_key(), v))
                .collect()
        })
        .collect();
    let legacy = merge_account_results(&gh_queries, &gh_accounts, &legacy_maps);

    queries
        .iter()
        .map(|(repo, branch)| {
            let q = Query::new(&repo.owner, &repo.name, branch);
            let out = legacy
                .get(&q.key())
                .cloned()
                .unwrap_or(AccountMergedOutcome::Unauthorized);
            (repo.query_key(branch), out)
        })
        .collect()
}