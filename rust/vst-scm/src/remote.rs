//! Shared SCM remote types and bounded `git remote get-url` probe.

use std::path::Path;
use std::time::Duration;

use thiserror::Error;

/// Timeout for the local `git remote get-url` exec.
pub const REMOTE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Error)]
pub enum RemoteProbeError {
    #[error("git command error: {0}")]
    Git(String),
    #[error("git remote probe failed: {0}")]
    Probe(String),
}

/// A git remote resolved to a forge provider.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScmRepo {
    pub provider: &'static str,
    pub host: String,
    pub owner: String,
    pub name: String,
}

impl ScmRepo {
    pub fn repo_path(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }

    pub fn query_key(&self, branch: &str) -> ScmQueryKey {
        ScmQueryKey {
            provider: self.provider,
            host: self.host.clone(),
            owner: self.owner.clone(),
            repo: self.name.clone(),
            branch: branch.to_string(),
        }
    }
}

/// Merge key for batched forge lookups — includes provider so identical
/// owner/repo on different hosts never collide.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ScmQueryKey {
    pub provider: &'static str,
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub branch: String,
}

impl ScmQueryKey {
    pub fn legacy_github_key(&self) -> (String, String) {
        (
            format!("{}/{}", self.owner, self.repo),
            self.branch.clone(),
        )
    }
}

/// How a git remote URL classifies for PR/MR lookup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RemoteClass {
    /// A forge we can query (GitHub or GitLab).
    Known(ScmRepo),
    /// GHE-like or disallowed host — permanently unsupported.
    Unsupported { host: String, reason: String },
    /// Not a supported forge remote.
    Unknown,
    /// Remote probe failed — never cached; keep last-known value.
    Transient,
}

impl RemoteClass {
    /// Whether this classification should be written to the remote cache.
    pub fn is_cacheable(&self) -> bool {
        !matches!(self, RemoteClass::Transient)
    }
}

/// Shell out to `git remote get-url origin`, bounded and kill-on-drop.
pub async fn get_remote_url(repo_path: &Path) -> Result<String, RemoteProbeError> {
    get_remote_url_with(Path::new("git"), repo_path, REMOTE_TIMEOUT).await
}

/// Testable `get_remote_url` with injectable program path and timeout.
pub async fn get_remote_url_with(
    program: &Path,
    repo_path: &Path,
    timeout: Duration,
) -> Result<String, RemoteProbeError> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args([
        "-C",
        repo_path.to_str().unwrap_or("."),
        "remote",
        "get-url",
        "origin",
    ])
    .kill_on_drop(true);

    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| RemoteProbeError::Probe("git remote get-url timed out".to_string()))?
        .map_err(|err| RemoteProbeError::Probe(err.to_string()))?;

    if !output.status.success() {
        return Err(RemoteProbeError::Git(
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}