//! Daemon boot-time GitLab SCM configuration from environment.

use std::collections::HashMap;

/// GitLab self-managed host allowlist and per-host tokens (immutable after boot).
#[derive(Clone, Default)]
pub struct GitLabConfig {
    pub allowed_hosts: Vec<String>,
    /// Production override from `VST_GITLAB_API_BASE`: when set it replaces
    /// the API base for EVERY host, self-managed included (per-host tokens
    /// are then sent to that base). This is a production setting, not a
    /// test-only override; tests inject `api_base: Some(..)` directly.
    pub api_base: Option<String>,
    pub host_tokens: HashMap<String, String>,
    /// `VST_GITLAB_TOKEN` (else `GITLAB_TOKEN`) for gitlab.com, read once.
    pub env_token: Option<String>,
}

impl GitLabConfig {
    pub fn from_env() -> Self {
        let allowed_hosts = std::env::var("VST_GITLAB_ALLOWED_HOSTS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(str::trim)
                    .filter(|h| !h.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();

        Self {
            allowed_hosts,
            api_base: api_base_override(),
            host_tokens: std::env::var("VST_GITLAB_HOST_TOKENS")
                .map(|raw| parse_host_tokens(&raw))
                .unwrap_or_default(),
            env_token: super::gitlab::auth::env_token(),
        }
    }

    /// The one place the GitLab API base is resolved: the production
    /// override when set, else `https://<host>/api/v4` (gitlab.com yields
    /// `https://gitlab.com/api/v4` from the same format).
    pub fn api_base_for_host(&self, host: &str) -> String {
        match &self.api_base {
            Some(base) => base.clone(),
            None => format!("https://{host}/api/v4"),
        }
    }

    pub fn token_for_host(&self, host: &str) -> Option<&str> {
        // Compare canonical hosts: an `altssh.gitlab.com` entry and a
        // `gitlab.com` lookup (the classified repo host) are the same host.
        let want = super::gitlab::remote::canonical_host(host);
        self.host_tokens
            .iter()
            .find(|(key, _)| super::gitlab::remote::canonical_host(key) == want)
            .map(|(_, token)| token.as_str())
    }
}

fn api_base_override() -> Option<String> {
    std::env::var("VST_GITLAB_API_BASE")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_owned())
        .filter(|value| !value.is_empty())
}

fn parse_host_tokens(raw: &str) -> HashMap<String, String> {
    let mut host_tokens = HashMap::new();
    for entry in raw.split(',') {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let Some((host, token)) = entry.split_once('=') else {
            tracing::warn!("ignoring malformed VST_GITLAB_HOST_TOKENS entry");
            continue;
        };
        let host = host.trim();
        let token = token.trim();
        if host.is_empty() || token.is_empty() {
            tracing::warn!("ignoring empty host/token in VST_GITLAB_HOST_TOKENS");
            continue;
        }
        // Canonical key (altssh.gitlab.com == gitlab.com): with both
        // spellings present the LAST entry wins, deterministically.
        let lowered = host.to_ascii_lowercase();
        let host = super::gitlab::remote::canonical_host(&lowered).to_string();
        host_tokens.insert(host, token.to_string());
    }
    host_tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_host_tokens_are_skipped() {
        let host_tokens = parse_host_tokens("GOOD.host=token1,=bad,missing=,host2=ok");
        assert_eq!(host_tokens.len(), 2);
        assert_eq!(
            host_tokens.get("good.host").map(String::as_str),
            Some("token1")
        );
        assert_eq!(host_tokens.get("host2").map(String::as_str), Some("ok"));
    }
}
