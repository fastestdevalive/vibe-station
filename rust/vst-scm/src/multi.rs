//! Dispatch over the configured forge providers.

use crate::gitlab::GitlabProvider;
use crate::provider::{ForgeDiagnosis, ScmProvider, ToolCheck};
use crate::remote::{get_remote_url, RemoteClass, RemoteProbeError, ResolvedRemote};
use crate::{GitLabConfig, GithubProvider, GITHUB_API_BASE};
use std::path::Path;
use std::sync::Arc;
use vst_types::ForgeProvider;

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

    /// Classify the `origin` remote of the repository at `repo`. The
    /// ssh-config read is blocking, so it runs in `spawn_blocking`.
    pub async fn classify_repo(
        self: &Arc<Self>,
        repo: &Path,
    ) -> Result<RemoteClass, RemoteProbeError> {
        let url = get_remote_url(repo).await?;
        let multi = Arc::clone(self);
        Ok(tokio::task::spawn_blocking(move || multi.classify(&url))
            .await
            .unwrap_or(RemoteClass::Transient))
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

    pub fn provider(&self, kind: ForgeProvider) -> Option<&dyn ScmProvider> {
        self.providers().find(|provider| provider.kind() == kind)
    }

    /// Every forge's diagnosis, run concurrently, in registry order. A
    /// panicked provider yields two failed rows rather than a missing forge.
    pub async fn diagnose_all(&self) -> Vec<(ForgeProvider, ForgeDiagnosis)> {
        let mut set = tokio::task::JoinSet::new();
        for (index, provider) in self.providers.iter().cloned().enumerate() {
            set.spawn(async move { (index, provider.diagnose().await) });
        }
        let mut results = vec![None; self.providers.len()];
        while let Some(joined) = set.join_next().await {
            if let Ok((index, diagnosis)) = joined {
                results[index] = Some(diagnosis);
            }
        }
        self.providers()
            .zip(results)
            .map(|(provider, diagnosis)| {
                let kind = provider.kind();
                let diagnosis = diagnosis.unwrap_or_else(|| {
                    let failed = ToolCheck {
                        ok: false,
                        message: format!("{} check failed unexpectedly", kind.display_name()),
                    };
                    ForgeDiagnosis {
                        cli: failed.clone(),
                        auth: failed,
                    }
                });
                (kind, diagnosis)
            })
            .collect()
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
    fn from_env_registers_every_forge() {
        let scm = Multi::from_env();
        let kinds: Vec<_> = scm.providers().map(|provider| provider.kind()).collect();
        assert_eq!(kinds, ForgeProvider::ALL);
    }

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
                if repo.provider == ForgeProvider::Gitlab && repo.host == host && repo.owner == "group/sub")
            );
        }
    }
}
