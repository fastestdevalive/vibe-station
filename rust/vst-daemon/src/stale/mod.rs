//! Stale "Needs you" sweeper — asks each lifecycle owner to demote an agent
//! that has sat in `waiting_for_human` for `STALE_NEEDS_YOU_DAYS` to `idle`
//! (reason `stale`).
//!
//! **Requester, not a writer.** This module owns the rule, the cadence and the
//! overlap guard only; every lifecycle write stays with its owner
//! (`vst-lifecycle` for tmux agents, `json_agent_session` for Rich Chat),
//! reached through [`StaleDemoter`] (implemented by the daemon wiring). Every demoter
//! does a store compare-and-set on `(state, lastTransitionAt)` from the
//! snapshot the sweeper decided on, so a session that moved on is never
//! clobbered. See `.vibekit/feature-plans/wip/stale-needs-you-idle` Decisions 2
//! and 4.
//!
//! Cadence: once at boot (after boot recovery) and then every
//! [`SWEEP_INTERVAL`]; an in-flight run makes a second call a no-op.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use vst_store::StoreHandle;
use vst_types::{LifecycleState, SessionRecord, SessionType};

pub mod wiring;

/// How old a `waiting_for_human` agent must be before it is demoted.
pub const STALE_NEEDS_YOU_DAYS: i64 = 7;

/// One sweep every 10 minutes (after the immediate boot run).
pub const SWEEP_INTERVAL: Duration = Duration::from_secs(10 * 60);

/// Cap on the session ids a sweep logs (the count is always logged).
#[doc(hidden)]
pub const LOGGED_ID_CAP: usize = 20;

/// The ids a sweep puts in its log line: at most [`LOGGED_ID_CAP`] (a big
/// first boot must not emit one unbounded line; the count is logged apart).
#[doc(hidden)]
#[must_use]
pub fn logged_ids(demoted: &[String]) -> &[String] {
    &demoted[..demoted.len().min(LOGGED_ID_CAP)]
}

/// A boxed, `Send` future — the shape of the demoter seam.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Per-lifecycle-owner demotion. `true` means the owner applied the write
/// (and broadcast it); `false` means the row moved on, was released, was not
/// eligible, or is not demotable on that channel.
pub trait StaleDemoter: Send + Sync {
    fn demote<'a>(&'a self, project_id: &'a str, session: &'a SessionRecord)
        -> BoxFuture<'a, bool>;
}

/// The pure rule (Decision 5): an agent session still `waiting_for_human` at
/// least `threshold` before `now`.
///
/// Terminals, every other lifecycle state, archived sessions, and an
/// unparseable / empty / future `lastTransitionAt` are never stale.
#[must_use]
pub fn is_stale_needs_you(
    session: &SessionRecord,
    now: DateTime<Utc>,
    threshold: chrono::Duration,
) -> bool {
    if session.r#type != SessionType::Agent
        || session.lifecycle.state != LifecycleState::WaitingForHuman
        || session.lifecycle.reason.as_deref() == Some(vst_agents::json_agent_chat::APPROVAL_REASON)
        || session.archived_at.is_some()
    {
        return false;
    }
    let Ok(at) = DateTime::parse_from_rfc3339(&session.lifecycle.last_transition_at) else {
        return false;
    };
    now.signed_duration_since(at.with_timezone(&Utc)) >= threshold
}

/// Clears the in-flight flag on drop, so an early return or a panic can never
/// leave the sweeper wedged.
struct InFlightGuard<'a>(&'a AtomicBool);

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Handle to the stale sweeper.
pub struct StaleSweeperHandle {
    store: StoreHandle,
    demoter: Arc<dyn StaleDemoter>,
    in_flight: AtomicBool,
    threshold: chrono::Duration,
}

impl StaleSweeperHandle {
    pub fn new(store: StoreHandle, demoter: Arc<dyn StaleDemoter>) -> Self {
        Self {
            store,
            demoter,
            in_flight: AtomicBool::new(false),
            threshold: chrono::Duration::days(STALE_NEEDS_YOU_DAYS),
        }
    }

