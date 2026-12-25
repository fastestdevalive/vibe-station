//! Terminal delivery for scheduled messages, and the comment-thread owner.
//!
//! Tier: beside `vst-git`/`vst-activity` — depends on `vst-types`, `vst-store`,
//! `vst-proc`, `vst-git`, `vst-fswatch` and `vst-artifacts` (never `vst-agents`, `vst-routes`).
//! It is CLI-agnostic: anything that differs per agent CLI is injected by the
//! daemon (`run.rs`) as closures, never imported from `vst-agents`.
//!
//! - [`ReviewHandle`] owns comment threads ([`comments`]), their re-anchoring and the Terminal
//!   comment sends; it implements [`vst_types::CommentSends`].
//! - [`TerminalDeliveryHandle`] ([`delivery`]) owns delivery: jobs, the per-session FIFO, the
//!   `deliveryPhase` writes and the [`OutcomeObserver`] calls.
//! - [`ReadyGate`] decides when a pane is provably at its prompt.
//! - [`sanitize_paste_text`] strips everything a terminal could interpret.
//! - [`PaneIo`] is the tmux surface a job uses ([`vst_proc::tmux::Tmux`] implements it).

mod clock;
pub mod comments;
pub mod delivery;

pub use comments::agent_replies::AgentCaller;
pub use comments::handle::{NowSecs, ReviewHandle, EVENT_COALESCE};
pub use comments::reanchor::{Dirty, REANCHOR_DEBOUNCE, REANCHOR_MAX_WAIT};
pub use comments::sends_boot::{SendBootReport, SentTurnReader};
pub use comments::terminal_sends::{TerminalError, TerminalWiring};
pub use comments::threads::ThreadList;
pub use comments::turns::TurnReader;
pub use delivery::pane_io::PaneIo;
pub use delivery::probe::{pane_hash, PostEnterGuard, ReadyGate, MIN_GAP_AFTER_ENTER, READY_POLLS};
pub use delivery::sanitize::sanitize_paste_text;
pub use delivery::schedule_text::{
    check_terminal_text, validate_terminal_schedule, TerminalTextError, MAX_TERMINAL_MESSAGE_BYTES,
};
pub use delivery::{
    is_delivery_row, BoxFuture, NotifyScheduled, OutcomeObserver, PasteBody, TargetResolver,
    TerminalDeliveryHandle, TerminalTarget, JOB_TIMEOUT, MAX_PASTE_BYTES, POLL_INTERVAL,
    PROBE_TIMEOUT,
};
