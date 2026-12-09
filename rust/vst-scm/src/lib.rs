#![forbid(unsafe_code)]
//! Forge adapters for PR/MR status.

pub mod config;
pub mod github;
pub mod gitlab;
pub mod multi;
pub mod outcome;
pub mod provider;
pub mod remote;

pub use config::GitLabConfig;
pub use github::provider::{
    GithubAccountSource, GithubFetcher, GithubProvider, GITHUB_API_BASE,
    POLL_401_RELIST_COOLDOWN_SECS,
};
pub use multi::Multi;
pub use outcome::{
    no_credentials_message, pr_error_message, AccountMergedOutcome, Merged, PollBatchOutcome,
    PrData,
};
pub use remote::{
    get_remote_url, get_remote_url_with, RemoteClass, RemoteProbeError, ScmProviderKind,
    ScmQueryKey, ScmRepo,
};
