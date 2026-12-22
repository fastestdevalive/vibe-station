//! The seams between the MCP services. See [`super`] for who implements what.
//!
//! Routes (`internal_routes`, `ui_routes`) only use these traits, so tests swap
//! in [`super::fakes`].

use async_trait::async_trait;
use vst_types::mcp_internal::{
    AuthorizeRequest, AuthorizeResponse, CodeRequest, CodeResponse, MetaResponse, OAuthError,
    RegisterRequest, RegisterResponse, TokenRequest, TokenResponse,
};
use vst_types::rest::mcp::{
    McpAccess, McpApp, McpConnectCode, McpEnableBody, McpRetryBody, McpStatus, McpWaitingAgent,
};

/// A verified access token: who is calling and what they may do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantCtx {
    pub client_id: String,
    pub client_name: String,
    pub access: McpAccess,
}

/// A refused management action.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum McpError {
    /// 400
    #[error("{0}")]
    Invalid(String),
    /// 409
    #[error("{0}")]
    Conflict(String),
    /// 404
    #[error("not found")]
    NotFound,
    /// 500
    #[error("{0}")]
    Internal(String),
}

#[async_trait]
pub trait Auth: Send + Sync {
    async fn register(&self, r: RegisterRequest) -> Result<RegisterResponse, OAuthError>;
    async fn authorize(&self, r: AuthorizeRequest) -> Result<AuthorizeResponse, OAuthError>;
    /// The code pasted on the sign-in page.
    async fn submit_code(&self, r: CodeRequest) -> Result<CodeResponse, OAuthError>;
    async fn token(&self, r: TokenRequest) -> Result<TokenResponse, OAuthError>;
    /// `None` when the access token is not (or no longer) valid. Updates the
    /// app's last-used time. Callers re-run it for every tool call, and again
    /// before returning a `read_replies` result.
    async fn verify(&self, access_token: &str) -> Option<GrantCtx>;
}

#[async_trait]
pub trait Apps: Send + Sync {
    /// Apps, with `waiting_agents` left empty.
    async fn list(&self) -> Vec<McpApp>;
    /// A one-time code letting one app in at `access`; replaces any earlier one.
    async fn create_code(&self, access: McpAccess) -> Result<McpConnectCode, McpError>;
    async fn cancel_code(&self);
    async fn set_access(&self, client_id: &str, access: McpAccess) -> Result<(), McpError>;
    async fn remove(&self, client_id: &str) -> Result<(), McpError>;
    /// Drop the connect code and every waiting sign-in.
    async fn cancel_sign_ins(&self);
}

#[async_trait]
pub trait Service: Send + Sync {
    /// The address half of the status; `apps` left empty.
    async fn address(&self) -> McpStatus;
    async fn enable(&self, body: McpEnableBody) -> Result<(), McpError>;
    async fn disable(&self) -> Result<(), McpError>;
    async fn retry(&self, body: McpRetryBody) -> Result<(), McpError>;
    /// The sign-in URL; `Conflict` when there is none.
    async fn sign_in(&self) -> Result<String, McpError>;
    async fn start_on_boot(&self);
    /// Stop every child within 3 s; `enabled` stays set.
    async fn shutdown(&self);
    /// Constant-time check of the running public server's secret.
    fn secret_matches(&self, candidate: &str) -> bool;
    async fn meta(&self) -> MetaResponse;
    /// An app reached us with a valid token: sets `last_reached_at`.
    async fn note_authenticated(&self);
}

#[async_trait]
pub trait Tools: Send + Sync {
    /// Run one tool. `Err` is the message shown to the app.
    async fn call(
        &self,
        grant: GrantCtx,
        tool: &str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, String>;
    async fn waiting_agents(&self, client_id: &str) -> Vec<McpWaitingAgent>;
}
