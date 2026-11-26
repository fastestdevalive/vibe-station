//! `ScmProvider` implementation for GitLab.

use std::path::Path;
use std::sync::Arc;

use crate::config::GitLabConfig;
use crate::outcome::Merged;
use crate::provider::{BoxFuture, ScmProvider};
use crate::remote::{RemoteClass, ScmRepo};

use super::auth::{list_accounts_with, AccountsOutcome};
use super::fetch;
use super::remote;

pub struct GitlabProvider {
    config: Arc<GitLabConfig>,
    glab_path: Arc<Path>,
}

impl GitlabProvider {
    pub fn new(config: GitLabConfig) -> Self {
        Self {
            config: Arc::new(config),
            glab_path: Arc::from(Path::new("glab")),
        }
    }
}

impl ScmProvider for GitlabProvider {
    fn key(&self) -> &'static str {
        "gitlab"
    }

    fn classify_remote(&self, url: &str) -> RemoteClass {
        remote::classify_remote(url, &self.config)
    }

    fn fetch_batch(&self, queries: Vec<(ScmRepo, String)>) -> BoxFuture<'static, Merged> {
        let glab = self.glab_path.clone();
        Box::pin(async move {
            let outcome =
                list_accounts_with(&glab, None).await;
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
            fetch::fetch_batch(&queries, &accounts).await
        })
    }
}