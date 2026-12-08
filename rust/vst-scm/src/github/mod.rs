//! GitHub GraphQL API client — ports `services/github.ts`.
//!
//! Behavior contract (poller-redesign plan, Decisions 7–9):
//! - `get_remote_url` is a bounded `tokio::process` exec (5 s timeout,
//!   `kill_on_drop(true)`); never a blocking `std::process`.
//! - `classify_resolved` resolves a remote URL to `Known(Github)` /
//!   `Unsupported` / `Unknown`: ssh aliases are resolved via `~/.ssh/config`, a GHE-like
//!   `github.<other-domain>` host is `Unsupported` (never silently treated as
//!   github.com), and an unresolved `github-<acct>` alias keeps today's
//!   "assume github.com" behaviour.
//! - `fetch_all` sends ONE GraphQL request per account per chunk of ≤50
//!   aliases, using GraphQL variables (`$o{i}`, `$n{i}`, `$b{i}`) — never Rust
//!   `{:?}` quoting inside the query text (a branch containing `"` or unicode
//!   must round-trip safely).
//! - Every alias is `repository(owner,name){pullRequests(headRefName:…, first:5,
//!   orderBy:{field:UPDATED_AT,direction:DESC})}`; a node whose
//!   `headRepositoryOwner.login` differs from the repo owner is a fork PR and
//!   is ignored.
//! - Per-account outcomes merge deterministically (`merge_account_results`,
//!   Decision 7): any non-null alias beats null; null / NOT_FOUND / FORBIDDEN /
//!   401 is "not visible", never `NoPr`.

use std::collections::HashMap;
use std::time::Duration;

pub mod auth;
pub mod provider;

use crate::remote::{RemoteClass, ScmRepo};

pub use auth::{
    env_generic_token, list_accounts_with, AccountCache, AccountsOutcome, GithubAccount,
    ACCOUNT_CACHE_TTL, GH_TIMEOUT,
};

pub use crate::remote::{get_remote_url, get_remote_url_with, RemoteProbeError, REMOTE_TIMEOUT};

/// Timeout for one GitHub GraphQL request.
pub const GRAPHQL_TIMEOUT: Duration = Duration::from_secs(20);

/// Maximum number of aliases per GraphQL request (Requirement 2).
pub const MAX_ALIASES_PER_CHUNK: usize = 50;

/// How many PR nodes to fetch per branch before filtering forks.
pub const PR_NODES_PER_BRANCH: usize = 5;

pub use crate::remote::ScmQueryKey as Query;

use crate::outcome;
use crate::outcome::{AccountMergedOutcome, Merged, PrData};
use crate::remote::{ResolvedRemote, ScmProviderKind};

/// Test-only seam (production goes through `Multi`/`classify_resolved`).
#[cfg(test)]
pub fn classify_remote_with_config(
    url: &str,
    ssh_config: Option<&str>,
    ssh_dir: &str,
) -> RemoteClass {
    ResolvedRemote::with_config(url, ssh_config, ssh_dir)
        .map_or(RemoteClass::Unknown, |remote| classify_resolved(&remote))
}

pub(crate) fn classify_resolved(remote: &ResolvedRemote) -> RemoteClass {
    let host = &remote.host;
    let known = host == "github.com" || host.ends_with(".github.com");
    let fallback_alias =
        !remote.alias_resolved && (host.starts_with("github.com-") || host.starts_with("github-"));
    if known || fallback_alias {
        if let Some((owner, name)) = remote.path.split_once('/') {
            if !owner.is_empty() && !name.is_empty() && !name.contains('/') {
                return RemoteClass::Known(ScmRepo {
                    provider: ScmProviderKind::Github,
                    host: "github.com".into(),
                    owner: owner.into(),
                    name: name.into(),
                });
            }
        }
    }
    if host.starts_with("github.") && !known {
        return RemoteClass::Unsupported {
            host: host.clone(),
            reason: "github enterprise host".into(),
        };
    }
    RemoteClass::Unknown
}

/// Build the GraphQL query text + variables for one chunk of aliases.
///
/// Values travel as GraphQL variables, so the query text contains no user
/// data — a branch with quotes or unicode cannot corrupt the document.
pub fn build_chunk(chunk: &[Query]) -> (String, serde_json::Value) {
    let mut var_decls = Vec::with_capacity(chunk.len() * 3);
    let mut fragments = Vec::with_capacity(chunk.len());
    let mut variables = serde_json::Map::new();

    for (i, query) in chunk.iter().enumerate() {
        var_decls.push(format!("$o{i}:String!"));
        var_decls.push(format!("$n{i}:String!"));
        var_decls.push(format!("$b{i}:String!"));
        fragments.push(format!(
            "a{i}: repository(owner: $o{i}, name: $n{i}) {{ owner {{ login }} pullRequests(headRefName: $b{i}, first: {n}, orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ nodes {{ number url title state isDraft merged headRepositoryOwner {{ login }} }} }} }}",
            n = PR_NODES_PER_BRANCH,
        ));
        variables.insert(format!("o{i}"), serde_json::json!(query.owner));
        variables.insert(format!("n{i}"), serde_json::json!(query.repo));
        variables.insert(format!("b{i}"), serde_json::json!(query.branch));
    }

    let query = format!(
        "query({}) {{ {} }}",
        var_decls.join(","),
        fragments.join(" ")
    );
    (query, serde_json::Value::Object(variables))
}

