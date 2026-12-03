#![forbid(unsafe_code)]
//! `vst-scm` — forge adapters (GitHub GraphQL, GitLab REST) for PR/MR status.

pub mod config;
pub mod github;
pub mod gitlab;
pub mod multi;
pub mod outcome;
pub mod poll_adapter;
pub mod provider;
pub mod remote;

pub use config::GitLabConfig;
pub use github::{
    classify_remote, classify_remote_with_config, fetch_all, merge_account_results,
    AccountCache, AccountMergedOutcome, AccountsOutcome, GithubAccount, GithubError,
    GithubRemote, PrData, Query, GRAPHQL_TIMEOUT, MAX_ALIASES_PER_CHUNK,
};
pub use remote::RemoteClass;
pub use multi::{Multi, GITHUB_API_BASE, GithubProvider};
pub use outcome::Merged;
pub use poll_adapter::{
    default_github_account_source, default_github_fetcher, default_gitlab_account_source,
    GithubAccountSource, GithubFetcher, PollBatchOutcome, ScmPollAdapter,
    POLL_401_RELIST_COOLDOWN_SECS,
};
pub use remote::{get_remote_url, get_remote_url_with, RemoteProbeError, ScmQueryKey, ScmRepo};

// Legacy re-exports matching the old `vst_lifecycle::github_auth` module name.
pub mod github_auth {
    pub use crate::github::auth::*;
}