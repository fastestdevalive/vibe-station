//! Unified SCM poll adapter — one entry point per provider for the PR poller.
//!
//! The poller groups worktrees by `ScmRepo.provider` and calls
//! [`ScmPollAdapter::poll_provider`] once per forge. GitHub-specific behaviour
//! (per-account fetch, 401 re-list cooldown) lives here so lifecycle code does
//! not branch on forge details.

use std::collections::HashMap;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use crate::github::auth::{
    list_accounts_with as list_github_accounts, AccountCache as GithubAccountCache,
    AccountsOutcome as GithubAccountsOutcome, GithubAccount,
};
use crate::github::{fetch_all, merge_account_results, AccountMergedOutcome, Query};
use crate::gitlab::auth::{
    list_accounts_with as list_gitlab_accounts, AccountCache as GitlabAccountCache,
    AccountsOutcome as GitlabAccountsOutcome,
};
use crate::gitlab::fetch;
use crate::multi::{Multi, GITHUB_API_BASE};
use crate::outcome::Merged;
use crate::provider::remap_github_merged;
use crate::remote::ScmRepo;

pub type BoxFuture<'a, T> = Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// Legacy GitHub merged map keyed by `(owner/repo, branch)`.
pub type GithubLegacyMerged = HashMap<(String, String), AccountMergedOutcome>;

/// Injectable GitHub batched fetch seam (tests replace with fakes).
pub type GithubFetcher = Arc<
    dyn Fn(Vec<Query>, Vec<GithubAccount>) -> BoxFuture<'static, GithubLegacyMerged> + Send + Sync,
>;

/// Injectable GitHub credential source.
pub type GithubAccountSource =
    Arc<dyn Fn() -> BoxFuture<'static, GithubAccountsOutcome> + Send + Sync>;

/// Injectable GitLab credential source.
pub type GitlabAccountSource =
    Arc<dyn Fn() -> BoxFuture<'static, GitlabAccountsOutcome> + Send + Sync>;

/// Cooldown between 401-triggered GitHub credential re-lists (R1F-02).
pub const POLL_401_RELIST_COOLDOWN_SECS: u64 = 300;

/// Outcome of one provider-scoped poll pass.
#[derive(Debug, PartialEq)]
pub enum PollBatchOutcome {
    Merged(Merged),
    NoCredentials,
    Transient,
}

/// Routes poll work to the correct forge adapter.
#[derive(Clone)]
pub struct ScmPollAdapter {
    multi: Arc<Multi>,
    github_account_cache: Arc<GithubAccountCache>,
    gitlab_account_cache: Arc<GitlabAccountCache>,
    github_accounts: GithubAccountSource,
    gitlab_accounts: GitlabAccountSource,
    github_fetcher: GithubFetcher,
    last_401_relist: Arc<Mutex<Option<std::time::Instant>>>,
}

impl ScmPollAdapter {
    /// Production adapter: real `gh` / `glab` credentials and GitHub GraphQL.
    pub fn from_env() -> Self {
        Self {
            multi: Arc::new(Multi::from_env()),
            github_account_cache: Arc::new(GithubAccountCache::default()),
            gitlab_account_cache: Arc::new(GitlabAccountCache::default()),
            github_accounts: default_github_account_source(),
            gitlab_accounts: default_gitlab_account_source(),
            github_fetcher: default_github_fetcher(GITHUB_API_BASE.to_string()),
            last_401_relist: Arc::new(Mutex::new(None)),
        }
    }

    #[must_use]
    pub fn with_multi(mut self, multi: Arc<Multi>) -> Self {
        self.multi = multi;
        self
    }

    #[must_use]
    pub fn with_github_account_source(mut self, source: GithubAccountSource) -> Self {
        self.github_accounts = source;
        self
    }

    #[must_use]
    pub fn with_gitlab_account_source(mut self, source: GitlabAccountSource) -> Self {
        self.gitlab_accounts = source;
        self
    }

    #[must_use]
    pub fn with_github_fetcher(mut self, fetcher: GithubFetcher) -> Self {
        self.github_fetcher = fetcher;
        self
    }

    #[must_use]
    pub fn with_github_account_cache(mut self, cache: Arc<GithubAccountCache>) -> Self {
        self.github_account_cache = cache;
        self
    }

