//! GitLab remote classification and host allowlist.

use crate::config::GitLabConfig;
use crate::remote::{RemoteClass, ResolvedRemote, ScmRepo};
use vst_types::ForgeProvider;

/// Canonical credential host: GitLab's SSH endpoint `altssh.gitlab.com`
/// (e.g. `ssh://git@altssh.gitlab.com:443/…`) IS gitlab.com, so it shares
/// gitlab.com credentials and API base.
pub fn canonical_host(host: &str) -> &str {
    if host.eq_ignore_ascii_case("altssh.gitlab.com") {
        "gitlab.com"
    } else {
        host
    }
}

pub fn is_gitlab_com_host(host: &str) -> bool {
    canonical_host(host) == "gitlab.com"
}

pub fn is_host_allowed(host: &str, config: &GitLabConfig) -> bool {
    is_gitlab_com_host(host)
        || host.ends_with(".gitlab.com")
        || config
            .allowed_hosts
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(host))
}

pub(crate) fn classify_resolved(remote: &ResolvedRemote, config: &GitLabConfig) -> RemoteClass {
    let host = match remote.http_port {
        Some(port) => format!("{}:{port}", remote.host),
        None => canonical_host(&remote.host).to_string(),
    };
    if !is_host_allowed(&host, config) {
        return RemoteClass::Unknown;
    }
    let Some((owner, name)) = remote.path.rsplit_once('/') else {
        return RemoteClass::Unknown;
    };
    if name.is_empty() || owner.split('/').any(str::is_empty) {
        return RemoteClass::Unknown;
    }
    RemoteClass::Known(ScmRepo {
        provider: ForgeProvider::Gitlab,
        host,
        owner: owner.to_owned(),
        name: name.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn classify_remote(url: &str, config: &GitLabConfig) -> RemoteClass {
        ResolvedRemote::resolve(url).map_or(RemoteClass::Unknown, |remote| {
            classify_resolved(&remote, config)
        })
    }

    #[test]
    fn altssh_gitlab_com_normalises_to_gitlab_com() {
        let config = GitLabConfig::default();
        assert!(matches!(
            classify_remote("ssh://git@altssh.gitlab.com:443/acme/repo.git", &config),
            RemoteClass::Known(r) if r.host == "gitlab.com"
        ));
    }

    #[test]
    fn gitlab_com_https() {
        let config = GitLabConfig::default();
        assert!(matches!(
            classify_remote("https://gitlab.com/acme/repo.git", &config),
            RemoteClass::Known(r) if r.provider == ForgeProvider::Gitlab && r.host == "gitlab.com"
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
                if r.provider == ForgeProvider::Gitlab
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
            ..GitLabConfig::default()
        };
        assert!(matches!(
            classify_remote("https://gitlab.corp.example/acme/repo.git", &config),
            RemoteClass::Known(_)
        ));
    }

    #[test]
    fn self_managed_https_preserves_custom_port() {
        let config = GitLabConfig {
            allowed_hosts: vec!["gitlab.internal:8443".into()],
            ..GitLabConfig::default()
        };
        let class = classify_remote("https://gitlab.internal:8443/acme/repo.git", &config);
        assert!(matches!(class, RemoteClass::Known(repo) if repo.host == "gitlab.internal:8443"));
    }

    #[test]
    fn self_managed_allowed() {
        let config = GitLabConfig {
            allowed_hosts: vec!["gitlab.internal".to_string()],
            ..GitLabConfig::default()
        };
        let class = classify_remote("git@gitlab.internal:group/sub/repo.git", &config);
        assert!(matches!(
            class,
            RemoteClass::Known(r) if r.owner == "group/sub" && r.name == "repo"
        ));
    }
}
