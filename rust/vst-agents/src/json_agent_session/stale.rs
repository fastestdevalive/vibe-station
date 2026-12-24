//! Stale-needs-you demotion for Rich Chat sessions (plan
//! `stale-needs-you-idle` Decisions 2 and 4).
//!
//! Two entry points, one per session lifecycle:
//! - [`JsonAgentSession::demote_stale`] — a live session: eligibility under
//!   `lifecycle_lock`, then the CAS writer
//!   ([`JsonAgentSession::write_lifecycle_locked_if`]) so a turn that ran after
//!   the sweeper's snapshot is never clobbered.
//! - [`demote_stale_unloaded`] — a stored row with no live session: the
//!   store-row counterpart of [`super::boot_sweep`], through the same
//!   cas-and-broadcast helper the live path uses.
//!
//! The daemon's stale sweeper is the requester; this module stays the sole
//! writer of a Rich Chat session's lifecycle.

use vst_store::StoreHandle;
use vst_types::{Broadcaster, LifecycleState, SessionRecord, SessionType, STALE_LIFECYCLE_REASON};

use super::lifecycle::cas_lifecycle_and_broadcast;
use super::{HeldTurn, JsonAgentSession};

impl JsonAgentSession {
    /// Demote this live session to `idle(stale)` if it is genuinely settled at
    /// `waiting_for_human` as of `expected_ts` (the sweeper's snapshot).
    ///
    /// Requires: not released, no running/queued turn, no held turn, no
    /// out-of-band window, no owed turn end, and the task registry holding
    /// nothing (no live task, no grace). Returns whether the write applied.
    ///
    /// # Panics
    /// If the session-state mutex is poisoned (a bug elsewhere panicked while
    /// holding it).
    pub async fn demote_stale(&self, expected_ts: &str) -> bool {
        let _guard = self.0.lifecycle_lock.lock().await;
        if self.is_released() {
            return false;
        }
        let eligible = {
            let s = self.0.state.lock().unwrap();
            !s.running
                && s.queue.is_empty()
                && s.holds.is_empty()
                && !s.bg_working
                && !s.turn_end_unannounced
        };
        if !eligible {
            return false;
        }
        let hold = self.0.tasks.hold();
        if hold.holding != 0 || hold.grace_active {
            return false;
        }
        self.write_lifecycle_locked_if(
            LifecycleState::WaitingForHuman,
            expected_ts,
            LifecycleState::Idle,
            Some(STALE_LIFECYCLE_REASON),
        )
        .await
    }

    /// Test-only; no production caller. Forces the owed-turn-end flag
    /// (stale-demotion eligibility). Same seam shape as
    /// `set_task_probe_for_test`.
    #[doc(hidden)]
    pub fn set_turn_end_unannounced_for_test(&self, v: bool) {
        self.0.state.lock().unwrap().turn_end_unannounced = v;
    }

    /// Test-only; no production caller. Forces the in-memory `last_written`
    /// (the reconcile dedup key).
    #[doc(hidden)]
    pub fn set_last_written_for_test(&self, state: LifecycleState) {
        self.0.state.lock().unwrap().last_written = state;
    }

    /// Test-only; no production caller. Inserts a held turn so the
    /// stale-demotion eligibility check (`s.holds`) can be exercised without a
    /// real review-comment hold.
    #[doc(hidden)]
    pub fn set_held_turn_for_test(&self, held: HeldTurn) {
        self.0
            .state
            .lock()
            .unwrap()
            .holds
            .insert(held.turn.turn_id.clone(), held);
    }

    /// Test-only; no production caller. Runs the prompt-less reconcile without
    /// a real input change.
    #[doc(hidden)]
    pub async fn reconcile_lifecycle_for_test(&self) {
        self.reconcile_lifecycle().await;
    }
}

/// Demote an unloaded Rich Chat session's stored row to `idle(stale)`, with a
/// compare-and-set on `(waiting_for_human, the snapshot's lastTransitionAt)`.
///
/// Load race is harmless: a session that loads after this write seeds
/// `last_written = Idle(stale)`; one that loaded just before holds
/// `WaitingForHuman` and the next reconcile's `waiting_for_human && !unann`
/// dedup leaves the stored row alone until the next human turn.
pub async fn demote_stale_unloaded(
    store: &StoreHandle,
    broadcaster: &Broadcaster,
    home: &vst_types::HomeId,
    session: &SessionRecord,
) -> bool {
    if session.r#type != SessionType::Agent
        || session.lifecycle.state != LifecycleState::WaitingForHuman
    {
        return false;
    }
    cas_lifecycle_and_broadcast(
        store,
        broadcaster,
        home,
        &session.id,
        LifecycleState::WaitingForHuman,
        &session.lifecycle.last_transition_at,
        LifecycleState::Idle,
        Some(STALE_LIFECYCLE_REASON),
    )
    .await
}
