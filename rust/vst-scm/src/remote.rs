//! Shared SCM remote types and bounded `git remote get-url` probe.

use std::collections::HashMap;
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
    pub provider: ScmProviderKind,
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
    pub provider: ScmProviderKind,
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub branch: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ScmProviderKind {
    Github,
    Gitlab,
}

impl std::fmt::Display for ScmProviderKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Github => "GitHub",
            Self::Gitlab => "GitLab",
        })
    }
}

/// The one conversion to the wire forge enum — call sites must not
/// hand-write this match again.
impl From<ScmProviderKind> for vst_types::ForgeProvider {
    fn from(kind: ScmProviderKind) -> Self {
        match kind {
            ScmProviderKind::Github => vst_types::ForgeProvider::Github,
            ScmProviderKind::Gitlab => vst_types::ForgeProvider::Gitlab,
        }
    }
}

/// Remote host and repository path, with SSH aliases resolved once.
pub struct ResolvedRemote {
    pub host: String,
    pub http_port: Option<u16>,
    pub path: String,
    pub alias_resolved: bool,
}

impl ResolvedRemote {
    pub fn resolve(url: &str) -> Option<Self> {
        let (mut remote, ssh) = Self::parse(url)?;
        if ssh {
            if let Some(home) = std::env::var_os("HOME") {
                let ssh_dir = Path::new(&home).join(".ssh");
                if let Ok(config) = std::fs::read_to_string(ssh_dir.join("config")) {
                    remote.resolve_alias(&config, &ssh_dir.to_string_lossy());
                }
            }
        }
        Some(remote)
    }

    pub fn with_config(url: &str, config: Option<&str>, ssh_dir: &str) -> Option<Self> {
        let (mut remote, ssh) = Self::parse(url)?;
        if let Some(config) = config.filter(|_| ssh) {
            remote.resolve_alias(config, ssh_dir);
        }
        Some(remote)
    }

    fn parse(url: &str) -> Option<(Self, bool)> {
        let url = url.trim();
        let (host, path, ssh, http_port) = if url.contains("://") {
            let parsed = reqwest::Url::parse(url).ok()?;
            if !matches!(parsed.scheme(), "http" | "https" | "ssh") {
                return None;
            }
            let ssh = parsed.scheme() == "ssh";
            (
                parsed.host_str()?.to_owned(),
                parsed.path().trim_start_matches('/').to_owned(),
                ssh,
                parsed.port().filter(|_| !ssh),
            )
        } else {
            let (user_host, path) = url.split_once(':')?;
            let (_, host) = user_host.rsplit_once('@')?;
            (host.to_owned(), path.to_owned(), true, None)
        };
        let path = path.strip_suffix(".git").unwrap_or(&path);
        (!host.is_empty() && !path.is_empty()).then(|| {
            (
                Self {
                    host: host.to_ascii_lowercase(),
                    http_port,
                    path: path.into(),
                    alias_resolved: false,
                },
                ssh,
            )
        })
    }

    fn resolve_alias(&mut self, config: &str, ssh_dir: &str) {
        if let Some(host) = parse_ssh_config_for_host(config, &self.host, ssh_dir, 0) {
            self.host = host.to_ascii_lowercase();
            self.alias_resolved = true;
        }
    }
}

fn parse_ssh_config_for_host(
    text: &str,
    alias: &str,
    ssh_dir: &str,
    depth: usize,
) -> Option<String> {
    if depth >= 8 {
        return None;
    }
    let alias_lc = alias.to_ascii_lowercase();
    let mut current_hosts: Vec<String> = Vec::new();
    let mut host_map: HashMap<String, String> = HashMap::new();

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let space_idx = line.find(char::is_whitespace);
        let key = space_idx
            .map(|i| &line[..i])
            .unwrap_or(line)
            .to_ascii_lowercase();
        let value = space_idx
            .map(|i| line[i..].trim())
            .unwrap_or("")
            .to_string();

        match key.as_str() {
            "host" => {
                current_hosts = value.split_whitespace().map(str::to_string).collect();
            }
            "hostname" => {
                for h in &current_hosts {
                    if !h.contains('*') && !h.contains('?') {
                        host_map.insert(h.to_ascii_lowercase(), value.clone());
                    }
                }
            }
            "include" => {
                for inc in value.split_whitespace() {
                    let inc_path = if let Some(rel) = inc.strip_prefix("~/") {
                        let home = std::env::var("HOME").unwrap_or_default();
                        format!("{home}/{rel}")
                    } else if inc.starts_with('/') {
                        inc.to_string()
                    } else {
                        format!("{ssh_dir}/{inc}")
                    };
                    if let Ok(included) = std::fs::read_to_string(&inc_path) {
                        if let Some(h) =
                            parse_ssh_config_for_host(&included, alias, ssh_dir, depth + 1)
                        {
                            return Some(h);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    host_map.get(&alias_lc).cloned()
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
