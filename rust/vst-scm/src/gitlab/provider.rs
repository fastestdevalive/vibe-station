//! GitLab polling and credential cache.

use std::{collections::BTreeMap, path::PathBuf};
use tokio::time::{timeout_at, Instant};

use super::{
    auth::{resolve_default_accounts, AccountCache, AccountsOutcome, Glab, ENV_LOGIN, GLAB_LOGIN},
    diagnose, fetch, remote,
};
use crate::ForgeAccount;
use crate::{
    config::GitLabConfig,
    credentials::ACCOUNT_CACHE_TTL,
    outcome::{AccountMergedOutcome, Merged, PollBatchOutcome},
    provider::{BoxFuture, ForgeDiagnosis, ScmProvider},
    remote::{RemoteClass, ResolvedRemote, ScmRepo},
};
use vst_types::ForgeProvider;

pub struct GitlabProvider {
    config: GitLabConfig,
    account_cache: AccountCache,
    glab: Glab,
    /// When the env token was last refused. Probing it on every lookup gets
    /// the machine rate-limited, which then hides the rejection. Cleared only
    /// by a successful probe.
    env_rejected_at: std::sync::Mutex<Option<Instant>>,
}

impl GitlabProvider {
    pub fn new(config: GitLabConfig) -> Self {
        Self {
            config,
            account_cache: AccountCache::default(),
            glab: Glab::new("glab"),
            env_rejected_at: std::sync::Mutex::new(None),
        }
    }