    /// Rebind the GitHub GraphQL base (tests, GHE-like fixtures).
    #[must_use]
    pub fn with_github_api_base(mut self, base: impl Into<String>) -> Self {
        self.github_fetcher = default_github_fetcher(base.into());
        self
    }

    pub fn multi(&self) -> Arc<Multi> {
        self.multi.clone()
    }

    pub fn provider_keys(&self) -> Vec<&'static str> {
        self.multi.provider_keys()
    }

    /// Drop cached credential outcomes after a deliberate user action when the
    /// cache recorded a clean zero-login resolution.
    pub fn invalidate_account_caches_if_no_credentials(&self) {
        self.github_account_cache.invalidate_if_no_credentials();
        self.gitlab_account_cache.invalidate_if_no_credentials();
    }

    /// Resolve accounts and batch-fetch PR/MR status for one provider.
    pub async fn poll_provider(
        &self,
        provider_key: &str,
        queries: Vec<(ScmRepo, String)>,
        deadline: tokio::time::Instant,
    ) -> PollBatchOutcome {
        match provider_key {
            "github" => self.poll_github(queries, deadline).await,
            "gitlab" => self.poll_gitlab(queries, deadline).await,
            _ => PollBatchOutcome::Merged(Merged::new()),
        }
    }

    async fn poll_gitlab(
        &self,
        queries: Vec<(ScmRepo, String)>,
        deadline: tokio::time::Instant,
    ) -> PollBatchOutcome {
        match tokio::time::timeout_at(deadline, self.resolve_gitlab_accounts()).await {
            Ok(GitlabAccountsOutcome::Accounts(accounts)) => {
                let merged = match tokio::time::timeout_at(
                    deadline,
                    fetch::fetch_batch(&queries, &accounts),
                )
                .await
                {
                    Ok(map) => map,
                    Err(_) => Merged::new(),
                };
                PollBatchOutcome::Merged(merged)
            }
            Ok(GitlabAccountsOutcome::NoCredentials) => PollBatchOutcome::NoCredentials,
            Ok(GitlabAccountsOutcome::Transient(_)) => PollBatchOutcome::Transient,
            Err(_) => PollBatchOutcome::Transient,
        }
    }

    async fn poll_github(
        &self,
        queries: Vec<(ScmRepo, String)>,
        deadline: tokio::time::Instant,
    ) -> PollBatchOutcome {
        let gh_queries: Vec<Query> = queries
            .iter()
            .map(|(repo, branch)| Query::new(&repo.owner, &repo.name, branch))
            .collect();

        let accounts = match tokio::time::timeout_at(deadline, self.resolve_github_accounts()).await
        {
            Ok(GithubAccountsOutcome::Accounts(accounts)) => accounts,
            Ok(GithubAccountsOutcome::NoCredentials) => return PollBatchOutcome::NoCredentials,
            Ok(GithubAccountsOutcome::Transient(_)) => return PollBatchOutcome::Transient,
            Err(_) => return PollBatchOutcome::Transient,
        };

        let mut per_account = self
            .fetch_github_per_account(&gh_queries, &accounts, deadline)
            .await;
        let mut final_accounts = accounts.clone();

        let unauthorized: Vec<usize> = accounts
            .iter()
            .enumerate()
            .filter(|(index, account)| {
                account.token.is_some()
                    && per_account[*index]
                        .values()
                        .any(|outcome| matches!(outcome, AccountMergedOutcome::Unauthorized))
            })
            .map(|(index, _)| index)
            .collect();

        if !unauthorized.is_empty() && self.take_relist_slot() {
            self.github_account_cache.invalidate();
            let refreshed_outcome =
                match tokio::time::timeout_at(deadline, self.resolve_github_accounts()).await {
                    Ok(outcome) => outcome,
                    Err(_) => GithubAccountsOutcome::Transient("relist accounts timed out".into()),
                };
            match refreshed_outcome {
                GithubAccountsOutcome::Accounts(refreshed) => {
                    let mut reused: Vec<Option<GithubLegacyMerged>> =
                        Vec::with_capacity(refreshed.len());
                    let mut to_fetch: Vec<GithubAccount> = Vec::new();
                    for account in &refreshed {
                        let original = accounts.iter().position(|o| o.login == account.login);
                        let reuse = match original {
                            Some(index) if unauthorized.contains(&index) => {
                                accounts[index].token == account.token
                            }
                            Some(_) => true,
                            None => false,
                        };
                        if reuse {
                            reused.push(original.map(|index| per_account[index].clone()));
                        } else {
                            reused.push(None);
                            to_fetch.push(account.clone());
                        }
                    }
                    let mut fetched = self
                        .fetch_github_per_account(&gh_queries, &to_fetch, deadline)
                        .await
                        .into_iter();
                    per_account = reused
                        .into_iter()
                        .map(|map| map.or_else(|| fetched.next()).unwrap_or_default())
                        .collect();
                    final_accounts = refreshed;
                }
                GithubAccountsOutcome::NoCredentials => return PollBatchOutcome::NoCredentials,
                GithubAccountsOutcome::Transient(_) => {
                    for index in &unauthorized {
                        for outcome in per_account[*index].values_mut() {
                            *outcome = AccountMergedOutcome::Transient;
                        }
                    }
                }
            }
        }

        let legacy = merge_account_results(&gh_queries, &final_accounts, &per_account);
        PollBatchOutcome::Merged(remap_github_merged(legacy, &queries))
    }

    async fn resolve_github_accounts(&self) -> GithubAccountsOutcome {
        if let Some(cached) = self.github_account_cache.get(Instant::now()) {
            return cached;
        }
        let outcome = (self.github_accounts)().await;
        self.github_account_cache
            .put(Instant::now(), outcome.clone());
        outcome
    }

    async fn resolve_gitlab_accounts(&self) -> GitlabAccountsOutcome {
        if let Some(cached) = self.gitlab_account_cache.get(Instant::now()) {
            return cached;
        }
        let outcome = (self.gitlab_accounts)().await;
        self.gitlab_account_cache
            .put(Instant::now(), outcome.clone());
        outcome
    }

    async fn fetch_github_per_account(
        &self,
        queries: &[Query],
        accounts: &[GithubAccount],
        deadline: tokio::time::Instant,
    ) -> Vec<GithubLegacyMerged> {
        let transient_map = || -> GithubLegacyMerged {
            queries
                .iter()
                .map(|query| (query.key(), AccountMergedOutcome::Transient))
                .collect()
        };
        let mut results: Vec<GithubLegacyMerged> = accounts
            .iter()
            .map(|account| {
                if account.token.is_some() {
                    transient_map()
                } else {
                    HashMap::new()
                }
            })
            .collect();
        if queries.is_empty() {
            return results;
        }

        let mut set = tokio::task::JoinSet::new();
        for (index, account) in accounts.iter().enumerate() {
            if account.token.is_none() {
                continue;
            }
            let fut = (self.github_fetcher)(queries.to_vec(), vec![account.clone()]);
            set.spawn(async move { (index, fut.await) });
        }
        loop {
            match tokio::time::timeout_at(deadline, set.join_next()).await {
                Ok(Some(Ok((index, mut map)))) => {
                    for query in queries {
                        map.entry(query.key())
                            .or_insert(AccountMergedOutcome::Transient);
                    }
                    results[index] = map;
                }
                Ok(Some(Err(_))) => {}
                Ok(None) => break,
                Err(_) => {
                    set.abort_all();
                    break;
                }
            }
        }
        results
    }

    fn take_relist_slot(&self) -> bool {
        let now = tokio::time::Instant::now().into_std();
        let Ok(mut last) = self.last_401_relist.lock() else {
            return false;
        };
        if let Some(at) = *last {
            if now.saturating_duration_since(at)
                < Duration::from_secs(POLL_401_RELIST_COOLDOWN_SECS)
            {
                return false;
            }
        }
        *last = Some(now);
        true
    }
}

pub fn default_github_account_source() -> GithubAccountSource {
    Arc::new(|| {
        Box::pin(async {
            list_github_accounts(Path::new("gh"), |key: &str| std::env::var(key).ok()).await
        })
    })
}

pub fn default_gitlab_account_source() -> GitlabAccountSource {
    Arc::new(|| {
        Box::pin(async {
            list_gitlab_accounts(Path::new("glab"), None).await
        })
    })
}

pub fn default_github_fetcher(base: String) -> GithubFetcher {
    Arc::new(move |queries: Vec<Query>, accounts: Vec<GithubAccount>| {
        let base = base.clone();
        Box::pin(async move { fetch_all(&base, &accounts, &queries).await })
    })
}