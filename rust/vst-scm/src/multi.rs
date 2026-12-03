//! Multi-provider SCM dispatch — first matching provider wins classify.

use std::path::Path;
use std::sync::Arc;

use crate::config::GitLabConfig;
use crate::github::{
    classify_remote as classify_github, fetch_all, list_accounts_with, AccountsOutcome,
};
use crate::gitlab::provider::GitlabProvider;
use crate::outcome::Merged;
use crate::provider::{github_queries, remap_github_merged, BoxFuture, ScmProvider};
use crate::remote::{RemoteClass, ScmRepo};

/// Production GitHub API base URL.
pub const GITHUB_API_BASE: &str = "https://api.github.com";

pub struct GithubProvider {
    api_base: String,
}

impl GithubProvider {
    pub fn new(api_base: impl Into<String>) -> Self {
        Self {
            api_base: api_base.into(),
        }
    }
}

impl ScmProvider for GithubProvider {
    fn key(&self) -> &'static str {
        "github"
    }

    fn classify_remote(&self, url: &str) -> RemoteClass {
        classify_github(url)
    }

    fn fetch_batch(&self, queries: Vec<(ScmRepo, String)>) -> BoxFuture<'static, Merged> {
        let base = self.api_base.clone();
        Box::pin(async move {
            let outcome =
                list_accounts_with(Path::new("gh"), |key: &str| std::env::var(key).ok()).await;
            let accounts = match outcome {
                AccountsOutcome::Accounts(accts) => accts,
                AccountsOutcome::NoCredentials => {
                    return queries
                        .iter()
                        .map(|(repo, branch)| {
                            (
                                repo.query_key(branch),
                                crate::github::AccountMergedOutcome::Unauthorized,
                            )
                        })
                        .collect();
                }
                AccountsOutcome::Transient(_) => {
                    return queries
                        .iter()
                        .map(|(repo, branch)| {
                            (
                                repo.query_key(branch),
                                crate::github::AccountMergedOutcome::Transient,
                            )
                        })
                        .collect();
                }
            };
            let gh_queries = github_queries(&queries);
            let legacy = fetch_all(&base, &accounts, &gh_queries).await;
            remap_github_merged(legacy, &queries)
        })
    }
}

pub struct Multi {
    providers: Vec<Arc<dyn ScmProvider>>,
}

impl Multi {
    pub fn from_env() -> Self {
        let mut providers: Vec<Arc<dyn ScmProvider>> = Vec::new();
        providers.push(Arc::new(GithubProvider::new(GITHUB_API_BASE)));
        providers.push(Arc::new(GitlabProvider::new(GitLabConfig::from_env())));
        Self { providers }
    }

    pub fn with_providers(providers: Vec<Arc<dyn ScmProvider>>) -> Self {
        Self { providers }
    }

  pub fn classify(&self, url: &str) -> RemoteClass {
        for provider in &self.providers {
            let class = provider.classify_remote(url);
            match &class {
                RemoteClass::Known(_)
                | RemoteClass::Unsupported { .. } => return class,
                RemoteClass::Unknown | RemoteClass::Transient => {}
            }
        }
        RemoteClass::Unknown
    }

    pub fn provider(&self, key: &str) -> Option<Arc<dyn ScmProvider>> {
        self.providers
            .iter()
            .find(|p| p.key() == key)
            .cloned()
    }

    pub fn provider_keys(&self) -> Vec<&'static str> {
        self.providers.iter().map(|p| p.key()).collect()
    }
}

pub fn default_github_account_source() -> Arc<dyn Fn() -> BoxFuture<'static, AccountsOutcome> + Send + Sync> {
    Arc::new(|| {
        Box::pin(async {
            list_accounts_with(Path::new("gh"), |key: &str| std::env::var(key).ok()).await
        })
    })
}