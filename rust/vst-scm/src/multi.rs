//! Dispatch over the configured forge providers.

use crate::gitlab::GitlabProvider;
use crate::provider::ScmProvider;
use crate::remote::{RemoteClass, ResolvedRemote, ScmProviderKind};
use crate::{GitLabConfig, GithubProvider, GITHUB_API_BASE};
use std::sync::Arc;

pub struct Multi {
    providers: Vec<Arc<dyn ScmProvider>>,
}

impl Multi {
    pub fn from_env() -> Self {
        Self::with_providers(vec![
            Arc::new(GithubProvider::new(GITHUB_API_BASE)),
            Arc::new(GitlabProvider::new(GitLabConfig::from_env())),
        ])
    }

    pub fn with_providers(providers: Vec<Arc<dyn ScmProvider>>) -> Self {
        Self { providers }
    }

    pub fn classify(&self, url: &str) -> RemoteClass {
        ResolvedRemote::resolve(url).map_or(RemoteClass::Unknown, |remote| {
            self.classify_resolved(&remote)
        })
    }

    fn classify_resolved(&self, remote: &ResolvedRemote) -> RemoteClass {
        let mut fallback = RemoteClass::Unknown;
        for provider in self.providers() {
            match provider.classify(remote) {
                known @ RemoteClass::Known(_) => return known,
                unsupported @ RemoteClass::Unsupported { .. } => fallback = unsupported,
                RemoteClass::Unknown | RemoteClass::Transient => {}
            }
        }
        fallback
    }

    pub fn providers(&self) -> impl Iterator<Item = &dyn ScmProvider> {
        self.providers.iter().map(Arc::as_ref)
    }

    pub fn provider(&self, kind: ScmProviderKind) -> Option<&dyn ScmProvider> {
        self.providers().find(|provider| provider.kind() == kind)
    }

    pub fn invalidate_if_no_credentials(&self) {
        for provider in self.providers() {
            provider.invalidate_if_no_credentials();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_aliases_and_explicit_hosts_reach_the_gitlab_provider() {
        let config = GitLabConfig {
            allowed_hosts: vec!["gitlab.example.test".into()],
            ..GitLabConfig::default()
        };
        let scm = Multi::with_providers(vec![
            Arc::new(GithubProvider::new(GITHUB_API_BASE)),
            Arc::new(GitlabProvider::new(config)),
        ]);
        let ssh_config = "Host gitlab-work\n HostName gitlab.com\nHost gitlab.example.test\n HostName gitlab.example.test";
        for (remote, host) in [
            ("git@gitlab-work:group/sub/repo.git", "gitlab.com"),
            (
                "git@gitlab.example.test:group/sub/repo.git",
                "gitlab.example.test",
            ),
        ] {
            let remote = ResolvedRemote::with_config(remote, Some(ssh_config), "").unwrap();
            assert!(
                matches!(scm.classify_resolved(&remote), RemoteClass::Known(repo)
                if repo.provider == ScmProviderKind::Gitlab && repo.host == host && repo.owner == "group/sub")
            );
        }
    }
}
