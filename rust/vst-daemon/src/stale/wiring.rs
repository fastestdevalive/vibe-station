//! Daemon wiring for the stale sweeper: routes one session to the lifecycle
//! owner that must perform the write (plan `stale-needs-you-idle` Decision 2).
//!
//! The sweeper decides, the owners write. Each arm keeps the single-writer
//! rule: tmux agents go through `LifecyclePollerHandle::demote_stale`, Rich
//! Chat through the live session's CAS writer or, when unloaded, the
//! stored-row counterpart in `vst-agents`.

use std::sync::Arc;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_agents::json_agent_session::stale::demote_stale_unloaded;
use vst_agents::json_agent_session::JsonAgentSession;
use vst_lifecycle::lifecycle::{polls_tmux_pane, LifecyclePollerHandle};
use vst_store::StoreHandle;
use vst_types::{Broadcaster, Channel, SessionRecord};

use super::{BoxFuture, StaleDemoter};

/// Which lifecycle owner handles a session's demotion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    /// Rich Chat (`channel == "json"`): live session or stored row.
    Json,
    /// tmux agent: the lifecycle poller.
    Tmux,
    /// Direct-pty / anything else: never demoted.
    Skip,
}

/// Pure channel routing — the tmux arm is exactly `polls_tmux_pane` in
/// `vst-lifecycle` (JSON wins; otherwise a tmux-backed session is polled by the
/// lifecycle poller; a direct-pty session has no owner that could demote it).
#[must_use]
pub fn route(session: &SessionRecord) -> Route {
    if session.channel == Some(Channel::Json) {
        Route::Json
    } else if polls_tmux_pane(session) {
        Route::Tmux
    } else {
        Route::Skip
    }
}

/// The production [`StaleDemoter`]: three-way dispatch by channel.
pub struct DaemonStaleDemoter {
    store: StoreHandle,
    broadcaster: Broadcaster,
    registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
    lifecycle: Arc<LifecyclePollerHandle>,
}

impl std::fmt::Debug for DaemonStaleDemoter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DaemonStaleDemoter").finish_non_exhaustive()
    }
}

impl DaemonStaleDemoter {
    pub fn new(
        store: StoreHandle,
        broadcaster: Broadcaster,
        registry: Arc<JsonAgentRegistry<JsonAgentSession>>,
        lifecycle: Arc<LifecyclePollerHandle>,
    ) -> Self {
        Self {
            store,
            broadcaster,
            registry,
            lifecycle,
        }
    }
}

impl StaleDemoter for DaemonStaleDemoter {
    fn demote<'a>(
        &'a self,
        project_id: &'a str,
        session: &'a SessionRecord,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            match route(session) {
                Route::Json => match self.registry.get(&session.id) {
                    Some(live) => {
                        live.demote_stale(&session.lifecycle.last_transition_at)
                            .await
                    }
                    None => {
                        demote_stale_unloaded(
                            &self.store,
                            &self.broadcaster,
                            &session.home,
                            session,
                        )
                        .await
                    }
                },
                Route::Tmux => self.lifecycle.demote_stale(project_id, session).await,
                Route::Skip => false,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{route, Route};
    use vst_types::{Channel, LifecycleState, SessionLifecycle, SessionRecord, SessionType};

    fn session(channel: Option<Channel>, use_tmux: bool) -> SessionRecord {
        SessionRecord {
            id: "s1".into(),
            worktree_id: None,
            home: vst_types::HomeId::Project("p1".into()),
            is_main: false,
            sort_order: 0.0,
            r#type: SessionType::Agent,
            mode_id: None,
            mode_icon: None,
            account_id: None,
            name: None,
            name_source: None,
            tmux_name: "vst-s1".into(),
            use_tmux,
            channel,
            lifecycle: SessionLifecycle {
                state: LifecycleState::WaitingForHuman,
                reason: None,
                last_transition_at: "2026-01-01T00:00:00.000Z".into(),
            },
            transcript_ref: None,
            agent_chat_id: None,
            acp_session_id: None,
            model_override: None,
            pinned_at: None,
            initial_prompt: None,
            archived_at: None,
            handoff_summary: None,
            carry_over: None,
            draft_prompt: None,
            draft_config: None,
            parent_session_id: None,
            superseded_by: None,
            pr: None,
            last_activity_at: None,
            last_line: None,
            last_tool: None,
            dir: String::new(),
            cli: None,
            last_turn_ended_at: None,
            last_viewed_at: None,
        }
    }

    #[test]
    fn route_table() {
        assert_eq!(
            route(&session(None, true)),
            Route::Tmux,
            "tmux agent, channel None"
        );
        assert_eq!(
            route(&session(Some(Channel::Tmux), true)),
            Route::Tmux,
            "use_tmux + Channel::Tmux"
        );
        assert_eq!(
            route(&session(Some(Channel::Json), true)),
            Route::Json,
            "Channel::Json wins over use_tmux"
        );
        assert_eq!(
            route(&session(Some(Channel::Json), false)),
            Route::Json,
            "Channel::Json, use_tmux false"
        );
        assert_eq!(
            route(&session(None, false)),
            Route::Skip,
            "direct pty, channel None"
        );
        assert_eq!(
            route(&session(Some(Channel::Pty), false)),
            Route::Skip,
            "direct pty, Channel::Pty"
        );
    }
}
