//! Who is driving one device: nobody, one agent session, or the user. A pure
//! state machine; [`crate::service`] owns one per device.
//!
//! An agent's hold carries a cancel token. Ending the hold cancels it, which is
//! what stops that agent's queued and running input (the control "generation").

use std::collections::HashSet;
use std::time::Duration;

use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{AgentAction, DeviceAction, DeviceHolder, DevicePoint, TouchPhase};

use crate::error::{DeviceError, Result};

/// An agent that sends no device command for this long lets go.
const AGENT_QUIET: Duration = Duration::from_secs(5 * 60);
/// An agent whose session stopped working lets go this long after, unless it
/// works again or sends another command. Covers turns too short to be marked.
const AGENT_RESTED: Duration = Duration::from_secs(10);
/// A user's hold that took over from an agent, or was asked for, ends this long
/// after their last input.
const USER_IDLE: Duration = Duration::from_secs(10 * 60);
/// Just using a free device keeps agents off only this long.
const USER_TOUCHED: Duration = Duration::from_secs(60);

#[derive(Default)]
enum Hold {
    #[default]
    Free,
    Agent {
        session: String,
        action: Option<AgentAction>,
        pointer: Option<DevicePoint>,
        last: Instant,
        /// Since when its session has not been working.
        rested: Option<Instant>,
        stop: CancellationToken,
    },
    User {
        /// The agent the user took over from; only Hand back returns to it.
        paused: Option<String>,
        /// Taken from an agent or asked for: the long limit.
        kept: bool,
        last: Instant,
    },
}

/// What to do with a viewer's touch.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TouchGate {
    Send,
    /// Part of a press that took control from an agent; `true` for the press
    /// that did it.
    Swallow(bool),
}

/// What to do with a user's action.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum UserGate {
    Send,
    /// A press on an agent's screen only takes control.
    Swallow,
    /// Wheel and typing while an agent drives.
    Ignore,
}

/// What the strip says an agent is doing, and where its pointer is.
pub(crate) fn describe(action: &DeviceAction) -> (AgentAction, Option<DevicePoint>) {
    use AgentAction::{Pressing, Swiping, Tapping, Typing};
    let at = |x, y| Some(DevicePoint { x, y });
    match *action {
        DeviceAction::Tap { x, y } => (Tapping, at(x, y)),
        DeviceAction::TapElement { .. } => (Tapping, None),
        DeviceAction::Swipe { x2, y2, .. } => (Swiping, at(x2, y2)),
        DeviceAction::Scroll { x, y, .. } => (Swiping, at(x, y)),
        DeviceAction::Type { .. } | DeviceAction::Key { .. } => (Typing, None),
        DeviceAction::Press { .. }
        | DeviceAction::Rotate
        | DeviceAction::Appearance { .. }
        | DeviceAction::OpenLink { .. } => (Pressing, None),
    }
}

#[derive(Default)]
pub(crate) struct Control {
    hold: Hold,
    /// Viewers whose current gesture is being swallowed.
    swallowed: HashSet<u64>,
    /// The hand back that may still be undone, and its agent.
    handing_back: Option<(u64, String)>,
    hand_backs: u64,
    /// A phone the user hasn't opened to agents.
    barred: bool,
}

impl Control {
    pub fn holder(&self) -> Option<DeviceHolder> {
        match &self.hold {
            Hold::Free => None,
            Hold::Agent {
                session,
                action,
                pointer,
                ..
            } => Some(DeviceHolder::Agent {
                session_id: session.clone(),
                action: *action,
                pointer: *pointer,
            }),
            Hold::User { paused, .. } => Some(DeviceHolder::User {
                paused_session_id: paused.clone(),
            }),
        }
    }

    /// The agent driving or waiting to drive again.
    pub fn session(&self) -> Option<&str> {
        match &self.hold {
            Hold::Agent { session, .. } => Some(session),
            Hold::User { paused, .. } => paused.as_deref(),
            Hold::Free => None,
        }
    }

    pub fn agent_drives(&self) -> bool {
        matches!(self.hold, Hold::Agent { .. })
    }

    pub fn user_holds(&self) -> bool {
        matches!(self.hold, Hold::User { .. })
    }

    /// Why the user may not carry on with something begun earlier.
    pub fn check_user(&self) -> Result<()> {
        if self.agent_drives() {
            Err(self.held())
        } else {
            Ok(())
        }
    }

