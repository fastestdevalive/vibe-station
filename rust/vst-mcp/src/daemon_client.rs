//! Calls to the daemon's `/api/internal/mcp/*` routes. No proxy and no redirects:
//! the per-spawn secret goes to the daemon and nowhere else.

use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Serialize;
use vst_types::mcp_internal::{
    AuthorizeRequest, AuthorizeResponse, AuthorizeStatus, CallRequest, CallResponse,
    IntrospectRequest, IntrospectResponse, MetaResponse, OAuthError, RegisterRequest,
    RegisterResponse, Secret, TokenRequest, TokenResponse, INTERNAL_PREFIX,
};

/// OAuth handlers answer within this.
const SHORT_TIMEOUT: Duration = Duration::from_secs(8);
/// The longest the daemon may take over a tool call: above the reply wait below
/// and the daemon's `SLOW_WRITE`.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
const _: () = assert!(CALL_TIMEOUT.as_secs() > crate::tools::MAX_WAIT_SECONDS as u64);

#[derive(Debug, thiserror::Error)]
pub(crate) enum DaemonError {
    /// Down, timed out, or an answer we do not understand. Never means "allow".
    #[error("the daemon did not answer")]
    Unavailable,
    /// `/call` only: the access token is no longer valid.
    #[error("the access token is not valid")]
    Inactive,
    #[error("oauth error")]
    OAuth(OAuthError),
}

#[derive(Clone)]
pub(crate) struct DaemonClient {
    /// `None` only if the HTTP client cannot be built; then every call fails.
    http: Option<reqwest::Client>,
    base: String,
    secret: Secret,
}

impl DaemonClient {
    pub fn new(daemon_url: &str, secret: Secret) -> Self {
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok();
        Self {
            http,
            base: format!("{}{INTERNAL_PREFIX}", daemon_url.trim_end_matches('/')),
            secret,
        }
    }

    pub async fn meta(&self) -> Result<MetaResponse, DaemonError> {
        self.get("/meta").await
    }

    pub async fn register(&self, r: &RegisterRequest) -> Result<RegisterResponse, DaemonError> {
        self.post("/register", r, SHORT_TIMEOUT).await
    }

    pub async fn authorize(&self, r: &AuthorizeRequest) -> Result<AuthorizeResponse, DaemonError> {
        self.post("/authorize", r, SHORT_TIMEOUT).await
    }

    /// `poll_id` goes into the path: the caller has checked its characters.
    pub async fn authorize_status(&self, poll_id: &str) -> Result<AuthorizeStatus, DaemonError> {
        self.get(&format!("/authorize/{poll_id}")).await
    }

    pub async fn token(&self, r: &TokenRequest) -> Result<TokenResponse, DaemonError> {
        self.post("/token", r, SHORT_TIMEOUT).await
    }

    pub async fn introspect(&self, token: Secret) -> Result<IntrospectResponse, DaemonError> {
        let body = IntrospectRequest {
            access_token: token,
        };
        self.post("/introspect", &body, SHORT_TIMEOUT).await
    }

    pub async fn call(&self, r: &CallRequest) -> Result<CallResponse, DaemonError> {
        let response = self
            .request(reqwest::Method::POST, "/call", CALL_TIMEOUT)?
            .json(r)
            .send()
            .await
            .map_err(|_| DaemonError::Unavailable)?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(DaemonError::Inactive);
        }
        parse(response).await
    }

    fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        timeout: Duration,
    ) -> Result<reqwest::RequestBuilder, DaemonError> {
        let http = self.http.as_ref().ok_or(DaemonError::Unavailable)?;
        Ok(http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(self.secret.expose())
            .timeout(timeout))
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, DaemonError> {
        let response = self
            .request(reqwest::Method::GET, path, SHORT_TIMEOUT)?
            .send()
            .await
            .map_err(|_| DaemonError::Unavailable)?;
        parse(response).await
    }

    async fn post<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        timeout: Duration,
    ) -> Result<T, DaemonError> {
        let response = self
            .request(reqwest::Method::POST, path, timeout)?
            .json(body)
            .send()
            .await
            .map_err(|_| DaemonError::Unavailable)?;
        parse(response).await
    }
}

async fn parse<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, DaemonError> {
    if response.status().is_success() {
        return response.json().await.map_err(|_| DaemonError::Unavailable);
    }
    // An error without an OAuth body (our secret refused, a crash) is not the
    // app's fault: it is "unavailable".
    match response.json::<OAuthError>().await {
        Ok(error) => Err(DaemonError::OAuth(error)),
        Err(_) => Err(DaemonError::Unavailable),
    }
}
