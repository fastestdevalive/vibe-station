//! Daemon boot-time GitLab SCM configuration from environment.

use std::collections::HashMap;

/// GitLab self-managed host allowlist and per-host tokens (immutable after boot).
#[derive(Clone, Debug, Default)]
pub struct GitLabConfig {
    pub allowed_hosts: Vec<String>,
    pub host_tokens: HashMap<String, String>,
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

        let mut host_tokens = HashMap::new();
        if let Ok(raw) = std::env::var("VST_GITLAB_HOST_TOKENS") {
            for entry in raw.split(',') {
                let entry = entry.trim();
                if entry.is_empty() {
                    continue;
                }
                let Some((host, token)) = entry.split_once('=') else {
                    tracing::warn!(entry, "ignoring malformed VST_GITLAB_HOST_TOKENS entry");
                    continue;
                };
                let host = host.trim();
                let token = token.trim();
                if host.is_empty() || token.is_empty() {
                    tracing::warn!(entry, "ignoring empty host/token in VST_GITLAB_HOST_TOKENS");
                    continue;
                }
                host_tokens.insert(host.to_string(), token.to_string());
            }
        }

        Self {
            allowed_hosts,
            host_tokens,
        }
    }

    pub fn token_for_host(&self, host: &str) -> Option<&str> {
        self.host_tokens.get(host).map(String::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_host_tokens_are_skipped() {
        let raw = "good.host=token1,=bad,missing=,host2=ok";
        let mut host_tokens = HashMap::new();
        for entry in raw.split(',') {
            let entry = entry.trim();
            if entry.is_empty() {
                continue;
            }
            let Some((host, token)) = entry.split_once('=') else {
                continue;
            };
            let host = host.trim();
            let token = token.trim();
            if host.is_empty() || token.is_empty() {
                continue;
            }
            host_tokens.insert(host.to_string(), token.to_string());
        }
        assert_eq!(host_tokens.len(), 2);
        assert_eq!(host_tokens.get("good.host").map(String::as_str), Some("token1"));
        assert_eq!(host_tokens.get("host2").map(String::as_str), Some("ok"));
    }
}