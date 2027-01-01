//! Permission HTTP handlers and shared validation/snapshot helpers.
//!
//! Stateless HTTP handler layer; storage lives in `vst-store` and resolution
//! lives in `vst-agents::permissions`.

use vst_agents::permissions::{
    clamp, launch_decision, resolve, resolve_for_session, BrokerError, LaunchKind,
};
use vst_agents::plugin::AgentPlugin;
use vst_agents::registry::resolve_plugin;
use vst_lifecycle::channel::session_channel;
use vst_store::StoreHandle;
use vst_types::domain::SessionRecord;
use vst_types::{
    parse_tool_kind, AskSupport, Channel, LaunchDecision, PermissionAnswerChoice,
    PermissionChangeResult, PermissionChoice, PermissionLevel, ServerEvent, SessionPermissions,
    SessionType,
};

use crate::sessions::{find_session_context, find_worktree_context, SessionContext, SessionRoutes};
use crate::worktrees::serialize_worktree_json_with_store;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PermissionRouteError {
    NotFound(String),
    AskUnsupported(String),
    AlreadyAnswered(String),
    ChoiceNotOffered(String),
    AgentCaller(String),
    SessionBusy(String),
    AwaitingApproval(String),
    Validation(String),
    Internal(String),
}

/// Permission base id for a `SessionContext` (Key Decision 4):
/// `Some(worktree.id)` for worktree sessions, `Some("vibe:<id>")` for Vibe
/// chats, `None` for direct sessions and global drafts.
pub fn permission_base_id(ctx: &SessionContext) -> Option<String> {
    match ctx {
        SessionContext::Worktree {
            session, worktree, ..
        } => session.home.permission_base_id(Some(&worktree.id)),
        SessionContext::Vibe { session, .. } | SessionContext::Direct { session, .. } => {
            session.home.permission_base_id(None)
        }
        SessionContext::Global { .. } => None,
    }
}

fn session_and_base<'a>(
    ctx: &'a SessionContext,
    session_id: &str,
) -> Result<(&'a vst_types::SessionRecord, Option<String>), PermissionRouteError> {
    match ctx {
        SessionContext::Direct { session, .. }
        | SessionContext::Worktree { session, .. }
        | SessionContext::Vibe { session, .. } => Ok((session, permission_base_id(ctx))),
        SessionContext::Global { .. } => Err(PermissionRouteError::NotFound(format!(
            "Session '{session_id}' not found"
        ))),
    }
}

/// The 409 text for an explicit-Ask agent whose mode (so its harness) was deleted.
pub const DELETED_MODE_ASK_MESSAGE: &str =
    "This agent's mode was deleted. Set this agent to Auto-approve.";

/// Format the user-facing 409 `PERMISSION_ASK_UNSUPPORTED` message.
pub fn format_ask_unsupported_message(plugin: &dyn AgentPlugin, channel: Channel) -> String {
    format_ask_unsupported_message_for(plugin, channel, false)
}

/// As [`format_ask_unsupported_message`]. An agent caller cannot choose
/// Auto-approve (only a person can), so its text says that instead.
pub fn format_ask_unsupported_message_for(
    plugin: &dyn AgentPlugin,
    channel: Channel,
    agent_caller: bool,
) -> String {
    match plugin.ask_support(channel) {
        AskSupport::Supported => String::new(),
        // Not a "can't ask": the check is still running. Retrying settles it.
        AskSupport::Pending { reason } => reason.to_string(),
        AskSupport::Unsupported { reason } => {
            let mut msg = if agent_caller {
                format!("{reason} A person must set this agent to Auto-approve")
            } else {
                format!("{reason} Set this agent to Auto-approve")
            };
            if channel != Channel::Tmux
                && matches!(plugin.ask_support(Channel::Tmux), AskSupport::Supported)
            {
                msg.push_str(" or use Terminal");
            }
            msg.push('.');
            msg
        }
    }
}

