//! GitLab polling and credential cache.

use std::{collections::BTreeMap, path::Path};
use tokio::time::{timeout_at, Instant};

use super::{
    auth::{list_default_accounts, AccountCache, AccountsOutcome, GitlabAccount},
    fetch, remote,
};
use crate::{
    config::GitLabConfig,
    outcome::{AccountMergedOutcome, Merged, PollBatchOutcome},
    provider::{BoxFuture, ScmProvider},
    remote::{RemoteClass, ResolvedRemote, ScmProviderKind, ScmRepo},
};

pub struct GitlabProvider {
    config: GitLabConfig,
    account_cache: AccountCache,
    account_resolution: tokio::sync::Mutex<()>,
}

impl GitlabProvider {
    pub fn new(config: GitLabConfig) -> Self {
        Self {
            config,
            account_cache: AccountCache::default(),
            account_resolution: tokio::sync::Mutex::new(()),
        }
    }

    async fn default_accounts(&self) -> AccountsOutcome {
        let _resolution = self.account_resolution.lock().await;
        if let Some(cached) = self.account_cache.get(Instant::now()) {
            return cached;
        }
        let base = self.config.api_base_for_host("gitlab.com");
        let outcome =
            list_default_accounts(Path::new("glab"), &base, self.config.env_token.as_deref()).await;
        self.account_cache.put(Instant::now(), outcome.clone());
        outcome
    }

    async fn poll_hosts(&self, queries: Vec<(ScmRepo, String)>, deadline: Instant) -> Merged {
        let mut hosts = BTreeMap::<_, Vec<_>>::new();
        for (repo, branch) in queries {
            hosts
                .entry(repo.host.clone())
                .or_default()
                .push((repo, branch));
        }

        // Resolve credentials per host first (usually cached / host-token,
        // so cheap), then fetch ALL hosts concurrently: serial host order
        // would let one busy host starve the later ones every tick.
        let mut jobs = Vec::new();
        for (host, queries) in hosts {
            // Personal GitLab.com credentials must never be sent to a different host.
            let accounts = if let Some(token) = self.config.token_for_host(&host) {
                AccountsOutcome::Accounts(vec![GitlabAccount {
                    login: "env".into(),
                    token: Some(token.to_owned()),
                }])
            } else if remote::is_gitlab_com_host(&host) {
                timeout_at(deadline, self.default_accounts())
                    .await
                    .unwrap_or_else(|_| {
                        AccountsOutcome::Transient("credential lookup timed out".into())
                    })
            } else {
                AccountsOutcome::NoCredentials
            };
            jobs.push((host, queries, accounts));
        }

        let mut merged = Merged::new();
        let mut public_unauthorized = false;
        {
            let mut set = tokio::task::JoinSet::new();
            for (host, queries, accounts) in jobs {
                match accounts {
                    AccountsOutcome::Accounts(accounts) => {
                        let config = self.config.clone();
                        set.spawn(async move {
                            let is_public = remote::is_gitlab_com_host(&host);
                            let result =
                                fetch::fetch_batch_at(&config, &queries, &accounts, deadline).await;
                            (result, is_public)
                        });
                    }
                    AccountsOutcome::NoCredentials | AccountsOutcome::Transient(_) => {
                        let fallback = match &accounts {
                            AccountsOutcome::NoCredentials => AccountMergedOutcome::NoCredentials,
                            _ => AccountMergedOutcome::Transient,
                        };
                        merged.extend(
                            queries
                                .iter()
                                .map(|(repo, branch)| (repo.query_key(branch), fallback.clone())),
                        );
                    }
                }
            }
            while let Some(joined) = set.join_next().await {
                if let Ok((result, is_public)) = joined {
                    // Only a public (default-accounts) 401 evicts the public
                    // account cache; a self-managed host token is immutable
                    // config, and its 401 must not evict unrelated state.
                    if is_public
                        && result
                            .values()
                            .any(|o| matches!(o, AccountMergedOutcome::Unauthorized))
                    {
                        public_unauthorized = true;
                    }
                    merged.extend(result);
                }
            }
        }
        if public_unauthorized {
            self.account_cache.invalidate();
        }
        merged
    }
}

impl ScmProvider for GitlabProvider {
    fn kind(&self) -> ScmProviderKind {
        ScmProviderKind::Gitlab
    }

    fn classify(&self, remote: &ResolvedRemote) -> RemoteClass {
        remote::classify_resolved(remote, &self.config)
    }

    fn poll(
        &self,
        queries: Vec<(ScmRepo, String)>,
        deadline: Instant,
    ) -> BoxFuture<'_, PollBatchOutcome> {
        Box::pin(async move {
            let merged = self.poll_hosts(queries, deadline).await;
            // GitHub parity: a batch where every query has no credentials is
            // a batch-level NoCredentials, not per-key noise.
            if !merged.is_empty()
                && merged
                    .values()
                    .all(|o| matches!(o, AccountMergedOutcome::NoCredentials))
            {
                return PollBatchOutcome::NoCredentials;
            }
            PollBatchOutcome::Merged(merged)
        })
    }

    fn invalidate_if_no_credentials(&self) {
        self.account_cache.invalidate_if_no_credentials();
    }
}
