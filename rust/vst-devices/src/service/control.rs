//! Who is driving: the service's side of [`crate::control`]. Every input passes
//! through here before it reaches a device's input queue.

use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use vst_types::devices::{AgentAction, Device, DeviceAction, DeviceStatus, TouchPhase};

use super::DeviceService;
use crate::control::{describe, Control, TouchGate, UserGate};
use crate::error::{DeviceError, Result};
use crate::input::InputCommand;

impl DeviceService {
    /// Runs `f` on a device's control, then tells subscribers. Holds that are
    /// past their limit are gone before `f` sees them.
    pub(super) fn with_control<T>(&self, id: &str, f: impl FnOnce(&mut Control) -> T) -> Result<T> {
        let out = {
            let mut state = self.state();
            let entry = state.entries.get_mut(id).ok_or(DeviceError::NoSuchDevice)?;
            entry.control.expire(entry.installing);
            f(&mut entry.control)
        };
        self.publish();
        Ok(out)
    }

    fn every_control(&self, mut f: impl FnMut(&mut Control, bool)) {
        for entry in self.state().entries.values_mut() {
            f(&mut entry.control, entry.installing);
        }
        self.publish();
    }

    /// Why an agent's cancelled command stopped.
    pub(super) fn stopped(&self, id: &str) -> DeviceError {
        match self.with_control(id, |c| c.user_holds()) {
            Ok(true) => DeviceError::UserTookOver,
            _ => DeviceError::ControlEnded,
        }
    }

    /// A live device.
    async fn controllable(&self, id: &str) -> Result<Device> {
        let device = self.find(id).await?;
        if device.status != DeviceStatus::Live {
            return Err(DeviceError::NotLive);
        }
        Ok(device)
    }

    /// Returns once earlier input is done with and no finger is down.
    async fn drain(&self, id: &str) {
        let Some(input) = self.queue_of(id) else {
            return;
        };
        let (reply, done) = oneshot::channel();
        // A closed queue means the session is gone, and the finger with it.
        if input.send(InputCommand::Barrier { reply }).await.is_ok() {
            let _ = done.await;
        }
    }

    fn queue_of(&self, id: &str) -> Option<mpsc::Sender<InputCommand>> {
        let state = self.state();
        let open = state.entries.get(id)?.open.as_ref()?;
        Some(open.input.clone())
    }

    /// Claims the device. For the user this is "Take over".
    pub async fn take(&self, id: &str, agent: Option<&str>) -> Result<Device> {
        if agent.is_some() {
            self.agent_may_use(id).await?;
        }
        self.controllable(id).await?;
        match agent {
            Some(agent) => {
                self.with_control(id, |c| c.agent_act(agent, None, None).map(drop))??
            }
            None => {
                self.with_control(id, |c| c.user_take(true))?;
                self.drain(id).await;
            }
        }
        self.require(id)
    }

    pub async fn release(&self, id: &str, agent: Option<&str>) -> Result<Device> {
        self.find(id).await?;
        self.with_control(id, |c| c.release(agent))??;
        self.require(id)
    }

    /// Gives the device back to the paused agent and returns its session, to be
    /// told so. Call [`DeviceService::undo_hand_back`] with the number if that
    /// fails.
    pub fn hand_back(&self, id: &str) -> Result<(u64, String)> {
        self.with_control(id, Control::hand_back)?
    }

    pub fn undo_hand_back(&self, id: &str, hand_back: u64) {
        // A device that is gone has nothing to undo.
        let _ = self.with_control(id, |c| c.undo_hand_back(hand_back));
    }