/// Validate and clamp permissions for a NEW agent launch BEFORE creating any
/// worktree, project, or session.
///
/// Returns `(choice_to_persist, clamped)`.
pub async fn validate_new_launch_permissions(
    store: &StoreHandle,
    caller_session_id: Option<&str>,
    requested_choice: PermissionChoice,
    worktree_id: Option<&str>,
    plugin: &dyn AgentPlugin,
    channel: Channel,
) -> Result<(PermissionChoice, bool), PermissionRouteError> {
    let worktree_choice = match worktree_id {
        Some(wt_id) => store
            .get_worktree_permission_choice(wt_id)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?,
        None => PermissionChoice::Inherit,
    };
    let global_level = store
        .get_global_permission_level()
        .await
        .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

    let pre_clamp = resolve(requested_choice, worktree_choice, global_level);

    let mut stored_choice = requested_choice;
    let mut clamped = false;
    if let Some(caller_id) = caller_session_id {
        let caller_base_id = find_session_context(store, caller_id)
            .await
            .as_ref()
            .and_then(permission_base_id);
        let caller_effective = resolve_for_session(store, caller_id, caller_base_id.as_deref())
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
        let clamped_level = clamp(caller_effective.level, pre_clamp.level);
        if caller_effective.level == PermissionLevel::Ask {
            // An Ask caller writes Ask as the child's own setting.
            stored_choice = PermissionChoice::Ask;
            if pre_clamp.level != clamped_level {
                clamped = true;
            }
        }
    }

    let final_effective = resolve(stored_choice, worktree_choice, global_level);
    if launch_decision(
        final_effective,
        plugin.ask_support(channel),
        LaunchKind::New,
    ) == LaunchDecision::Refuse
    {
        return Err(PermissionRouteError::AskUnsupported(
            format_ask_unsupported_message_for(plugin, channel, caller_session_id.is_some()),
        ));
    }

    Ok((stored_choice, clamped))
}

/// Validate permissions when moving/relaunching an existing agent (channel
/// switch, Start fresh) where `LaunchDecision::Refuse` must block before
/// teardown.
pub async fn validate_relaunch_permissions(
    store: &StoreHandle,
    session_id: &str,
    worktree_id: Option<&str>,
    plugin: &dyn AgentPlugin,
    channel: Channel,
    current_support: Option<AskSupport>,
) -> Result<(), PermissionRouteError> {
    let effective = resolve_for_session(store, session_id, worktree_id)
        .await
        .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
    // Inherited-Ask agents that are currently really asking must be refused
    // before teardown when moving to an Ask-unsupported target; ones that are
    // already auto-approving (or whose mode was deleted) continue on Auto.
    let kind = match current_support {
        Some(AskSupport::Supported) => LaunchKind::New,
        _ => LaunchKind::Relaunch,
    };
    if launch_decision(effective, plugin.ask_support(channel), kind) == LaunchDecision::Refuse {
        return Err(PermissionRouteError::AskUnsupported(
            format_ask_unsupported_message(plugin, channel),
        ));
    }
    Ok(())
}

