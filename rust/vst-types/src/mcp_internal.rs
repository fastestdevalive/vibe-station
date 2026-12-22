//! The contract between the public MCP process (`vst mcp-serve`, crate
//! `vst-mcp`) and the daemon that supervises it.
//!
//! - HTTP: the public process calls `<daemon_url><INTERNAL_PREFIX>/…`, sending
//!   its per-spawn secret as `Authorization: Bearer <secret>`.
//! - stdio: the daemon writes one [`ServeStdinConfig`] line to the child and
//!   keeps stdin open (EOF means "exit"); the child writes [`ChildEvent`] lines
//!   on stdout and logs to stderr.
//!
//! Every type that holds a token, code, secret, verifier, tool argument or tool
//! result redacts it in `Debug`.

use crate::rest::mcp::McpHostKind;
use serde::{Deserialize, Serialize};

/// The one OAuth scope an app can ask for.
pub const SCOPE: &str = "vibestation";
/// Path prefix of the daemon routes only the public process may call.
pub const INTERNAL_PREFIX: &str = "/api/internal/mcp";
/// Response header naming this install, set on every public response and
/// checked by the daemon's reachability probe.
pub const INSTANCE_HEADER: &str = "x-vst-mcp-instance";
/// Request header carrying the real client address, set by `vst-tsnet`.
pub const TSNET_CLIENT_IP_HEADER: &str = "x-vst-client-ip";
/// The hidden subcommand: `<boot_exe> mcp-serve --marker <vst_home>/mcp`.
pub const SERVE_SUBCOMMAND: &str = "mcp-serve";
/// Argument that identifies a child process of this install (orphan cleanup).
pub const SERVE_MARKER_ARG: &str = "--marker";
/// [`ChildEvent::Error`] code: the port is taken.
pub const CHILD_ERROR_PORT_IN_USE: &str = "port_in_use";
/// [`ChildEvent::Error`] code: any other start-up failure.
pub const CHILD_ERROR_INTERNAL: &str = "internal";

/// A token, code, secret or verifier. Serialises as its plain string; `Debug`
/// never shows it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

/// `POST /register`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    /// `none` | `client_secret_post` | `client_secret_basic`.
    pub auth_method: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterResponse {
    pub client_id: String,
    pub client_secret: Option<Secret>,
}

/// `POST /authorize`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeRequest {
    pub client_id: String,
    pub redirect_uri: String,
    pub state: Option<String>,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub response_type: String,
    pub resource: Option<String>,
}

impl std::fmt::Debug for AuthorizeRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthorizeRequest")
            .field("client_id", &self.client_id)
            .field("response_type", &self.response_type)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeResponse {
    /// Names this request in [`CodeRequest`]; only the sign-in page has it.
    pub request_id: String,
    pub client_name: String,
    /// The host this request redirects to, and whether we recognise it.
    pub redirect_host: String,
    pub host_kind: McpHostKind,
    /// Unix seconds.
    pub expires_at: i64,
}

impl std::fmt::Debug for AuthorizeResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthorizeResponse")
            .field("client_name", &self.client_name)
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

/// `POST /authorize/code`: the code the user pasted on the sign-in page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeRequest {
    pub request_id: String,
    pub code: Secret,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeState {
    Approved,
    /// Not the current code: mistyped, used, cancelled or expired.
    WrongCode,
    /// The sign-in request itself is gone.
    Expired,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeResponse {
    pub status: CodeState,
    /// Holds the authorization code.
    pub redirect_to: Option<Secret>,
}

/// `POST /token`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRequest {
    pub grant_type: String,
    pub code: Option<Secret>,
    pub redirect_uri: Option<String>,
    pub code_verifier: Option<Secret>,
    pub refresh_token: Option<Secret>,
    pub client_id: String,
    pub client_secret: Option<Secret>,
    pub resource: Option<String>,
}

impl std::fmt::Debug for TokenRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenRequest")
            .field("grant_type", &self.grant_type)
            .field("client_id", &self.client_id)
            .finish_non_exhaustive()
    }
}

/// The public process re-emits these fields in snake_case.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenResponse {
    pub access_token: Secret,
    pub token_type: String,
    pub expires_in: i64,
    pub refresh_token: Secret,
    pub scope: String,
}

/// An OAuth error. The internal route answers 401 for `invalid_client`, 429 for
/// `temporarily_unavailable`, 503 for `server_error`, else 400, with this body.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthError {
    pub error: String,
    pub error_description: String,
    pub redirect_to: Option<String>,
}

impl std::fmt::Debug for OAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthError")
            .field("error", &self.error)
            .field("error_description", &self.error_description)
            .finish_non_exhaustive()
    }
}

/// `POST /introspect`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntrospectRequest {
    pub access_token: Secret,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntrospectResponse {
    pub active: bool,
    pub client_name: Option<String>,
}

/// `POST /call`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRequest {
    pub access_token: Secret,
    pub tool: String,
    pub arguments: serde_json::Value,
}

impl std::fmt::Debug for CallRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CallRequest")
            .field("tool", &self.tool)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallResponse {
    pub ok: bool,
    pub result: Option<serde_json::Value>,
    /// Shown to the app when `ok` is false.
    pub message: Option<String>,
}

impl std::fmt::Debug for CallResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CallResponse")
            .field("ok", &self.ok)
            .finish_non_exhaustive()
    }
}

/// `GET /meta`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetaResponse {
    /// `https://host[:port]`, no path. `None` until the address is known.
    pub public_origin: Option<String>,
    pub instance_id: String,
}

/// The first line the daemon writes to the child's stdin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServeStdinConfig {
    /// `http://127.0.0.1:<daemon port>`, no path.
    pub daemon_url: String,
    pub secret: Secret,
    /// The port the public server listens on (127.0.0.1 only).
    pub port: u16,
    /// Header naming the real client address; `None` = use the peer address.
    pub client_ip_header: Option<String>,
}

/// One stdout line from the child.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChildEvent {
    Listening,
    Error { code: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_never_shows_tokens_but_serde_keeps_them() {
        let response = TokenResponse {
            access_token: Secret::new("at-123".to_string()),
            token_type: "Bearer".to_string(),
            expires_in: 3600,
            refresh_token: Secret::new("rt-456".to_string()),
            scope: "vibestation".to_string(),
        };
        let debug = format!("{response:?}");
        assert!(!debug.contains("at-123") && !debug.contains("rt-456"));
        let wire = serde_json::to_value(&response).unwrap();
        assert_eq!(wire["accessToken"], "at-123");
        assert_eq!(wire["refreshToken"], "rt-456");
    }
}
