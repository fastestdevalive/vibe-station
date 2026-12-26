//! In-memory implementations of [`super::contracts`] for tests. Each is
//! `Default`; set the returned values and read the recorded calls through the
//! `Mutex` fields.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use serde_json::Value;
use vst_types::mcp_internal::{
    AuthorizeRequest, AuthorizeResponse, AuthorizeStatus, MetaResponse, OAuthError, PollState,
    RegisterRequest, RegisterResponse, TokenRequest, TokenResponse,
};
use vst_types::rest::mcp::{
    McpAccess, McpApp, McpEnableBody, McpPendingRequest, McpRetryBody, McpStatus, McpWaitingAgent,
};

use super::contracts::{Apps, Auth, GrantCtx, McpError, Service, Tools};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn oauth_error(error: &str) -> OAuthError {
    OAuthError {
        error: error.to_string(),
        error_description: "fake".to_string(),
        redirect_to: None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthCall {
    Register(RegisterRequest),
    Authorize(AuthorizeRequest),
    AuthorizeStatus(String),
    Token(TokenRequest),
    Verify(String),
}

#[derive(Debug, Default)]
pub struct FakeAuth {
    /// Access token → grant that `verify` accepts.
    pub grants: Mutex<HashMap<String, GrantCtx>>,
    /// `None` = success with client id `fake-client`.
    pub register_result: Mutex<Option<Result<RegisterResponse, OAuthError>>>,
    /// `None` = success with poll id `fake-poll`.
    pub authorize_result: Mutex<Option<Result<AuthorizeResponse, OAuthError>>>,
    /// `None` = `expired`.
    pub status: Mutex<Option<AuthorizeStatus>>,
    /// `None` = `invalid_grant`.
    pub token_result: Mutex<Option<Result<TokenResponse, OAuthError>>>,
    pub calls: Mutex<Vec<AuthCall>>,
}

#[async_trait]
impl Auth for FakeAuth {
    async fn register(&self, r: RegisterRequest) -> Result<RegisterResponse, OAuthError> {
        lock(&self.calls).push(AuthCall::Register(r));
        lock(&self.register_result).clone().unwrap_or_else(|| {
            Ok(RegisterResponse {
                client_id: "fake-client".to_string(),
                client_secret: None,
            })
        })
    }

    async fn authorize(&self, r: AuthorizeRequest) -> Result<AuthorizeResponse, OAuthError> {
        lock(&self.calls).push(AuthCall::Authorize(r));
        lock(&self.authorize_result).clone().unwrap_or_else(|| {
            Ok(AuthorizeResponse {
                poll_id: "fake-poll".to_string(),
                code: "ABC-234".to_string(),
                client_name: "Fake".to_string(),
                expires_at: 0,
            })
        })
    }

    async fn authorize_status(&self, poll_id: &str) -> AuthorizeStatus {
        lock(&self.calls).push(AuthCall::AuthorizeStatus(poll_id.to_string()));
        lock(&self.status).clone().unwrap_or(AuthorizeStatus {
            status: PollState::Expired,
            redirect_to: None,
        })
    }

    async fn token(&self, r: TokenRequest) -> Result<TokenResponse, OAuthError> {
        lock(&self.calls).push(AuthCall::Token(r));
        lock(&self.token_result)
            .clone()
            .unwrap_or_else(|| Err(oauth_error("invalid_grant")))
    }

    async fn verify(&self, access_token: &str) -> Option<GrantCtx> {
        lock(&self.calls).push(AuthCall::Verify(access_token.to_string()));
        lock(&self.grants).get(access_token).cloned()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AppsCall {
    Approve(String, McpAccess),
    Deny(String),
    SetAccess(String, McpAccess),
    Remove(String),
    CancelPending,
}

#[derive(Debug, Default)]
pub struct FakeApps {
    pub apps: Mutex<Vec<McpApp>>,
    pub pending: Mutex<Vec<McpPendingRequest>>,
    /// Returned by every fallible method while set.
    pub error: Mutex<Option<McpError>>,
    pub calls: Mutex<Vec<AppsCall>>,
}

impl FakeApps {
    fn record(&self, call: AppsCall) -> Result<(), McpError> {
        lock(&self.calls).push(call);
        lock(&self.error).clone().map_or(Ok(()), Err)
    }
}

#[async_trait]
impl Apps for FakeApps {
    async fn list(&self) -> (Vec<McpApp>, Vec<McpPendingRequest>) {
        (lock(&self.apps).clone(), lock(&self.pending).clone())
    }

    async fn approve(&self, request_id: &str, access: McpAccess) -> Result<(), McpError> {
        self.record(AppsCall::Approve(request_id.to_string(), access))
    }

    async fn deny(&self, request_id: &str) -> Result<(), McpError> {
        self.record(AppsCall::Deny(request_id.to_string()))
    }

    async fn set_access(&self, client_id: &str, access: McpAccess) -> Result<(), McpError> {
        self.record(AppsCall::SetAccess(client_id.to_string(), access))
    }

    async fn remove(&self, client_id: &str) -> Result<(), McpError> {
        self.record(AppsCall::Remove(client_id.to_string()))
    }

    async fn cancel_pending(&self) {
        lock(&self.calls).push(AppsCall::CancelPending);
        lock(&self.pending).clear();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ServiceCall {
    Enable(McpEnableBody),
    Disable,
    Retry(McpRetryBody),
    SignIn,
    StartOnBoot,
    Shutdown,
    NoteAuthenticated,
}

#[derive(Debug, Default)]
pub struct FakeService {
    pub status: Mutex<McpStatus>,
    /// Returned by `enable`, `disable`, `retry` and `sign_in` while set.
    pub error: Mutex<Option<McpError>>,
    /// `None` = `sign_in` answers `Conflict`.
    pub login_url: Mutex<Option<String>>,
    /// The secret `secret_matches` accepts; `None` = none.
    pub secret: Mutex<Option<String>>,
    pub meta: Mutex<MetaResponse>,
    pub calls: Mutex<Vec<ServiceCall>>,
}

impl FakeService {
    fn record(&self, call: ServiceCall) -> Result<(), McpError> {
        lock(&self.calls).push(call);
        lock(&self.error).clone().map_or(Ok(()), Err)
    }
}

#[async_trait]
impl Service for FakeService {
    async fn address(&self) -> McpStatus {
        lock(&self.status).clone()
    }

    async fn enable(&self, body: McpEnableBody) -> Result<(), McpError> {
        self.record(ServiceCall::Enable(body))
    }

    async fn disable(&self) -> Result<(), McpError> {
        self.record(ServiceCall::Disable)
    }

    async fn retry(&self, body: McpRetryBody) -> Result<(), McpError> {
        self.record(ServiceCall::Retry(body))
    }

    async fn sign_in(&self) -> Result<String, McpError> {
        self.record(ServiceCall::SignIn)?;
        lock(&self.login_url)
            .clone()
            .ok_or_else(|| McpError::Conflict("No sign-in page.".to_string()))
    }

    async fn start_on_boot(&self) {
        lock(&self.calls).push(ServiceCall::StartOnBoot);
    }

    async fn shutdown(&self) {
        lock(&self.calls).push(ServiceCall::Shutdown);
    }

    fn secret_matches(&self, candidate: &str) -> bool {
        lock(&self.secret).as_deref() == Some(candidate)
    }

    async fn meta(&self) -> MetaResponse {
        lock(&self.meta).clone()
    }

    async fn note_authenticated(&self) {
        lock(&self.calls).push(ServiceCall::NoteAuthenticated);
    }
}

#[derive(Debug, Default)]
pub struct FakeTools {
    /// `None` = `Ok(null)`.
    pub result: Mutex<Option<Result<Value, String>>>,
    /// Client id → waiting agents.
    pub waiting: Mutex<HashMap<String, Vec<McpWaitingAgent>>>,
    /// `(grant, tool, arguments)`.
    pub calls: Mutex<Vec<(GrantCtx, String, Value)>>,
}

#[async_trait]
impl Tools for FakeTools {
    async fn call(&self, grant: GrantCtx, tool: &str, args: Value) -> Result<Value, String> {
        lock(&self.calls).push((grant, tool.to_string(), args));
        lock(&self.result).clone().unwrap_or(Ok(Value::Null))
    }

    async fn waiting_agents(&self, client_id: &str) -> Vec<McpWaitingAgent> {
        lock(&self.waiting)
            .get(client_id)
            .cloned()
            .unwrap_or_default()
    }
}
