//! GitLab remote URL parsing and host allowlist gate.

use crate::config::GitLabConfig;
use crate::remote::{RemoteClass, ScmRepo};

const GITLAB_COM: &str = "gitlab.com";

pub fn is_host_allowed(host: &str, config: &GitLabConfig) -> bool {
    let host_lc = host.to_ascii_lowercase();
    if host_lc == GITLAB_COM || host_lc.ends_with(".gitlab.com") {
        return true;
    }
    config
        .allowed_hosts
        .iter()
        .any(|allowed| allowed.to_ascii_lowercase() == host_lc)
}

fn split_owner_name(path: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() < 2 {
        return None;
    }
    let name = parts.last()?.to_string();
    let owner = parts[..parts.len() - 1].join("/");
    if owner.is_empty() {
        return None;
    }
    Some((owner, name))
}

fn strip_git_suffix(path: &str) -> &str {
    path.strip_suffix(".git").unwrap_or(path)
}

/// Drop `userinfo@` from `https://user:token@host/...` (common after tokenized clone).
fn strip_userinfo(authority_and_path: &str) -> &str {
    authority_and_path
        .find('@')
        .map(|i| &authority_and_path[i + 1..])
        .unwrap_or(authority_and_path)
}

fn known_repo(host: String, owner: String, name: String) -> RemoteClass {
    RemoteClass::Known(ScmRepo {
        provider: "gitlab",
        host,
        owner,
        name,
    })
}

fn looks_like_gitlab_host(host: &str, config: &GitLabConfig) -> bool {
    let host_lc = host.to_ascii_lowercase();
    host_lc == "gitlab.com"
        || host_lc.ends_with(".gitlab.com")
        || config
            .allowed_hosts
            .iter()
            .any(|allowed| allowed.to_ascii_lowercase() == host_lc)
}

fn gated(host: &str, config: &GitLabConfig, owner: String, name: String) -> RemoteClass {
    if !looks_like_gitlab_host(host, config) {
        return RemoteClass::Unknown;
    }
    if !is_host_allowed(host, config) {
        return RemoteClass::Unsupported {
            host: host.to_string(),
            reason: "host not in VST_GITLAB_ALLOWED_HOSTS (gitlab.com is always allowed)".to_string(),
        };
    }
    known_repo(host.to_string(), owner, name)
}

/// Classify a remote URL as GitLab when the host is allowed.
pub fn classify_remote(remote_url: &str, config: &GitLabConfig) -> RemoteClass {
    let trimmed = remote_url.trim();
    if trimmed.is_empty() {
        return RemoteClass::Unknown;
    }

    if let Some(rest) = trimmed.strip_prefix("ssh://") {
        let after = rest.strip_prefix("git@").unwrap_or(rest);
        if let Some(slash) = after.find('/') {
            let host = &after[..slash];
            let path = strip_git_suffix(&after[slash + 1..]);
            if let Some((owner, name)) = split_owner_name(path) {
                return gated(host, config, owner, name);
            }
        }
    }

    if let Some(rest) = trimmed.strip_prefix("git@") {
        if let Some(colon) = rest.find(':') {
            let host = &rest[..colon];
            let path = strip_git_suffix(&rest[colon + 1..]);
            if let Some((owner, name)) = split_owner_name(path) {
                return gated(host, config, owner, name);
            }
        }
    }

    if let Some(after) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    {
        let after = strip_userinfo(after);
        if let Some(slash) = after.find('/') {
            let host = &after[..slash];
            let path = strip_git_suffix(&after[slash + 1..]);
            if let Some((owner, name)) = split_owner_name(path) {
                return gated(host, config, owner, name);
            }
        }
    }

    RemoteClass::Unknown
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn gitlab_com_https() {
        let config = GitLabConfig::default();
        assert!(matches!(
            classify_remote("https://gitlab.com/acme/repo.git", &config),
            RemoteClass::Known(r) if r.provider == "gitlab" && r.host == "gitlab.com"
        ));
    }

    #[test]
    fn https_with_embedded_oauth_credentials() {
        let config = GitLabConfig::default();
        assert!(matches!(
            classify_remote(
                "https://oauth2:abc123@gitlab.com/parth-gupta-group/Test-project.git",
                &config
            ),
            RemoteClass::Known(r)
                if r.provider == "gitlab"
                    && r.host == "gitlab.com"
                    && r.owner == "parth-gupta-group"
                    && r.name == "Test-project"
        ));
    }

    #[test]
    fn self_managed_host_without_allowlist_is_unknown() {
        let config = GitLabConfig::default();
        assert!(matches!(
            classify_remote("https://gitlab.internal/acme/repo.git", &config),
            RemoteClass::Unknown
        ));
    }

    #[test]
    fn self_managed_allowlisted_host_is_known() {
        let config = GitLabConfig {
            allowed_hosts: vec!["gitlab.corp.example".to_string()],
            host_tokens: HashMap::new(),
        };
        assert!(matches!(
            classify_remote("https://gitlab.corp.example/acme/repo.git", &config),
            RemoteClass::Known(_)
        ));
    }

    #[test]
    fn self_managed_allowed() {
        let config = GitLabConfig {
            allowed_hosts: vec!["gitlab.internal".to_string()],
            host_tokens: HashMap::new(),
        };
        let class = classify_remote("git@gitlab.internal:group/sub/repo.git", &config);
        assert!(matches!(
            class,
            RemoteClass::Known(r) if r.owner == "group/sub" && r.name == "repo"
        ));
    }
}