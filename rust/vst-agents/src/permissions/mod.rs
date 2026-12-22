//! Agent permission resolution and runtime helpers.

pub mod broker;
pub mod resolve;

pub use broker::{
    decide_auto_answer, BrokerError, BrokerOption, BrokerOptionKind, BrokerOutcome, BrokerRequest,
    HandleResult, PermissionBackend, PermissionBroker,
};
pub use resolve::{clamp, launch_decision, resolve, LaunchKind};

use vst_store::{StoreHandle, StoreResult};
use vst_types::{
    AskSupport, EffectivePermission, LaunchDecision, PermissionChoice, PermissionLevel,
};

/// Read agent → worktree → global from `store` and resolve the effective level.
pub async fn resolve_for_session(
    store: &StoreHandle,
    session_id: &str,
    worktree_id: Option<&str>,
) -> StoreResult<EffectivePermission> {
    let agent = store.get_session_permission_choice(session_id).await?;
    let worktree = match worktree_id {
        Some(wt_id) => store.get_worktree_permission_choice(wt_id).await?,
        None => PermissionChoice::Inherit,
    };
    let global = store.get_global_permission_level().await?;
    Ok(resolve(agent, worktree, global))
}

/// Extract the runtime [`PermissionLevel`] from a [`LaunchDecision`], or
/// `None` if the launch must be refused.
pub fn decision_level(decision: LaunchDecision) -> Option<PermissionLevel> {
    match decision {
        LaunchDecision::Run(level) => Some(level),
        LaunchDecision::RunAutoApproveCannotAsk => Some(PermissionLevel::AutoApprove),
        LaunchDecision::Refuse => None,
    }
}

/// Resolve and validate the runtime [`PermissionLevel`] for a launch path.
pub async fn resolve_launch_level(
    store: &StoreHandle,
    session_id: &str,
    worktree_id: Option<&str>,
    ask_support: AskSupport,
    kind: LaunchKind,
) -> Result<PermissionLevel, String> {
    let effective = resolve_for_session(store, session_id, worktree_id)
        .await
        .map_err(|e| format!("Failed to resolve permissions: {e}"))?;
    decision_level(launch_decision(effective, ask_support, kind)).ok_or_else(|| match ask_support {
        // A pending probe is retryable: say so ("Still checking ... try again").
        AskSupport::Pending { reason } => reason.to_string(),
        _ => "Agent cannot ask for approval on this channel.".to_string(),
    })
}

/// Resolve the [`AgentPlugin`] for a stored `mode_id` by reading `modes.json`.
/// Returns `None` if the mode is deleted or `modes.json` cannot be read.
pub async fn resolve_plugin_for_mode_id(
    mode_id: &str,
) -> Option<Box<dyn crate::plugin::AgentPlugin>> {
    let modes = crate::agent_setup::load_modes().await.ok()?;
    let mode = modes.into_iter().find(|m| m.id == mode_id)?;
    Some(crate::registry::resolve_plugin(mode.cli))
}

/// Resolve the [`AgentPlugin`] for a session via [`crate::agent_setup::resolve_agent_setup`].
/// Prefers `session.cli`, falling back to `modes.json` if `session.cli` is absent.
/// Returns `None` when the harness is unknown (modeless/deleted mode without `session.cli`).
pub async fn resolve_plugin_for_session(
    session: &vst_types::SessionRecord,
) -> Option<Box<dyn crate::plugin::AgentPlugin>> {
    if let Some(cli) = session.cli {
        return Some(crate::registry::resolve_plugin(cli));
    }
    let modes = crate::agent_setup::load_modes().await.ok()?;
    let setup = crate::agent_setup::resolve_agent_setup(session, &modes, None);
    setup
        .harness_known
        .then(|| crate::registry::resolve_plugin(setup.cli))
}

/// Build a full `SessionPermissions` snapshot and advance the session's
/// monotonic `rev`. Used by `SessionPermissions`'s live broker watcher; the
/// HTTP permission routes assemble their own snapshot
/// (`permission_routes.rs::build_snapshot_for_session`), because they also set
/// `needs_restart` and may skip the `rev` bump.
pub async fn build_session_permissions_snapshot(
    store: &StoreHandle,
    session_id: &str,
    worktree_id: Option<&str>,
    cannot_ask_reason: Option<String>,
    ask_caveat: Option<String>,
    broker: Option<&PermissionBroker>,
) -> StoreResult<vst_types::SessionPermissions> {
    let permission_choice = store.get_session_permission_choice(session_id).await?;
    let effective = resolve_for_session(store, session_id, worktree_id).await?;
    let allowed_kinds = store.list_allowed_kinds(session_id).await?;
    let pending = broker.map(|b| b.snapshot()).unwrap_or_default();
    let (started_by, started_by_host) = store
        .mcp_session(session_id)
        .await?
        .map_or((None, None), |row| (Some(row.client_name), row.host_kind));
    let rev = store.next_permission_rev(session_id);
    Ok(vst_types::SessionPermissions {
        session_id: session_id.to_string(),
        rev,
        permission_choice,
        effective,
        cannot_ask_reason,
        ask_caveat,
        allowed_kinds,
        pending,
        needs_restart: None,
        started_by,
        started_by_host,
    })
}