    /// Use a specific `glab` binary (tests).
    #[must_use]
    pub fn with_glab_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.glab = Glab::new(path);
        self
    }

    async fn default_accounts(&self) -> AccountsOutcome {
        self.account_cache
            .resolve(|| self.resolve_uncached(true))
            .await
    }

    /// Runs inside the cache lock, which also serialises memo updates.
    /// `honor_memo` skips probing a recently rejected env token.
    async fn resolve_uncached(&self, honor_memo: bool) -> AccountsOutcome {
        let base = self.config.api_base_for_host("gitlab.com");
        let (skip_env, known_rejected) = self.env_rejected_at.lock().map_or((false, false), |at| {
            let recent = at.is_some_and(|at| at.elapsed() < ACCOUNT_CACHE_TTL);
            (recent && honor_memo, at.is_some())
        });
        let env_token = self.config.env_token.as_deref().filter(|_| !skip_env);
        let found = resolve_default_accounts(&self.glab, &base, env_token, known_rejected).await;
        self.remember_env_probe(env_token.is_some(), found.env_rejected);
        found.outcome
    }

    fn remember_env_probe(&self, probed: bool, rejected: bool) {
        if let Ok(mut at) = self.env_rejected_at.lock() {
            if rejected {
                *at = Some(Instant::now());
            } else if probed {
                *at = None;
            }
        }
    }

    /// Resolve afresh, exactly as the poller would but always probing the
    /// env token. Unlike GitHub's, it holds the cache lock: the rejected-token
    /// memo must not change under it.
    async fn diagnose_gitlab(&self) -> ForgeDiagnosis {
        let cli = diagnose::check_cli(self.glab.path()).await;
        if let Some(auth) = diagnose::rejected_host_token(&self.config).await {
            return ForgeDiagnosis { cli, auth };
        }
        let outcome = self
            .account_cache
            .refresh(|| async {
                tokio::time::timeout(diagnose::RESOLVE_BUDGET, self.resolve_uncached(false))
                    .await
                    .unwrap_or_else(|_| {
                        AccountsOutcome::Transient(format!(
                            "GitLab credential lookup timed out after {}s",
                            diagnose::RESOLVE_BUDGET.as_secs()
                        ))
                    })
            })
            .await;
        let auth = diagnose::auth_check(&self.config, &outcome);
        ForgeDiagnosis { cli, auth }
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
            // A configured host token is immutable config: it is used as-is
            // for its host — gitlab.com included — and never falls through to
            // the default (env token / glab) accounts.
            // Personal GitLab.com credentials must never be sent to a different host.
            let host_token = self.config.token_for_host(&host).map(str::to_owned);
            let accounts = if let Some(token) = host_token.as_deref() {
                AccountsOutcome::Accounts(vec![ForgeAccount {
                    login: ENV_LOGIN.into(),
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
            jobs.push((host, queries, accounts, host_token.is_some()));
        }

        let mut merged = Merged::new();
        let mut public_unauthorized = false;
        // Kept so a rejected default account can be re-resolved and retried.
        let mut public_queries = Vec::new();
        let mut public_accounts = Vec::new();
        {
            let mut set = tokio::task::JoinSet::new();
            for (host, queries, accounts, from_host_token) in jobs {
                match accounts {
                    AccountsOutcome::Accounts(accounts) => {
                        if !from_host_token && remote::is_gitlab_com_host(&host) {
                            public_queries.extend(queries.iter().cloned());
                            public_accounts.clone_from(&accounts);
                        }
                        let config = self.config.clone();
                        set.spawn(async move {
                            let is_public = remote::is_gitlab_com_host(&host);
                            let result =
                                fetch::fetch_batch_at(&config, &queries, &accounts, deadline).await;
                            (result, is_public, from_host_token)
                        });
                    }
                    AccountsOutcome::NoCredentials
                    | AccountsOutcome::Rejected
                    | AccountsOutcome::Transient(_) => {
                        let fallback = match &accounts {
                            AccountsOutcome::NoCredentials => AccountMergedOutcome::NoCredentials,
                            AccountsOutcome::Rejected => AccountMergedOutcome::Auth,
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
                if let Ok((mut result, is_public, from_host_token)) = joined {
                    // Only a 401 against the public default accounts (env
                    // token / glab) evicts the public account cache. A
                    // configured host token is immutable config — its 401
                    // must not evict unrelated state.
                    if is_public
                        && !from_host_token
                        && result
                            .values()
                            .any(|o| matches!(o, AccountMergedOutcome::Unauthorized))
                    {
                        public_unauthorized = true;
                    }
                    if from_host_token {
                        // A rejected configured host token is an auth error —
                        // never a missing credential — whichever host it was
                        // configured for, gitlab.com included. Remap so
                        // callers surface Auth instead of NoCredentials.
                        // Transient and every other outcome pass through.
                        for outcome in result.values_mut() {
                            if matches!(outcome, AccountMergedOutcome::Unauthorized) {
                                *outcome = AccountMergedOutcome::Auth;
                            }
                        }
                    }
                    merged.extend(result);
                }
            }
        }
        if public_unauthorized {
            self.account_cache.invalidate();
            self.retry_public(&public_queries, &public_accounts, deadline, &mut merged)
                .await;
        }
        merged
    }

    /// The cached token may simply have expired: resolve once more and, when
    /// that yields a different one, repeat the rejected lookups in this poll.
    async fn retry_public(
        &self,
        queries: &[(ScmRepo, String)],
        rejected: &[ForgeAccount],
        deadline: Instant,
        merged: &mut Merged,
    ) {
        // Only a `glab` token refreshes; an env token is re-checked next poll.
        if !rejected.iter().any(|account| account.login == GLAB_LOGIN) {
            return;
        }
        match timeout_at(deadline, self.default_accounts()).await {
            Ok(AccountsOutcome::Accounts(fresh)) if fresh != rejected => {
                merged.extend(fetch::fetch_batch_at(&self.config, queries, &fresh, deadline).await);
            }
            Ok(AccountsOutcome::Transient(_)) | Err(_) => {
                // Could not tell: keep the last known values.
                merged.extend(queries.iter().map(|(repo, branch)| {
                    (repo.query_key(branch), AccountMergedOutcome::Transient)
                }));
            }
            Ok(_) => {}
        }
    }
}

// No `refresh_credentials` override (the trait default is a no-op): GitLab
// relies on poll-time invalidation instead — a 401 against the public
// default accounts evicts the account cache on the same poll, and host
// tokens are immutable config re-read from `GitLabConfig` on every poll —
// so there is no refreshable credential state to discard.
impl ScmProvider for GitlabProvider {
    fn kind(&self) -> ForgeProvider {
        ForgeProvider::Gitlab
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

    fn diagnose(&self) -> BoxFuture<'_, ForgeDiagnosis> {
        Box::pin(self.diagnose_gitlab())
    }

    fn invalidate_if_no_credentials(&self) {
        self.account_cache.invalidate_if_missing();
    }
}
