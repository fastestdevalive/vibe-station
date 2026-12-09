//! GitHub polling, credential cache and bounded 401 recovery.

use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::Instant;

use super::{
    fetch_all, merge_account_results, AccountCache, AccountsOutcome as GithubAccountsOutcome,
    GithubAccount, Query,
};
use crate::outcome::{AccountMergedOutcome, Merged, PollBatchOutcome};
use crate::provider::{BoxFuture, ScmProvider};
use crate::remote::{RemoteClass, ResolvedRemote, ScmProviderKind, ScmRepo};

pub const GITHUB_API_BASE: &str = "https://api.github.com";
pub const POLL_401_RELIST_COOLDOWN_SECS: u64 = 300;

/// Injectable GitHub batched fetch seam (tests replace with fakes).
pub type GithubFetcher =
    Arc<dyn Fn(Vec<Query>, Vec<GithubAccount>) -> BoxFuture<'static, Merged> + Send + Sync>;

/// Injectable GitHub credential source.
pub type GithubAccountSource =
    Arc<dyn Fn() -> BoxFuture<'static, GithubAccountsOutcome> + Send + Sync>;

pub struct GithubProvider {
    github_account_cache: Arc<AccountCache>,
    github_accounts: GithubAccountSource,
    account_resolution: tokio::sync::Mutex<()>,
    github_fetcher: GithubFetcher,
    last_401_relist: Mutex<Option<std::time::Instant>>,
}

impl GithubProvider {
    pub fn new(base: impl Into<String>) -> Self {
        Self {
            github_account_cache: Arc::new(AccountCache::default()),
            github_accounts: default_github_account_source(),
            account_resolution: tokio::sync::Mutex::new(()),
            github_fetcher: default_github_fetcher(base.into()),
            last_401_relist: Mutex::new(None),
        }
    }

    pub fn with_account_source(mut self, source: GithubAccountSource) -> Self {
        self.github_accounts = source;
        self
    }

    pub fn with_fetcher(mut self, fetcher: GithubFetcher) -> Self {
        self.github_fetcher = fetcher;
        self
    }

    pub fn with_account_cache(mut self, cache: Arc<AccountCache>) -> Self {
        self.github_account_cache = cache;
        self
    }

    async fn poll_github(
        &self,
        queries: Vec<(ScmRepo, String)>,
        deadline: tokio::time::Instant,
    ) -> PollBatchOutcome {
        let gh_queries: Vec<Query> = queries
            .iter()
            .map(|(repo, branch)| repo.query_key(branch))
            .collect();

        let accounts = match tokio::time::timeout_at(deadline, self.resolve_github_accounts()).await
        {
            Ok(GithubAccountsOutcome::Accounts(accounts)) => accounts,
            Ok(GithubAccountsOutcome::NoCredentials) => return PollBatchOutcome::NoCredentials,
            Ok(GithubAccountsOutcome::Transient(message)) => {
                return PollBatchOutcome::Transient(message)
            }
            Err(_) => return PollBatchOutcome::Transient("credential lookup timed out".into()),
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
                    let mut reused: Vec<Option<Merged>> = Vec::with_capacity(refreshed.len());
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

        PollBatchOutcome::Merged(merge_account_results(
            &gh_queries,
            &final_accounts,
            &per_account,
        ))
    }

    async fn resolve_github_accounts(&self) -> GithubAccountsOutcome {
        let _resolution = self.account_resolution.lock().await;
        if let Some(cached) = self.github_account_cache.get(Instant::now()) {
            return cached;
        }
        let outcome = (self.github_accounts)().await;
        self.github_account_cache
            .put(Instant::now(), outcome.clone());
        outcome
    }

    async fn fetch_github_per_account(
        &self,
        queries: &[Query],
        accounts: &[GithubAccount],
        deadline: tokio::time::Instant,
    ) -> Vec<Merged> {
        let transient_map = || -> Merged {
            queries
                .iter()
                .map(|query| (query.clone(), AccountMergedOutcome::Transient))
                .collect()
        };
        let mut results: Vec<Merged> = accounts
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
                        map.entry(query.clone())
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

fn default_github_account_source() -> GithubAccountSource {
    Arc::new(|| {
        Box::pin(async {
            super::list_accounts_with(Path::new("gh"), |key: &str| std::env::var(key).ok()).await
        })
    })
}

fn default_github_fetcher(base: String) -> GithubFetcher {
    Arc::new(move |queries: Vec<Query>, accounts: Vec<GithubAccount>| {
        let base = base.clone();
        Box::pin(async move { fetch_all(&base, &accounts, &queries).await })
    })
}

impl ScmProvider for GithubProvider {
    fn kind(&self) -> ScmProviderKind {
        ScmProviderKind::Github
    }

    fn classify(&self, remote: &ResolvedRemote) -> RemoteClass {
        super::classify_resolved(remote)
    }

    fn poll(
        &self,
        queries: Vec<(ScmRepo, String)>,
        deadline: Instant,
    ) -> BoxFuture<'_, PollBatchOutcome> {
        Box::pin(self.poll_github(queries, deadline))
    }

    fn invalidate_if_no_credentials(&self) {
        self.github_account_cache.invalidate_if_no_credentials();
    }
}