impl SessionRoutes {
    pub(crate) fn current_ask_support(&self, session: &SessionRecord) -> Option<AskSupport> {
        if session.r#type != SessionType::Agent {
            return None;
        }
        let setup = self.resolve_session_setup(session);
        if !setup.harness_known {
            return None;
        }
        let channel = session_channel(session.channel, Some(session.use_tmux));
        Some(resolve_plugin(setup.cli).ask_support(channel))
    }
    /// What Ask does not cover for this session's harness/channel, only when
    /// Ask is supported there (an unsupported cell shows its reason instead).
    fn compute_ask_caveat(&self, session: &SessionRecord) -> Option<String> {
        if session.r#type != SessionType::Agent {
            return None;
        }
        let setup = self.resolve_session_setup(session);
        if !setup.harness_known {
            return None;
        }
        let channel = session_channel(session.channel, Some(session.use_tmux));
        let plugin = resolve_plugin(setup.cli);
        (plugin.ask_support(channel) == AskSupport::Supported)
            .then(|| plugin.ask_caveat(channel).map(str::to_string))
            .flatten()
    }
    fn compute_cannot_ask_reason(
        &self,
        session: &SessionRecord,
        effective_level: PermissionLevel,
    ) -> Option<String> {
        if effective_level != PermissionLevel::Ask {
            return None;
        }
        if session.r#type == SessionType::Agent {
            let setup = self.resolve_session_setup(session);
            if setup.harness_known {
                let channel = session_channel(session.channel, Some(session.use_tmux));
                resolve_plugin(setup.cli)
                    .ask_support(channel)
                    .unsupported_reason()
                    .map(str::to_string)
            } else {
                Some("This agent's mode was deleted.".to_string())
            }
        } else {
            Some("Only agent sessions can ask for approval.".to_string())
        }
    }

    async fn build_snapshot_for_session(
        &self,
        session: &SessionRecord,
        worktree_id: Option<&str>,
        bump_rev: bool,
    ) -> Result<SessionPermissions, PermissionRouteError> {
        let permission_choice = self
            .store
            .get_session_permission_choice(&session.id)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
        let effective = resolve_for_session(&self.store, &session.id, worktree_id)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
        let allowed_kinds = self
            .store
            .list_allowed_kinds(&session.id)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
        let cannot_ask_reason = self.compute_cannot_ask_reason(session, effective.level);
        let ask_caveat = self.compute_ask_caveat(session);
        let pending = self
            .json_registry
            .get(&session.id)
            .map(|s| s.permission_broker().snapshot())
            .unwrap_or_default();
        let rev = if bump_rev {
            self.store.next_permission_rev(&session.id)
        } else {
            self.store.current_permission_rev(&session.id)
        };
        let channel = session_channel(session.channel, Some(session.use_tmux));
        let is_live_terminal_agent = session.r#type == SessionType::Agent
            && channel != Channel::Json
            && !matches!(
                session.lifecycle.state,
                vst_types::LifecycleState::Done
                    | vst_types::LifecycleState::Exited
                    | vst_types::LifecycleState::NotStarted
                    | vst_types::LifecycleState::Drafting
            );
        let needs_restart = if is_live_terminal_agent {
            let launched = self
                .store
                .get_launched_permission_level(&session.id)
                .await
                .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
            let target_run_level =
                if effective.level == PermissionLevel::Ask && cannot_ask_reason.is_none() {
                    PermissionLevel::Ask
                } else {
                    PermissionLevel::AutoApprove
                };
            launched.and_then(|l| (l != target_run_level).then_some(true))
        } else {
            None
        };
        let (started_by, started_by_host) = self
            .store
            .mcp_session(&session.id)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?
            .map_or((None, None), |row| (Some(row.client_name), row.host_kind));
        Ok(SessionPermissions {
            session_id: session.id.clone(),
            rev,
            permission_choice,
            effective,
            cannot_ask_reason,
            ask_caveat,
            allowed_kinds,
            pending,
            needs_restart,
            started_by,
            started_by_host,
        })
    }

    /// Broadcast `session:permissions` for every agent in `worktree_id` (or
    /// every agent globally when `worktree_id` is `None`) and return
    /// `(cannot_ask, waiting)`.
    pub async fn broadcast_permission_impact(
        &self,
        worktree_id: Option<&str>,
    ) -> Result<(usize, usize), PermissionRouteError> {
        let projects = self.store.get_all_projects().await;
        let mut cannot_ask = 0usize;
        let mut waiting = 0usize;
        for project in projects {
            for wt in &project.worktrees {
                if let Some(target_wt) = worktree_id {
                    if wt.id != target_wt {
                        continue;
                    }
                }
                for session in &wt.sessions {
                    if session.r#type != SessionType::Agent || session.archived_at.is_some() {
                        continue;
                    }
                    if let Ok(snap) = self
                        .build_snapshot_for_session(session, Some(&wt.id), true)
                        .await
                    {
                        if snap.cannot_ask_reason.is_some() {
                            cannot_ask += 1;
                        }
                        waiting += snap.pending.len();
                        self.broadcaster.send(ServerEvent::SessionPermissions(snap));
                    }
                }
            }
            if worktree_id.is_none() {
                for session in &project.direct_sessions {
                    if session.r#type != SessionType::Agent || session.archived_at.is_some() {
                        continue;
                    }
                    if let Ok(snap) = self.build_snapshot_for_session(session, None, true).await {
                        if snap.cannot_ask_reason.is_some() {
                            cannot_ask += 1;
                        }
                        waiting += snap.pending.len();
                        self.broadcaster.send(ServerEvent::SessionPermissions(snap));
                    }
                }
            }
        }
        for vibe in self.store.get_all_vibes().await {
            let vibe_base = format!("vibe:{}", vibe.id);
            if let Some(target_base) = worktree_id {
                if vibe_base != target_base {
                    continue;
                }
            }
            for session in &vibe.chats {
                if session.r#type != SessionType::Agent || session.archived_at.is_some() {
                    continue;
                }
                if let Ok(snap) = self
                    .build_snapshot_for_session(session, Some(&vibe_base), true)
                    .await
                {
                    if snap.cannot_ask_reason.is_some() {
                        cannot_ask += 1;
                    }
                    waiting += snap.pending.len();
                    self.broadcaster.send(ServerEvent::SessionPermissions(snap));
                }
            }
        }
        Ok((cannot_ask, waiting))
    }

    /// `GET /sessions/:id/permissions`.
    pub async fn get_session_permissions(
        &self,
        session_id: &str,
    ) -> Result<SessionPermissions, PermissionRouteError> {
        let Some(ctx) = find_session_context(&self.store, session_id).await else {
            return Err(PermissionRouteError::NotFound(format!(
                "Session '{session_id}' not found"
            )));
        };

        let (session, worktree_id) = session_and_base(&ctx, session_id)?;

        self.build_snapshot_for_session(session, worktree_id.as_deref(), false)
            .await
    }

    /// `PATCH /sessions/:id/permissions`.
    pub async fn patch_session_permissions(
        &self,
        session_id: &str,
        choice: PermissionChoice,
        caller_session_id: Option<&str>,
    ) -> Result<SessionPermissions, PermissionRouteError> {
        let Some(ctx) = find_session_context(&self.store, session_id).await else {
            return Err(PermissionRouteError::NotFound(format!(
                "Session '{session_id}' not found"
            )));
        };

        let (session, worktree_id) = session_and_base(&ctx, session_id)?;
        let session = session.clone();

        let current_effective =
            resolve_for_session(&self.store, session_id, worktree_id.as_deref())
                .await
                .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

        let worktree_choice = match worktree_id.as_deref() {
            Some(wt_id) => self
                .store
                .get_worktree_permission_choice(wt_id)
                .await
                .map_err(|e| PermissionRouteError::Internal(e.to_string()))?,
            None => PermissionChoice::Inherit,
        };
        let global_level = self
            .store
            .get_global_permission_level()
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
        let new_effective = resolve(choice, worktree_choice, global_level);

        if caller_session_id.is_some() && new_effective.level < current_effective.level {
            return Err(PermissionRouteError::AgentCaller(
                "Only a person can do this.".to_string(),
            ));
        }

        if new_effective.level == PermissionLevel::Ask {
            if session.r#type != SessionType::Agent {
                return Err(PermissionRouteError::AskUnsupported(
                    "Only agent sessions can ask for approval.".to_string(),
                ));
            }
            let setup = self.resolve_session_setup(&session);
            if !setup.harness_known {
                return Err(PermissionRouteError::AskUnsupported(
                    "This agent's mode was deleted.".to_string(),
                ));
            }
            let channel = session_channel(session.channel, Some(session.use_tmux));
            let plugin = resolve_plugin(setup.cli);
            if plugin.ask_support(channel) != AskSupport::Supported {
                return Err(PermissionRouteError::AskUnsupported(
                    format_ask_unsupported_message(plugin.as_ref(), channel),
                ));
            }
        }

        self.store
            .set_session_permission_choice(session_id, choice)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

        // Agent-level change to Auto re-evaluates open cards.
        if new_effective.level == PermissionLevel::AutoApprove {
            if let Some(json_session) = self.json_registry.get(session_id) {
                json_session.permission_broker().re_evaluate_pending().await;
            }
        }

        let snap = self
            .build_snapshot_for_session(&session, worktree_id.as_deref(), true)
            .await?;
        self.broadcaster
            .send(ServerEvent::SessionPermissions(snap.clone()));
        Ok(snap)
    }

    /// `POST /sessions/:id/permissions/requests/:requestId/answer`.
    pub async fn answer_session_permission(
        &self,
        session_id: &str,
        request_id: &str,
        choice: PermissionAnswerChoice,
        caller_session_id: Option<&str>,
    ) -> Result<SessionPermissions, PermissionRouteError> {
        if caller_session_id.is_some() {
            return Err(PermissionRouteError::AgentCaller(
                "Only a person can do this.".to_string(),
            ));
        }

        let Some(ctx) = find_session_context(&self.store, session_id).await else {
            return Err(PermissionRouteError::NotFound(format!(
                "Session '{session_id}' not found"
            )));
        };
        let (session, worktree_id) = session_and_base(&ctx, session_id)?;
        let session = session.clone();

        let Some(json_session) = self.json_registry.get(session_id) else {
            return Err(PermissionRouteError::AlreadyAnswered(
                "Already answered.".to_string(),
            ));
        };

        let card = json_session
            .permission_broker()
            .answer(request_id, choice)
            .await
            .map_err(|e| match e {
                BrokerError::AlreadyAnswered => {
                    PermissionRouteError::AlreadyAnswered("Already answered.".to_string())
                }
                BrokerError::ChoiceNotOffered => PermissionRouteError::ChoiceNotOffered(
                    "That answer isn't available for this request.".to_string(),
                ),
            })?;

        json_session.emit_permission_outcome(choice, card.kind, &card.title, &card.tool_call_id);

        let snap = self
            .build_snapshot_for_session(&session, worktree_id.as_deref(), true)
            .await?;
        self.broadcaster
            .send(ServerEvent::SessionPermissions(snap.clone()));
        Ok(snap)
    }

    /// `DELETE /sessions/:id/permissions/allowed/:kind`.
    pub async fn delete_session_allowed_kind(
        &self,
        session_id: &str,
        kind_str: &str,
    ) -> Result<SessionPermissions, PermissionRouteError> {
        let Some(kind) = parse_tool_kind(kind_str) else {
            return Err(PermissionRouteError::Validation(format!(
                "Invalid tool kind '{kind_str}'"
            )));
        };
        let Some(ctx) = find_session_context(&self.store, session_id).await else {
            return Err(PermissionRouteError::NotFound(format!(
                "Session '{session_id}' not found"
            )));
        };
        let (session, worktree_id) = session_and_base(&ctx, session_id)?;
        let session = session.clone();

        self.store
            .remove_allowed_kind(session_id, kind)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

        let snap = self
            .build_snapshot_for_session(&session, worktree_id.as_deref(), true)
            .await?;
        self.broadcaster
            .send(ServerEvent::SessionPermissions(snap.clone()));
        Ok(snap)
    }

    /// `PATCH /worktrees/:id/permissions`.
    pub async fn patch_worktree_permissions(
        &self,
        worktree_id: &str,
        choice: PermissionChoice,
        caller_session_id: Option<&str>,
    ) -> Result<PermissionChangeResult, PermissionRouteError> {
        let Some((project, wt)) = find_worktree_context(&self.store, worktree_id).await else {
            return Err(PermissionRouteError::NotFound(format!(
                "Worktree '{worktree_id}' not found"
            )));
        };

        let old_choice = self
            .store
            .get_worktree_permission_choice(worktree_id)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
        let global_level = self
            .store
            .get_global_permission_level()
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

        let old_eff = resolve(PermissionChoice::Inherit, old_choice, global_level);
        let new_eff = resolve(PermissionChoice::Inherit, choice, global_level);
        if caller_session_id.is_some() && new_eff.level < old_eff.level {
            return Err(PermissionRouteError::AgentCaller(
                "Only a person can do this.".to_string(),
            ));
        }

        self.store
            .set_worktree_permission_choice(worktree_id, choice)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

        let wt_json = serialize_worktree_json_with_store(&self.store, &project.id, &wt).await;
        self.broadcaster
            .send(ServerEvent::WorktreeUpdated { worktree: wt_json });

        let (cannot_ask, waiting) = self.broadcast_permission_impact(Some(worktree_id)).await?;
        Ok(PermissionChangeResult {
            permission_choice: choice,
            cannot_ask,
            waiting,
        })
    }

    /// `PATCH /vibes/:id/permissions`.
    pub async fn patch_vibe_permissions(
        &self,
        vibe_id: &str,
        choice: PermissionChoice,
        caller_session_id: Option<&str>,
    ) -> Result<PermissionChangeResult, PermissionRouteError> {
        let Some(_vibe) = self.store.get_vibe(vibe_id).await else {
            return Err(PermissionRouteError::NotFound(format!(
                "Vibe '{vibe_id}' not found"
            )));
        };

        let base_id = format!("vibe:{vibe_id}");
        let old_choice = self
            .store
            .get_worktree_permission_choice(&base_id)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
        let global_level = self
            .store
            .get_global_permission_level()
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

        let old_eff = resolve(PermissionChoice::Inherit, old_choice, global_level);
        let new_eff = resolve(PermissionChoice::Inherit, choice, global_level);
        if caller_session_id.is_some() && new_eff.level < old_eff.level {
            return Err(PermissionRouteError::AgentCaller(
                "Only a person can do this.".to_string(),
            ));
        }

        self.store
            .set_worktree_permission_choice(&base_id, choice)
            .await
            .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;

        let (cannot_ask, waiting) = self.broadcast_permission_impact(Some(&base_id)).await?;
        Ok(PermissionChangeResult {
            permission_choice: choice,
            cannot_ask,
            waiting,
        })
    }

    /// `POST /sessions/:id/permissions/restart`.
    pub async fn restart_terminal_permissions(
        &self,
        session_id: &str,
        caller_session_id: Option<&str>,
    ) -> Result<SessionPermissions, PermissionRouteError> {
        if caller_session_id.is_some() {
            return Err(PermissionRouteError::AgentCaller(
                "Only a person can do this.".to_string(),
            ));
        }

        let Some(ctx) = find_session_context(&self.store, session_id).await else {
            return Err(PermissionRouteError::NotFound(format!(
                "Session '{session_id}' not found"
            )));
        };
        let (session, worktree_id) = session_and_base(&ctx, session_id)?;
        let session = session.clone();

        let channel = session_channel(session.channel, Some(session.use_tmux));
        if session.r#type != SessionType::Agent || channel == Channel::Json {
            return Err(PermissionRouteError::Validation(
                "Only Terminal agent sessions can be restarted here.".to_string(),
            ));
        }

        if self
            .is_terminal_awaiting_approval(&session, worktree_id.as_deref())
            .await
        {
            return Err(PermissionRouteError::AwaitingApproval(
                "Waiting for approval in the terminal.".to_string(),
            ));
        }

        if session.lifecycle.state == vst_types::LifecycleState::Working {
            return Err(PermissionRouteError::SessionBusy(
                "Wait for the agent to finish first.".to_string(),
            ));
        }

        // The relaunch below must be able to honour the level: refuse BEFORE the
        // running agent is killed (the same decision `resume_session` will make).
        if session.r#type == SessionType::Agent {
            let setup = self.resolve_session_setup(&session);
            if setup.harness_known {
                validate_relaunch_permissions(
                    &self.store,
                    session_id,
                    worktree_id.as_deref(),
                    resolve_plugin(setup.cli).as_ref(),
                    channel,
                    None,
                )
                .await?;
            } else {
                // Same decision `resume_spawn` makes for a deleted mode.
                let effective =
                    resolve_for_session(&self.store, session_id, worktree_id.as_deref())
                        .await
                        .map_err(|e| PermissionRouteError::Internal(e.to_string()))?;
                if launch_decision(
                    effective,
                    AskSupport::Unsupported {
                        reason: "This agent's mode was deleted.",
                    },
                    LaunchKind::Relaunch,
                ) == LaunchDecision::Refuse
                {
                    return Err(PermissionRouteError::AskUnsupported(
                        DELETED_MODE_ASK_MESSAGE.to_string(),
                    ));
                }
            }
        }

        if session.use_tmux {
            let tmux = self.tmux.clone();
            let tmux_name = session.tmux_name.clone();
            let _ = tokio::task::spawn_blocking(move || tmux.kill_session(&tmux_name)).await;
        } else {
            if let Some(h) = self.live.remove_direct_pty(session_id) {
                h.kill();
            }
        }

        self.resume_session(session_id).await.map_err(|e| match e {
            crate::sessions::ResumeError::NotFound(m) => PermissionRouteError::NotFound(m),
            crate::sessions::ResumeError::AskUnsupported(m) => {
                PermissionRouteError::AskUnsupported(m)
            }
            other => {
                tracing::warn!(session_id, error = ?other, "terminal restart failed to resume");
                PermissionRouteError::Internal("Couldn't restart the session.".to_string())
            }
        })?;

        let updated_ctx = find_session_context(&self.store, session_id)
            .await
            .ok_or_else(|| {
                PermissionRouteError::NotFound(format!("Session '{session_id}' not found"))
            })?;
        let (updated_session, _) = session_and_base(&updated_ctx, session_id)?;
        let updated_session = updated_session.clone();

        let snap = self
            .build_snapshot_for_session(&updated_session, worktree_id.as_deref(), true)
            .await?;
        self.broadcaster
            .send(ServerEvent::SessionPermissions(snap.clone()));
        Ok(snap)
    }
}
