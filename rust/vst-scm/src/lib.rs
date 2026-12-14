#![forbid(unsafe_code)]
//! Forge adapters for PR/MR status.

mod cli;
pub mod config;
pub mod credentials;
pub mod github;
pub mod gitlab;
pub mod multi;
pub mod outcome;
pub mod provider;
pub mod remote;

#[cfg(test)]
mod test_support;

pub use config::GitLabConfig;
pub use credentials::ForgeAccount;
pub use github::provider::{GithubAccountSource, GithubFetcher, GithubProvider, GITHUB_API_BASE};
pub use multi::Multi;
pub use outcome::{
    no_credentials_message, pr_error_message, unsupported_message, AccountMergedOutcome,
    ForgePrState, Merged, PollBatchOutcome, PrData,
};
pub use provider::{ForgeDiagnosis, ToolCheck};
pub use remote::{RemoteClass, RemoteProbeError, ScmQueryKey, ScmRepo};