    /// One sweep. Returns the number of sessions demoted. A run already in
    /// flight makes this a no-op (0).
    pub async fn run_once(&self) -> usize {
        if self
            .in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return 0;
        }
        let _guard = InFlightGuard(&self.in_flight);
        let now = Utc::now();
        let projects = self.store.get_all_projects().await;
        let mut demoted: Vec<String> = Vec::new();
        for project in &projects {
            let sessions = project
                .worktrees
                .iter()
                .flat_map(|w| w.sessions.iter())
                .chain(project.direct_sessions.iter());
            for session in sessions {
                if !is_stale_needs_you(session, now, self.threshold) {
                    continue;
                }
                if self.demoter.demote(&project.id, session).await {
                    demoted.push(session.id.clone());
                }
            }
        }
        let vibes = self.store.get_all_vibes().await;
        for vibe in &vibes {
            for session in &vibe.chats {
                if !is_stale_needs_you(session, now, self.threshold) {
                    continue;
                }
                if self.demoter.demote(&vibe.id, session).await {
                    demoted.push(session.id.clone());
                }
            }
        }
        if !demoted.is_empty() {
            let shown = logged_ids(&demoted);
            tracing::info!(
                demoted = demoted.len(),
                session_ids = ?shown,
                "stale needs-you sweep"
            );
        }
        demoted.len()
    }

    /// Start the boot run plus the 10-minute sweep loop.
    pub fn start(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(SWEEP_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                self.run_once().await;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{is_stale_needs_you, STALE_NEEDS_YOU_DAYS};
    use chrono::{DateTime, Duration, Utc};
    use vst_types::{LifecycleState, SessionLifecycle, SessionRecord, SessionType};

    fn at(ts: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(ts)
            .expect("invariant: fixture timestamp is RFC3339")
            .with_timezone(&Utc)
    }

    fn session(state: LifecycleState, last_transition_at: &str) -> SessionRecord {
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
            use_tmux: true,
            channel: None,
            lifecycle: SessionLifecycle {
                state,
                reason: None,
                last_transition_at: last_transition_at.into(),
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

    fn threshold() -> Duration {
        Duration::days(STALE_NEEDS_YOU_DAYS)
    }

    #[test]
    fn six_days_23h59m_is_not_stale() {
        let s = session(LifecycleState::WaitingForHuman, "2026-01-01T00:01:00.000Z");
        assert!(!is_stale_needs_you(
            &s,
            at("2026-01-08T00:00:00Z"),
            threshold()
        ));
    }

    #[test]
    fn exactly_seven_days_is_stale() {
        let s = session(LifecycleState::WaitingForHuman, "2026-01-01T00:00:00.000Z");
        assert!(is_stale_needs_you(
            &s,
            at("2026-01-08T00:00:00Z"),
            threshold()
        ));
    }

    #[test]
    fn seven_days_and_one_second_is_stale() {
        let s = session(LifecycleState::WaitingForHuman, "2025-12-31T23:59:59.000Z");
        assert!(is_stale_needs_you(
            &s,
            at("2026-01-08T00:00:00Z"),
            threshold()
        ));
    }

    #[test]
    fn only_waiting_for_human_is_eligible() {
        let now = at("2026-01-08T00:00:00Z");
        let ts = "2026-01-01T00:00:00.000Z";
        for state in [
            LifecycleState::NotStarted,
            LifecycleState::Working,
            LifecycleState::Idle,
            LifecycleState::Done,
            LifecycleState::Exited,
            LifecycleState::Drafting,
        ] {
            assert!(
                !is_stale_needs_you(&session(state, ts), now, threshold()),
                "{state:?} must not be stale"
            );
        }
        assert!(is_stale_needs_you(
            &session(LifecycleState::WaitingForHuman, ts),
            now,
            threshold()
        ));
    }

    #[test]
    fn terminal_is_never_stale() {
        let mut s = session(LifecycleState::WaitingForHuman, "2026-01-01T00:00:00.000Z");
        s.r#type = SessionType::Terminal;
        assert!(!is_stale_needs_you(
            &s,
            at("2026-01-08T00:00:00Z"),
            threshold()
        ));
    }

    #[test]
    fn archived_is_never_stale() {
        let mut s = session(LifecycleState::WaitingForHuman, "2026-01-01T00:00:00.000Z");
        s.archived_at = Some("2026-01-02T00:00:00.000Z".into());
        assert!(!is_stale_needs_you(
            &s,
            at("2026-01-08T00:00:00Z"),
            threshold()
        ));
    }

    #[test]
    fn approval_is_never_stale() {
        let mut s = session(LifecycleState::WaitingForHuman, "2026-01-01T00:00:00.000Z");
        s.lifecycle.reason = Some(vst_agents::json_agent_chat::APPROVAL_REASON.into());
        assert!(!is_stale_needs_you(
            &s,
            at("2026-01-08T00:00:00Z"),
            threshold()
        ));
    }

    #[test]
    fn empty_garbage_and_future_timestamps_are_not_stale() {
        let now = at("2026-01-08T00:00:00Z");
        for ts in ["", "garbage", "2026-02-01T00:00:00.000Z"] {
            assert!(
                !is_stale_needs_you(
                    &session(LifecycleState::WaitingForHuman, ts),
                    now,
                    threshold()
                ),
                "{ts:?} must not be stale"
            );
        }
    }
}
