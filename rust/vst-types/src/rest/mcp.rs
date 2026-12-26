//! `/api/mcp*` wire shapes (MCP server settings, connected apps, approvals).
//! Mirrored in `web-ui/src/api/types.ts`.
//!
//! All times are unix **seconds**. No type here holds a token; the ones that
//! carry a secret, a login URL or a match code redact it in `Debug`.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::rest::doctor::DoctorHintDto;
use crate::rest::mobile_auth::CloudflaredBinary;

/// What a connected app may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpAccess {
    Read,
    ControlAsk,
    Full,
}

impl McpAccess {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::ControlAsk => "control_ask",
            Self::Full => "full",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "read" => Some(Self::Read),
            "control_ask" => Some(Self::ControlAsk),
            "full" => Some(Self::Full),
            _ => None,
        }
    }
}

/// How the public endpoint is reached.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpAddressKind {
    #[default]
    Tailscale,
    CloudflareNamed,
    CloudflareQuick,
    Custom,
    Local,
}

impl McpAddressKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tailscale => "tailscale",
            Self::CloudflareNamed => "cloudflare_named",
            Self::CloudflareQuick => "cloudflare_quick",
            Self::Custom => "custom",
            Self::Local => "local",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "tailscale" => Some(Self::Tailscale),
            "cloudflare_named" => Some(Self::CloudflareNamed),
            "cloudflare_quick" => Some(Self::CloudflareQuick),
            "custom" => Some(Self::Custom),
            "local" => Some(Self::Local),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpState {
    #[default]
    Off,
    Starting,
    On,
    Setup,
    Down,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpProblemCode {
    HelperMissing,
    NeedsSignIn,
    SigningIn,
    SignedOut,
    FunnelNotAllowed,
    NeedsMachineAuth,
    HttpsNotEnabled,
    CloudflaredMissing,
    CloudflaredOutdated,
    TokenRejected,
    PortInUse,
    Unreachable,
    Disconnected,
    TunnelStopped,
    Internal,
}

#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProblem {
    pub code: McpProblemCode,
    /// The UI writes its own sentence per code and shows this text only for
    /// `internal`.
    pub message: String,
    pub since: i64,
    pub admin_url: Option<String>,
}

/// Whether the app's redirect host is one we recognise.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpHostKind {
    Known,
    Local,
    Unknown,
}

impl McpHostKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Known => "known",
            Self::Local => "local",
            Self::Unknown => "unknown",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "known" => Some(Self::Known),
            "local" => Some(Self::Local),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

/// An agent that an app started or messaged and that is waiting for an approval.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpWaitingAgent {
    pub session_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpApp {
    pub client_id: String,
    pub name: String,
    pub redirect_host: String,
    pub host_kind: McpHostKind,
    pub access: McpAccess,
    pub created_at: i64,
    /// Equals `created_at` until the app first uses its access.
    pub last_used_at: i64,
    pub expires_at: i64,
    /// The public address changed since this app last connected.
    pub has_old_address: bool,
    pub waiting_agents: Vec<McpWaitingAgent>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPendingRequest {
    pub id: String,
    pub client_name: String,
    pub redirect_host: String,
    pub host_kind: McpHostKind,
    /// The match code shown on both screens.
    pub code: String,
    pub preselect: McpAccess,
    pub created_at: i64,
    pub expires_at: i64,
}

impl std::fmt::Debug for McpPendingRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpPendingRequest")
            .field("id", &"[redacted]")
            .field("client_name", &self.client_name)
            .field("redirect_host", &self.redirect_host)
            .field("host_kind", &self.host_kind)
            .field("code", &"[redacted]")
            .field("preselect", &self.preselect)
            .field("created_at", &self.created_at)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// The full MCP snapshot (`GET /api/mcp`, `mcp:changed`).
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub state: McpState,
    pub problem: Option<McpProblem>,
    pub kind: McpAddressKind,
    /// Ends in `/mcp`.
    pub public_url: Option<String>,
    /// `http://127.0.0.1:<port>`, no path.
    pub local_url: String,
    pub port: u16,
    pub next_free_port: Option<u16>,
    pub hostname: Option<String>,
    pub custom_url: Option<String>,
    pub token_saved: bool,
    pub device_name: String,
    pub address_changed: bool,
    pub last_reached_at: Option<i64>,
    pub apps: Vec<McpApp>,
    pub pending: Vec<McpPendingRequest>,
    pub cloudflared: Option<CloudflaredBinary>,
    pub install_hint: Option<DoctorHintDto>,
    /// `std::env::consts::OS`; set with `install_hint`.
    pub host_os: Option<String>,
}

/// `GET /api/mcp`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatusResponse {
    pub status: McpStatus,
    pub can_manage: bool,
}

/// `POST /api/mcp/enable`.
#[skip_serializing_none]
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpEnableBody {
    pub kind: McpAddressKind,
    pub hostname: Option<String>,
    pub tunnel_token: Option<String>,
    pub custom_url: Option<String>,
    pub port: Option<u16>,
}

impl std::fmt::Debug for McpEnableBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpEnableBody")
            .field("kind", &self.kind)
            .field("hostname", &self.hostname)
            .field(
                "tunnel_token",
                &self.tunnel_token.as_ref().map(|_| "[redacted]"),
            )
            .field("custom_url", &self.custom_url)
            .field("port", &self.port)
            .finish()
    }
}

/// `POST /api/mcp/retry`.
#[skip_serializing_none]
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRetryBody {
    pub tunnel_token: Option<String>,
    pub port: Option<u16>,
}

impl std::fmt::Debug for McpRetryBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpRetryBody")
            .field(
                "tunnel_token",
                &self.tunnel_token.as_ref().map(|_| "[redacted]"),
            )
            .field("port", &self.port)
            .finish()
    }
}

/// `POST /api/mcp/sign-in`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSignInResult {
    pub login_url: String,
}

impl std::fmt::Debug for McpSignInResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpSignInResult")
            .field("login_url", &"[redacted]")
            .finish()
    }
}

/// `POST …/requests/:id/approve` and `PATCH /api/mcp/apps/:clientId`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAccessBody {
    pub access: McpAccess,
}
