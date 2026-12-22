//! The five address options, and the state the card shows for them.
//!
//! `runner.rs` keeps the facts ([`Facts`]); the state and problem are derived
//! from them here, so they can't drift apart.

pub mod cf_named;
pub mod cf_quick;
pub mod custom;
pub mod local;
pub mod probe;
pub mod tailscale;

use vst_types::rest::mcp::{McpAddressKind, McpProblemCode, McpState};

use probe::Health;

/// Something that keeps the address from working.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fault {
    pub code: McpProblemCode,
    pub message: String,
    pub admin_url: Option<String>,
}

impl Fault {
    pub fn new(code: McpProblemCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            admin_url: None,
        }
    }
}

/// The card state each problem belongs to.
pub fn state_of(code: McpProblemCode) -> McpState {
    use McpProblemCode as C;
    match code {
        C::NeedsSignIn
        | C::SigningIn
        | C::FunnelNotAllowed
        | C::NeedsMachineAuth
        | C::HttpsNotEnabled
        | C::CloudflaredMissing
        | C::CloudflaredOutdated => McpState::Setup,
        C::SignedOut | C::Disconnected | C::TunnelStopped => McpState::Down,
        C::HelperMissing | C::TokenRejected | C::PortInUse | C::Unreachable | C::Internal => {
            McpState::Error
        }
    }
}

/// What is known about a turned-on server.
#[derive(Debug)]
pub struct Facts<'a> {
    pub kind: McpAddressKind,
    pub server_listening: bool,
    /// The public server can't run.
    pub server_fault: Option<&'a Fault>,
    /// The helper or tunnel can't run.
    pub tunnel_fault: Option<&'a Fault>,
    pub origin: Option<&'a str>,
    pub health: Health,
}

pub fn derive(facts: &Facts<'_>) -> (McpState, Option<Fault>) {
    if let Some(fault) = facts.server_fault.or(facts.tunnel_fault) {
        return (state_of(fault.code), Some(fault.clone()));
    }
    if !facts.server_listening || facts.origin.is_none() {
        return (McpState::Starting, None);
    }
    if facts.kind == McpAddressKind::Local {
        return (McpState::On, None);
    }
    let fault = match facts.health {
        Health::Pending => return (McpState::Starting, None),
        Health::Reachable => return (McpState::On, None),
        Health::Unreachable => Fault::new(
            McpProblemCode::Unreachable,
            "The address isn't answering yet. vibe-station keeps checking.",
        ),
        Health::Lost => Fault::new(
            McpProblemCode::Disconnected,
            "The address stopped answering.",
        ),
    };
    (state_of(fault.code), Some(fault))
}