    /// One action by `agent`, or by the user when there is none.
    pub async fn input(
        &self,
        id: &str,
        agent: Option<&str>,
        action: DeviceAction,
        mirrored: bool,
    ) -> Result<()> {
        if agent.is_some() {
            self.agent_may_use(id).await?;
        }
        self.controllable(id).await?;
        let mut action = action;
        let stop = match agent {
            Some(agent) => {
                // Refuse before reading the screen; claim once the target is known.
                self.with_control(id, |c| c.check_agent(agent))??;
                self.refuse_locked(id).await?;
                action = self.resolve(id, action).await?;
                let (doing, at) = describe(&action);
                Some(self.with_control(id, |c| c.agent_act(agent, Some(doing), at))??)
            }
            None => match self.with_control(id, |c| c.user_action(&action, mirrored))?? {
                UserGate::Send => {
                    action = self.resolve(id, action).await?;
                    None
                }
                UserGate::Ignore => return Ok(()),
                UserGate::Swallow => {
                    self.drain(id).await;
                    return Ok(());
                }
            },
        };
        let result = match self.send_input(id, action, stop).await {
            Err(DeviceError::ControlEnded) => Err(self.stopped(id)),
            result => result,
        };
        if let Some(agent) = agent {
            // The quiet time counts from the end of the command.
            self.with_control(id, |c| c.agent_alive(agent, None))?;
        }
        result
    }

    async fn send_input(
        &self,
        id: &str,
        action: DeviceAction,
        stop: Option<CancellationToken>,
    ) -> Result<()> {
        let rotates = matches!(action, DeviceAction::Rotate);
        let (session, input) = self.open(id).await?;
        let (reply, done) = oneshot::channel();
        input
            .send(InputCommand::Action {
                action,
                stop,
                reply,
            })
            .await
            .map_err(|_| DeviceError::NotLive)?;
        done.await.map_err(|_| DeviceError::NotLive)??;
        if rotates {
            let screen = session.screen().await.ok();
            if let Some(entry) = self.state().entries.get_mut(id) {
                entry.screen = screen;
            }
            self.publish();
        }
        Ok(())
    }

    /// A viewer's finger: always the user's.
    pub(crate) async fn touch(
        &self,
        id: &str,
        owner: u64,
        phase: TouchPhase,
        x: f32,
        y: f32,
    ) -> Result<()> {
        let (_, input) = self.open(id).await?;
        match self.with_control(id, |c| c.user_touch(owner, phase))? {
            TouchGate::Send => {
                let command = InputCommand::Touch { owner, phase, x, y };
                input.send(command).await.map_err(|_| DeviceError::NotLive)
            }
            TouchGate::Swallow(took_over) => {
                if took_over {
                    self.drain(id).await;
                }
                Ok(())
            }
        }
    }

    /// The viewer is gone or hidden: lift its finger.
    pub(crate) async fn lift(&self, id: &str, owner: u64) {
        // A device that is gone has no finger on it.
        let _ = self.with_control(id, |c| c.viewer_left(owner));
        if let Some(input) = self.queue_of(id) {
            // A closed queue means the session is gone, and the finger with it.
            let _ = input.send(InputCommand::Release { owner }).await;
        }
    }

    /// `agent` looked at the screen; if it is driving, it isn't quiet.
    pub fn agent_looked(&self, id: &str, agent: &str) {
        // Looking claims nothing, so an unknown device is nothing to note.
        let _ = self.with_control(id, |c| c.agent_alive(agent, Some(AgentAction::Looking)));
    }

    pub fn session_ended(&self, session: &str) {
        self.every_control(|c, _| c.session_ended(session));
    }

    /// The session stopped working (`true`) or works again.
    pub fn session_rests(&self, session: &str, rests: bool) {
        self.every_control(|c, _| c.session_rests(session, rests));
    }

    pub fn session_deleted(&self, session: &str) {
        self.every_control(|c, _| c.session_deleted(session));
    }

    /// A reset replaced the session: its holds, and what it started, are the
    /// replacement's.
    pub fn session_moved(&self, old: &str, new: &str) {
        for entry in self.state().entries.values_mut() {
            entry.control.session_moved(old, new);
            if entry.started_by_agent.as_deref() == Some(old) {
                entry.started_by_agent = Some(new.to_string());
            }
        }
        self.publish();
    }

    /// Applies the quiet and idle limits to every device.
    pub fn expire(&self) {
        self.every_control(|c, installing| c.expire(installing));
    }

    /// The agent sessions that drive a device, wait to drive one again or
    /// started one.
    pub fn held_sessions(&self) -> Vec<String> {
        let state = self.state();
        let held = state.entries.values().flat_map(|e| {
            let started = e.started_by_agent.as_deref();
            e.control.session().into_iter().chain(started)
        });
        held.map(str::to_string).collect()
    }
}