/// Per-chunk HTTP outcome before alias classification.
enum ChunkOutcome {
    /// 401 — the account's token is rejected.
    Unauthorized,
    /// 403 with a SAML/NOT_FOUND/FORBIDDEN body — not visible to this account.
    NotVisible,
    /// 5xx / network / timeout / rate limit.
    Transient,
    /// 2xx body to classify per alias.
    Body(serde_json::Value),
}

async fn post_chunk(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    query: &str,
    variables: serde_json::Value,
) -> ChunkOutcome {
    let url = format!("{}/graphql", base_url.trim_end_matches('/'));
    let response = match client
        .post(&url)
        .bearer_auth(token)
        .json(&serde_json::json!({ "query": query, "variables": variables }))
        .send()
        .await
    {
        Ok(response) => response,
        Err(_) => return ChunkOutcome::Transient,
    };

    let status = response.status();
    if status.as_u16() == 401 {
        return ChunkOutcome::Unauthorized;
    }

    let body: serde_json::Value = match response.json().await {
        Ok(body) => body,
        Err(_) => return ChunkOutcome::Transient,
    };

    if !status.is_success() {
        if status.as_u16() == 403 && is_not_visible_403(&body) {
            return ChunkOutcome::NotVisible;
        }
        return ChunkOutcome::Transient;
    }

    ChunkOutcome::Body(body)
}

/// A 403 whose body says SAML enforcement or NOT_FOUND/FORBIDDEN means the
/// resource is simply not visible to this token — not a transient failure.
fn is_not_visible_403(body: &serde_json::Value) -> bool {
    if let Some(message) = body.get("message").and_then(|m| m.as_str()) {
        if message.to_ascii_lowercase().contains("saml") {
            return true;
        }
    }
    body.get("errors")
        .and_then(|e| e.as_array())
        .map(|errors| {
            errors.iter().any(|err| {
                matches!(
                    err.get("type").and_then(|t| t.as_str()),
                    Some("NOT_FOUND" | "FORBIDDEN")
                )
            })
        })
        .unwrap_or(false)
}

fn error_path_matches(err: &serde_json::Value, alias: &str) -> bool {
    err.get("path")
        .and_then(|p| p.as_array())
        .map(|path| {
            path.iter()
                .any(|segment| segment.as_str().is_some_and(|s| s == alias))
        })
        .unwrap_or(false)
}

/// Classify one alias that came back null, using the response's `errors[]`.
///
/// Only a bare null, `NOT_FOUND` or `FORBIDDEN` means "not visible". An error
/// naming the alias with any other (or no) type, or a path-less error of an
/// unknown kind, says nothing about visibility and is `Transient`, so the last
/// known PR value is kept instead of being overwritten with `not_found`.
fn classify_alias_error(body: &serde_json::Value, alias: &str) -> AccountMergedOutcome {
    let Some(errors) = body.get("errors").and_then(|e| e.as_array()) else {
        return AccountMergedOutcome::NotVisible;
    };
    for err in errors {
        if error_path_matches(err, alias) {
            return match err.get("type").and_then(|t| t.as_str()) {
                Some("INSUFFICIENT_SCOPES") => AccountMergedOutcome::Auth,
                Some("NOT_FOUND" | "FORBIDDEN") => AccountMergedOutcome::NotVisible,
                // RATE_LIMITED, SERVICE_UNAVAILABLE, no `type`, ...
                _ => AccountMergedOutcome::Transient,
            };
        }
    }
    let suspect = errors.iter().any(|err| {
        err.get("path")
            .and_then(|p| p.as_array())
            .map_or(true, |p| p.is_empty())
            && !matches!(
                err.get("type").and_then(|t| t.as_str()),
                Some("NOT_FOUND" | "FORBIDDEN")
            )
    });
    if suspect {
        AccountMergedOutcome::Transient
    } else {
        AccountMergedOutcome::NotVisible
    }
}

/// True when the response carries a top-level (path-less) RATE_LIMITED error.
fn has_top_level_rate_limit(body: &serde_json::Value) -> bool {
    body.get("errors")
        .and_then(|e| e.as_array())
        .map(|errors| {
            errors.iter().any(|err| {
                err.get("type").and_then(|t| t.as_str()) == Some("RATE_LIMITED")
                    && err
                        .get("path")
                        .and_then(|p| p.as_array())
                        .map(|path| path.is_empty())
                        .unwrap_or(true)
            })
        })
        .unwrap_or(false)
}

fn parse_pr_node(node: &serde_json::Value) -> PrData {
    let number = node.get("number").and_then(|v| v.as_i64()).unwrap_or(0);
    let url = node
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let title = node
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let state = node
        .get("state")
        .and_then(|v| v.as_str())
        .map(|s| if s == "OPEN" { "open" } else { "closed" })
        .unwrap_or("closed")
        .to_string();
    let merged = node
        .get("merged")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let draft = node
        .get("isDraft")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    PrData {
        number,
        url,
        title,
        state,
        merged,
        draft,
    }
}