    /// Why `agent` may not act now, if it may not.
    pub fn check_agent(&self, agent: &str) -> Result<()> {
        if self.barred {
            return Err(DeviceError::AgentsNotAllowed);
        }
        match &self.hold {
            Hold::Free => Ok(()),
            Hold::Agent { session, .. } if session == agent => Ok(()),
            Hold::User { paused, .. } if paused.as_deref() == Some(agent) => {
                Err(DeviceError::UserTookOver)
            }
            _ => Err(self.held()),
        }
    }

    fn held(&self) -> DeviceError {
        match self.holder() {
            Some(holder) => DeviceError::Held(Box::new(holder)),
            None => DeviceError::NotAllowed,
        }
    }

    /// Claims for `agent`, or refreshes its hold. The token stops the input.
    pub fn agent_act(
        &mut self,
        agent: &str,
        action: Option<AgentAction>,
        pointer: Option<DevicePoint>,
    ) -> Result<CancellationToken> {
        self.check_agent(agent)?;
        let stop = match &self.hold {
            Hold::Agent { stop, .. } => stop.clone(),
            _ => {
                self.handing_back = None;
                CancellationToken::new()
            }
        };
        self.hold = Hold::Agent {
            session: agent.to_string(),
            action,
            pointer,
            last: Instant::now(),
            rested: None,
            stop: stop.clone(),
        };
        Ok(stop)
    }

    /// The holding agent did something: it isn't quiet.
    pub fn agent_alive(&mut self, agent: &str, doing: Option<AgentAction>) {
        if let Hold::Agent {
            session,
            action,
            last,
            rested,
            ..
        } = &mut self.hold
        {
            if session == agent {
                *last = Instant::now();
                *rested = None;
                if doing.is_some() {
                    *action = doing;
                }
            }
        }
    }

    fn replace(&mut self, hold: Hold) {
        if let Hold::Agent { stop, .. } = &self.hold {
            stop.cancel();
        }
        self.hold = hold;
    }

    /// The user acts: theirs now. `asked` is "Take over". `true` when an agent
    /// was cut off.
    pub fn user_take(&mut self, asked: bool) -> bool {
        let (paused, kept, cut) = match &self.hold {
            Hold::Agent { session, .. } => (Some(session.clone()), true, true),
            Hold::User { paused, kept, .. } => (paused.clone(), *kept, false),
            Hold::Free => (None, false, false),
        };
        self.handing_back = None;
        self.replace(Hold::User {
            paused,
            kept: kept || asked,
            last: Instant::now(),
        });
        cut
    }

    /// A whole action from the user. `mirrored` ones ("Do it on all") never
    /// take over.
    pub fn user_action(&mut self, action: &DeviceAction, mirrored: bool) -> Result<UserGate> {
        if mirrored && self.agent_drives() {
            return Err(self.held());
        }
        Ok(match action {
            // It would change what the agent is looking at.
            DeviceAction::OpenLink { .. } if self.agent_drives() => return Err(self.held()),
            // Presses, on the screen or a navigation key.
            DeviceAction::Tap { .. }
            | DeviceAction::TapElement { .. }
            | DeviceAction::Swipe { .. }
            | DeviceAction::Press { .. } => {
                if self.user_take(false) {
                    UserGate::Swallow
                } else {
                    UserGate::Send
                }
            }
            DeviceAction::Key { .. } | DeviceAction::Type { .. } | DeviceAction::Scroll { .. } => {
                if self.agent_drives() {
                    UserGate::Ignore
                } else {
                    self.user_take(false);
                    UserGate::Send
                }
            }
            // Menu actions change the device without taking control.
            DeviceAction::Rotate
            | DeviceAction::Appearance { .. }
            | DeviceAction::OpenLink { .. } => UserGate::Send,
        })
    }

    pub fn user_touch(&mut self, viewer: u64, phase: TouchPhase) -> TouchGate {
        match phase {
            TouchPhase::Down => {
                if self.user_take(false) {
                    self.swallowed.insert(viewer);
                    return TouchGate::Swallow(true);
                }
                self.swallowed.remove(&viewer);
                TouchGate::Send
            }
            phase => {
                let swallowed = if phase == TouchPhase::Move {
                    self.swallowed.contains(&viewer)
                } else {
                    self.swallowed.remove(&viewer)
                };
                if let Hold::User { last, .. } = &mut self.hold {
                    *last = Instant::now();
                }
                if swallowed {
                    TouchGate::Swallow(false)
                } else {
                    TouchGate::Send
                }
            }
        }
    }

