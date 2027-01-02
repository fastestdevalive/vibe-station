//! Shared SCM remote types and bounded `git remote get-url` probe.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use thiserror::Error;
use vst_types::ForgeProvider;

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
    pub provider: ForgeProvider,
    pub host: String,
    pub owner: String,
    pub name: String,
}

impl ScmRepo {
    pub fn repo_path(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }

    /// `https://{host}/{owner}/{name}` for building forge page links, or
    /// `None` when the host cannot be a plain https host (e.g. a GitLab
    /// `host:port` remote). Owner subgroup slashes are kept; every segment is
    /// percent-encoded. Pure string work: no forge API call, no credentials.
    pub fn web_url(&self) -> Option<String> {
        let host_ok = !self.host.is_empty()
            && self
                .host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
        if !host_ok {
            return None;
        }
        let owner: Vec<String> = self.owner.split('/').map(encode_segment).collect();
        if self.owner.is_empty() || self.name.is_empty() || self.owner.split('/').any(str::is_empty)
        {
            return None;
        }
        Some(format!(
            "https://{}/{}/{}",
            self.host,
            owner.join("/"),
            encode_segment(&self.name)
        ))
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

/// Percent-encode one URL path segment (RFC 3986 unreserved kept).
fn encode_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Merge key for batched forge lookups — includes provider so identical
/// owner/repo on different hosts never collide.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ScmQueryKey {
    pub provider: ForgeProvider,
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub branch: String,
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
    let program = PathBuf::from(vst_proc::path_lookup::tool_program("git"));
    get_remote_url_with(&program, repo_path, REMOTE_TIMEOUT).await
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, body).expect("write fake script");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        path
    }

    fn repo(provider: ForgeProvider, host: &str, owner: &str, name: &str) -> ScmRepo {
        ScmRepo {
            provider,
            host: host.into(),
            owner: owner.into(),
            name: name.into(),
        }
    }

    fn classified(url: &str) -> Option<ScmRepo> {
        let multi = crate::multi::Multi::from_env();
        match multi.classify(url) {
            RemoteClass::Known(r) => Some(r),
            _ => None,
        }
    }

    #[test]
    fn web_url_https_and_ssh_origin() {
        let https = classified("https://github.com/acme/demo.git").expect("known");
        assert_eq!(
            https.web_url().as_deref(),
            Some("https://github.com/acme/demo")
        );
        let ssh = classified("git@github.com:acme/demo.git").expect("known");
        assert_eq!(
            ssh.web_url().as_deref(),
            Some("https://github.com/acme/demo")
        );
    }

    #[test]
    fn web_url_percent_encodes_segments_and_keeps_subgroup_slashes() {
        let r = repo(ForgeProvider::Gitlab, "gitlab.com", "grp/su b", "na?me");
        assert_eq!(
            r.web_url().as_deref(),
            Some("https://gitlab.com/grp/su%20b/na%3Fme")
        );
        let r = repo(ForgeProvider::Gitlab, "gitlab.com", "grp/sub", "name");
        assert_eq!(
            r.web_url().as_deref(),
            Some("https://gitlab.com/grp/sub/name")
        );
    }

    #[test]
    fn web_url_none_for_host_port_or_bad_host_or_empty_parts() {
        let r = repo(ForgeProvider::Gitlab, "git.example.com:8443", "a", "b");
        assert_eq!(r.web_url(), None);
        let r = repo(ForgeProvider::Github, "evil.com/x", "a", "b");
        assert_eq!(r.web_url(), None);
        let r = repo(ForgeProvider::Github, "github.com", "", "b");
        assert_eq!(r.web_url(), None);
    }

    #[test]
    fn no_origin_classifies_to_no_url() {
        assert!(classified("not a url").is_none());
    }

    #[tokio::test]
    async fn get_remote_url_returns_stdout_on_success() {
        let dir = tempfile::tempdir().expect("tempdir");
        let git = write_script(
            dir.path(),
            "git",
            "#!/bin/sh\necho git@github.com:acme/repo.git\n",
        );
        let url = get_remote_url_with(&git, dir.path(), Duration::from_secs(5))
            .await
            .expect("url");
        assert_eq!(url, "git@github.com:acme/repo.git");
    }

    #[tokio::test]
    async fn get_remote_url_times_out_promptly() {
        let dir = tempfile::tempdir().expect("tempdir");
        let git = write_script(dir.path(), "git", "#!/bin/sh\nexec sleep 30\n");

        let started = std::time::Instant::now();
        let result = get_remote_url_with(&git, dir.path(), Duration::from_millis(100)).await;
        assert!(
            matches!(result, Err(RemoteProbeError::Probe(_))),
            "expected a RemoteProbe timeout error, got {result:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "timeout must fire promptly"
        );
    }
}
