//! GitLab REST v4 batch MR fetch.

use std::collections::HashMap;
use std::time::Duration;

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};

use crate::github::AccountMergedOutcome;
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
    if host.eq_ignore_ascii_case("gitlab.com") {
        "https://gitlab.com/api/v4".to_string()
    } else {
        format!("https://{host}/api/v4")
    }
}

async fn list_mrs(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    owner: &str,
    name: &str,
    branch: &str,
) -> Vec<RestMr> {
    let project = encode_project_path(owner, name);
    let url = format!(
        "{base}/projects/{project}/merge_requests?state=opened&source_branch={branch}&per_page=5&order_by=updated_at&sort=desc",
        branch = utf8_percent_encode(branch, NON_ALPHANUMERIC)
    );
    let response = match client
        .get(&url)
        .header("PRIVATE-TOKEN", token)
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
  let status = response.status().as_u16();
    if status == 401 {
        return Vec::new();
    }
    if !response.status().is_success() {
        return Vec::new();
    }
    response.json::<Vec<RestMr>>().await.unwrap_or_default()
}

/// Fetch MRs for each `(repo, branch)` query using GitLab REST.
pub async fn fetch_batch(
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
            let base = api_base(&repo.host);
            let mrs = list_mrs(&client, &base, token, &repo.owner, &repo.name, branch).await;
            let outcome = mrs
                .iter()
                .find_map(|mr| super::map::map_mr(mr, true))
                .unwrap_or(AccountMergedOutcome::NoPr);
            map.insert(key, outcome);
        }
        per_account.push(map);
    }

    if per_account.is_empty() {
        return queries
            .iter()
            .map(|(repo, branch)| (repo.query_key(branch), AccountMergedOutcome::Unauthorized))
            .collect();
    }

    // Pick first visible per key (single account typical).
    let mut merged = HashMap::new();
    for (repo, branch) in queries {
        let key = repo.query_key(branch);
        let mut pick = AccountMergedOutcome::Unauthorized;
        for map in &per_account {
            if let Some(o) = map.get(&key) {
                pick = o.clone();
                break;
            }
        }
        merged.insert(key, pick);
    }
    merged
}