/// Classify one repository alias value, filtering out fork PRs.
fn classify_repo_value(value: &serde_json::Value, owner: &str) -> AccountMergedOutcome {
    let Some(nodes) = value
        .pointer("/pullRequests/nodes")
        .and_then(|n| n.as_array())
    else {
        return AccountMergedOutcome::NoPr;
    };

    // GraphQL follows renames/transfers, so prefer the repository's own owner
    // over the (possibly stale) owner parsed from the local remote URL.
    let effective_owner = value
        .pointer("/owner/login")
        .and_then(|l| l.as_str())
        .unwrap_or(owner);
    let owner_lc = effective_owner.to_ascii_lowercase();
    for node in nodes {
        let head_owner = node
            .pointer("/headRepositoryOwner/login")
            .and_then(|l| l.as_str());
        let is_fork = match head_owner {
            // Missing owner info: cannot prove it is a fork, so keep it.
            Some(head) => head.to_ascii_lowercase() != owner_lc,
            None => false,
        };
        if is_fork {
            continue;
        }
        return AccountMergedOutcome::Pr(parse_pr_node(node));
    }
    AccountMergedOutcome::NoPr
}

/// Classify a 2xx GraphQL body into one outcome per alias.
fn parse_chunk_body(body: &serde_json::Value, chunk: &[Query]) -> Merged {
    let mut outcomes = HashMap::with_capacity(chunk.len());

    // Chunk-level `data: null` is transient (Requirement 3), not "no PR".
    let Some(data) = body.get("data").filter(|d| !d.is_null()) else {
        for query in chunk {
            outcomes.insert(query.clone(), AccountMergedOutcome::Transient);
        }
        return outcomes;
    };

    if has_top_level_rate_limit(body) {
        for query in chunk {
            outcomes.insert(query.clone(), AccountMergedOutcome::Transient);
        }
        return outcomes;
    }

    for (i, query) in chunk.iter().enumerate() {
        let alias = format!("a{i}");
        let outcome = match data.get(&alias) {
            Some(value) if !value.is_null() => classify_repo_value(value, &query.owner),
            _ => classify_alias_error(body, &alias),
        };
        outcomes.insert(query.clone(), outcome);
    }
    outcomes
}

/// Merge per-account outcomes into one deterministic result per key
/// (Decision 7).
///
/// Candidates are ordered owner-login account first, then account order; the
/// first visible outcome (`Pr` or `NoPr`) wins. With no visible outcome:
/// any transient ⇒ `Transient`; all `Auth` ⇒ `Auth`; all `Unauthorized` ⇒
/// `Unauthorized`; otherwise `NotVisible`.
pub fn merge_account_results(
    queries: &[Query],
    accounts: &[GithubAccount],
    per_account: &[Merged],
) -> Merged {
    outcome::merge_account_results(
        queries.iter().cloned(),
        accounts.iter().map(|account| account.login.as_str()),
        per_account,
    )
}

/// Fetch PR outcomes for every `(owner/repo, branch)` query, across every
/// account (Requirement 2, Decision 7).
///
/// One GraphQL request per account per chunk of ≤50 aliases; accounts without
/// a token contribute no candidates. Never returns an error — failures are
/// classified per key so the poller can keep last-known values.
pub async fn fetch_all(base_url: &str, accounts: &[GithubAccount], queries: &[Query]) -> Merged {
    if queries.is_empty() {
        return HashMap::new();
    }

    let client = match reqwest::Client::builder()
        .user_agent("vibe-station/vst-scm")
        .timeout(GRAPHQL_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            return queries
                .iter()
                .map(|query| (query.clone(), AccountMergedOutcome::Transient))
                .collect();
        }
    };

    let mut per_account: Vec<Merged> = Vec::with_capacity(accounts.len());

    for account in accounts {
        let mut outcomes = HashMap::with_capacity(queries.len());
        if let Some(token) = account.token.as_deref() {
            for chunk in queries.chunks(MAX_ALIASES_PER_CHUNK) {
                let (query, variables) = build_chunk(chunk);
                let chunk_outcome = post_chunk(&client, base_url, token, &query, variables).await;
                match chunk_outcome {
                    ChunkOutcome::Body(body) => {
                        outcomes.extend(parse_chunk_body(&body, chunk));
                    }
                    ChunkOutcome::Unauthorized => {
                        for q in chunk {
                            outcomes.insert(q.clone(), AccountMergedOutcome::Unauthorized);
                        }
                    }
                    ChunkOutcome::NotVisible => {
                        for q in chunk {
                            outcomes.insert(q.clone(), AccountMergedOutcome::NotVisible);
                        }
                    }
                    ChunkOutcome::Transient => {
                        for q in chunk {
                            outcomes.insert(q.clone(), AccountMergedOutcome::Transient);
                        }
                    }
                }
            }
        }
        per_account.push(outcomes);
    }

    merge_account_results(queries, accounts, &per_account)
}

#[cfg(test)]
mod tests;