    pub fn viewer_left(&mut self, viewer: u64) {
        self.swallowed.remove(&viewer);
    }

    /// Lets go. An agent can only let go of its own hold, the user only of
    /// theirs; letting go of a free device is fine.
    pub fn release(&mut self, agent: Option<&str>) -> Result<()> {
        match (&self.hold, agent) {
            (Hold::Free, _) | (Hold::User { .. }, None) => {}
            (Hold::Agent { session, .. }, Some(agent)) if session == agent => {}
            _ => return Err(self.held()),
        }
        self.clear();
        Ok(())
    }

    /// Gives control back to the agent the user took over from. The number
    /// is for [`Control::undo_hand_back`].
    pub fn hand_back(&mut self) -> Result<(u64, String)> {
        let Hold::User {
            paused: Some(agent),
            ..
        } = &self.hold
        else {
            return Err(DeviceError::NoAgent);
        };
        let agent = agent.clone();
        self.hold = Hold::Agent {
            session: agent.clone(),
            action: Some(AgentAction::Resuming),
            pointer: None,
            last: Instant::now(),
            rested: None,
            stop: CancellationToken::new(),
        };
        self.hand_backs += 1;
        self.handing_back = Some((self.hand_backs, agent.clone()));
        Ok((self.hand_backs, agent))
    }

    /// The hand-back message didn't reach the agent: the user keeps the device,
    /// even if that hold has ended since, unless someone claimed it after.
    pub fn undo_hand_back(&mut self, id: u64) {
        match self.handing_back.take() {
            Some((pending, agent)) if pending == id => self.replace(Hold::User {
                paused: Some(agent),
                kept: true,
                last: Instant::now(),
            }),
            other => self.handing_back = other,
        }
    }

    /// The session stopped working (`true`) or works again.
    pub fn session_rests(&mut self, id: &str, rests: bool) {
        if let Hold::Agent {
            session, rested, ..
        } = &mut self.hold
        {
            if session == id {
                *rested = rests.then(|| rested.unwrap_or_else(Instant::now));
            }
        }
    }

    /// The turn ended, or the session is done or exited.
    pub fn session_ended(&mut self, ended: &str) {
        if matches!(&self.hold, Hold::Agent { session, .. } if session == ended) {
            self.clear();
        }
    }

    pub fn session_deleted(&mut self, deleted: &str) {
        self.session_ended(deleted);
        if matches!(&self.handing_back, Some((_, agent)) if agent == deleted) {
            self.handing_back = None;
        }
        if let Hold::User { paused, .. } = &mut self.hold {
            if paused.as_deref() == Some(deleted) {
                *paused = None;
            }
        }
    }

    /// A reset replaced the session.
    pub fn session_moved(&mut self, old: &str, new: &str) {
        if let Some((_, agent)) = &mut self.handing_back {
            if agent == old {
                *agent = new.to_string();
            }
        }
        match &mut self.hold {
            Hold::Agent {
                session, rested, ..
            } if session == old => {
                *session = new.to_string();
                *rested = None;
            }
            Hold::User { paused, .. } if paused.as_deref() == Some(old) => {
                *paused = Some(new.to_string());
            }
            _ => {}
        }
    }

    /// Applies the quiet and idle limits. An install keeps an agent's hold.
    pub fn expire(&mut self, installing: bool) {
        let expired = match &self.hold {
            Hold::Agent { last, rested, .. } => {
                !installing
                    && (last.elapsed() >= AGENT_QUIET
                        || rested.is_some_and(|at| at.elapsed() >= AGENT_RESTED))
            }
            Hold::User { kept, last, .. } => {
                last.elapsed() >= if *kept { USER_IDLE } else { USER_TOUCHED }
            }
            Hold::Free => false,
        };
        if expired {
            self.clear();
        }
    }

    pub fn clear(&mut self) {
        self.replace(Hold::Free);
    }

    /// Shuts agents out (their hold ends, nothing is left to hand back) or
    /// lets them in.
    pub fn bar_agents(&mut self, barred: bool) {
        self.barred = barred;
        if !barred {
            return;
        }
        self.handing_back = None;
        if self.agent_drives() {
            self.clear();
        }
        if let Hold::User { paused, .. } = &mut self.hold {
            *paused = None;
        }
    }

    /// The device stopped: nothing is left to give back.
    pub fn reset(&mut self) {
        self.handing_back = None;
        self.clear();
    }
}

#[cfg(test)]
mod tests;
