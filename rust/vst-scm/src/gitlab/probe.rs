//! Lightweight GitLab token validation via `GET /api/v4/user`.

use std::time::Duration;

pub const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeOutcome {
    Valid,
    Rejected,
    Transient,
}

pub fn default_api_base() -> String {
    if let Ok(override_base) = std::env::var("VST_GITLAB_API_BASE") {
        let trimmed = override_base.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "https://gitlab.com/api/v4".to_string()
}

pub async fn probe_gitlab_token(api_base: &str, token: &str) -> ProbeOutcome {
    let client = match reqwest::Client::builder().timeout(PROBE_TIMEOUT).build() {
        Ok(c) => c,
        Err(_) => return ProbeOutcome::Transient,
    };
    let base = api_base.trim_end_matches('/');
    let url = format!("{base}/user");
    let response = match client
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return ProbeOutcome::Transient,
    };
    match response.status().as_u16() {
        200 => ProbeOutcome::Valid,
        401 | 403 => ProbeOutcome::Rejected,
        429 | 500..=599 => ProbeOutcome::Transient,
        _ => ProbeOutcome::Transient,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::Mutex;

    async fn mockito_guard() -> tokio::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::OnceLock<Arc<Mutex<()>>> = std::sync::OnceLock::new();
        let lock = LOCK.get_or_init(|| Arc::new(Mutex::new(())));
        let guard = lock.lock().await;
        mockito::reset();
        guard
    }

    #[tokio::test]
    async fn probe_valid_on_200() {
        let _guard = mockito_guard().await;
        let api_root = format!("{}/api/v4", mockito::server_url());
        let _m = mockito::mock("GET", "/api/v4/user")
            .match_header("Authorization", "Bearer good-token")
            .with_status(200)
            .with_body(r#"{"id":1,"username":"alice"}"#)
            .create();
        assert_eq!(
            probe_gitlab_token(&api_root, "good-token").await,
            ProbeOutcome::Valid
        );
        _m.assert();
    }

    #[tokio::test]
    async fn probe_rejected_on_401() {
        let _guard = mockito_guard().await;
        let api_root = format!("{}/api/v4", mockito::server_url());
        let _m = mockito::mock("GET", "/api/v4/user")
            .match_header("Authorization", "Bearer bad-token")
            .with_status(401)
            .create();
        assert_eq!(
            probe_gitlab_token(&api_root, "bad-token").await,
            ProbeOutcome::Rejected
        );
        _m.assert();
    }
}