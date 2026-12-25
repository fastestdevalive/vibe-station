//! All input to one device goes through one task, in order. A touch gesture
//! belongs to the viewer that put the finger down; others' touches are ignored
//! until it lifts.
//!
//! An agent's command carries its hold's cancel token (see [`crate::control`]):
//! once cancelled it is not started, and a running one stops at its next step
//! with the finger lifted.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use vst_types::devices::{DeviceAction, TouchPhase};

use crate::backend::{Modifiers, Session};
use crate::drag::Scroller;
use crate::error::{DeviceError, Result};

const QUEUE: usize = 256;
const TAP_HOLD: Duration = Duration::from_millis(40);
const SWIPE_STEP: Duration = Duration::from_millis(16);
const MAX_SWIPE_MS: u32 = 3000;
const MAX_TEXT: usize = 5000;
/// Characters typed between two looks at the cancel token.
const TEXT_STEP: usize = 20;

pub enum InputCommand {
    Action {
        action: DeviceAction,
        /// Set for an agent's command.
        stop: Option<CancellationToken>,
        reply: oneshot::Sender<Result<()>>,
    },
    Touch {
        owner: u64,
        phase: TouchPhase,
        x: f32,
        y: f32,
    },
    /// Lift the finger if `owner` holds it.
    Release { owner: u64 },
    /// Lift any finger, then answer: everything sent before is done.
    Barrier { reply: oneshot::Sender<()> },
}

#[derive(Clone, Copy)]
struct Gesture {
    owner: u64,
    x: f32,
    y: f32,
}

/// Starts the input task; it ends when every sender is dropped.
pub fn spawn(session: Arc<dyn Session>) -> mpsc::Sender<InputCommand> {
    let (tx, mut rx) = mpsc::channel(QUEUE);
    tokio::spawn(async move {
        let mut gesture: Option<Gesture> = None;
        let mut scroller = Scroller::default();
        loop {
            let idle_at = scroller.deadline();
            let command = tokio::select! {
                command = rx.recv() => command,
                () = tokio::time::sleep_until(idle_at.unwrap_or_else(Instant::now)), if idle_at.is_some() => {
                    end_scroll(&*session, &mut scroller).await;
                    continue;
                }
            };
            let Some(command) = command else { break };
            handle(&*session, &mut gesture, &mut scroller, command).await;
        }
        end_scroll(&*session, &mut scroller).await;
        lift(&*session, &mut gesture).await;
    });
    tx
}

async fn handle(
    session: &dyn Session,
    gesture: &mut Option<Gesture>,
    scroller: &mut Scroller,
    command: InputCommand,
) {
    match command {
        InputCommand::Action {
            action: DeviceAction::Scroll { x, y, dx, dy },
            stop,
            reply,
        } if session.scrolls_by_drag() => {
            let result = match (cancelled(stop.as_ref()), &gesture) {
                (Err(e), _) => Err(e),
                // A viewer's finger is already dragging.
                (Ok(()), Some(_)) => Ok(()),
                (Ok(()), None) => scroller.scroll(session, (x, y), (dx, dy)).await,
            };
            // The caller may have gone away.
            let _ = reply.send(result);
        }
        InputCommand::Action {
            action,
            stop,
            reply,
        } => {
            // A whole action must not interleave with a held finger.
            end_scroll(session, scroller).await;
            lift(session, gesture).await;
            let result = match cancelled(stop.as_ref()) {
                Ok(()) => run(session, action, stop.as_ref()).await,
                refused => refused,
            };
            let _ = reply.send(result);
        }
        InputCommand::Barrier { reply } => {
            end_scroll(session, scroller).await;
            lift(session, gesture).await;
            let _ = reply.send(());
        }
        InputCommand::Touch { owner, phase, x, y } => {
            end_scroll(session, scroller).await;
            if let Err(e) = touch(session, gesture, owner, phase, x, y).await {
                tracing::debug!("[devices] touch failed: {e}");
            }
        }
        InputCommand::Release { owner } => {
            if gesture.is_some_and(|g| g.owner == owner) {
                lift(session, gesture).await;
            }
        }
    }
}

async fn end_scroll(session: &dyn Session, scroller: &mut Scroller) {
    if let Err(e) = scroller.finish(session).await {
        tracing::debug!("[devices] lifting a finger failed: {e}");
    }
}

async fn lift(session: &dyn Session, gesture: &mut Option<Gesture>) {
    if let Some(g) = gesture.take() {
        if let Err(e) = session.touch(TouchPhase::Up, g.x, g.y).await {
            tracing::debug!("[devices] lifting a finger failed: {e}");
        }
    }
}

async fn touch(
    session: &dyn Session,
    gesture: &mut Option<Gesture>,
    owner: u64,
    phase: TouchPhase,
    x: f32,
    y: f32,
) -> Result<()> {
    let held = gesture.map(|g| g.owner);
    match phase {
        TouchPhase::Down if held.map_or(true, |h| h == owner) => {
            *gesture = Some(Gesture { owner, x, y });
            session.touch(phase, x, y).await
        }
        TouchPhase::Move if held == Some(owner) => {
            *gesture = Some(Gesture { owner, x, y });
            session.touch(phase, x, y).await
        }
        TouchPhase::Up | TouchPhase::Cancel if held == Some(owner) => {
            *gesture = None;
            session.touch(TouchPhase::Up, x, y).await
        }
        _ => Ok(()),
    }
}

fn cancelled(stop: Option<&CancellationToken>) -> Result<()> {
    match stop {
        Some(token) if token.is_cancelled() => Err(DeviceError::ControlEnded),
        _ => Ok(()),
    }
}

/// Waits, unless the command is cancelled first.
async fn pause(time: Duration, stop: Option<&CancellationToken>) -> Result<()> {
    let Some(token) = stop else {
        tokio::time::sleep(time).await;
        return Ok(());
    };
    tokio::select! {
        biased;
        () = token.cancelled() => Err(DeviceError::ControlEnded),
        () = tokio::time::sleep(time) => Ok(()),
    }
}

async fn swipe(
    session: &dyn Session,
    from: (f32, f32),
    to: (f32, f32),
    ms: u32,
    stop: Option<&CancellationToken>,
) -> Result<()> {
    let steps = (ms.clamp(50, MAX_SWIPE_MS) / 16).max(2);
    let mut at = from;
    session.touch(TouchPhase::Down, at.0, at.1).await?;
    for step in 1..=steps {
        if let Err(e) = pause(SWIPE_STEP, stop).await {
            session.touch(TouchPhase::Up, at.0, at.1).await?;
            return Err(e);
        }
        let part = step as f32 / steps as f32;
        at = (
            from.0 + (to.0 - from.0) * part,
            from.1 + (to.1 - from.1) * part,
        );
        session.touch(TouchPhase::Move, at.0, at.1).await?;
    }
    session.touch(TouchPhase::Up, at.0, at.1).await
}

/// In pieces, so that a long text can be stopped. Only ASCII is split: other
/// text is pasted in one go.
async fn type_text(
    session: &dyn Session,
    text: &str,
    stop: Option<&CancellationToken>,
) -> Result<()> {
    if text.chars().count() > MAX_TEXT {
        return Err(DeviceError::Invalid("too much text".into()));
    }
    if text.is_empty() {
        return Ok(());
    }
    if stop.is_none() || !text.is_ascii() {
        return session.type_text(text).await;
    }
    for piece in text.as_bytes().chunks(TEXT_STEP) {
        cancelled(stop)?;
        session.type_text(&String::from_utf8_lossy(piece)).await?;
    }
    Ok(())
}

async fn run(
    session: &dyn Session,
    action: DeviceAction,
    stop: Option<&CancellationToken>,
) -> Result<()> {
    match action {
        DeviceAction::Tap { x, y } => {
            session.touch(TouchPhase::Down, x, y).await?;
            let held = pause(TAP_HOLD, stop).await;
            session.touch(TouchPhase::Up, x, y).await?;
            held
        }
        DeviceAction::Swipe { x1, y1, x2, y2, ms } => {
            swipe(session, (x1, y1), (x2, y2), ms, stop).await
        }
        DeviceAction::Scroll { x, y, dx, dy } => session.scroll(x, y, dx, dy).await,
        DeviceAction::Type { text } => type_text(session, &text, stop).await,
        DeviceAction::Key {
            code,
            shift,
            ctrl,
            meta,
            alt,
        } => {
            let modifiers = Modifiers {
                shift: shift == Some(true),
                ctrl: ctrl == Some(true),
                meta: meta == Some(true),
                alt: alt == Some(true),
            };
            session.key(&code, modifiers).await
        }
        DeviceAction::Press { button } => session.press(button).await,
        DeviceAction::Rotate => session.rotate().await,
        DeviceAction::Appearance { mode } => session.appearance(mode).await,
        DeviceAction::OpenLink { url } => session.open_link(&url).await,
        // Resolved to a tap before it is queued, so it never gets here.
        DeviceAction::TapElement { .. } => Err(DeviceError::NoElementInfo),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use async_trait::async_trait;
    use vst_types::devices::{DeviceAppearance, DeviceButton};

    use super::*;
    use crate::backend::{Screen, VideoSource};

    #[derive(Default)]
    struct Recorder(Mutex<Vec<(TouchPhase, f32)>>, bool);

    #[async_trait]
    impl Session for Recorder {
        fn scrolls_by_drag(&self) -> bool {
            self.1
        }
        async fn screen(&self) -> Result<Screen> {
            Err(DeviceError::Unsupported)
        }
        async fn touch(&self, phase: TouchPhase, x: f32, _y: f32) -> Result<()> {
            self.0.lock().expect("lock").push((phase, x));
            Ok(())
        }
        async fn scroll(&self, _: f32, _: f32, _: f32, _: f32) -> Result<()> {
            Ok(())
        }
        async fn key(&self, _: &str, _: Modifiers) -> Result<()> {
            Ok(())
        }
        async fn type_text(&self, _: &str) -> Result<()> {
            Ok(())
        }
        async fn press(&self, _: DeviceButton) -> Result<()> {
            Ok(())
        }
        async fn rotate(&self) -> Result<()> {
            Ok(())
        }
        async fn appearance(&self, _: DeviceAppearance) -> Result<()> {
            Ok(())
        }
        async fn open_link(&self, _: &str) -> Result<()> {
            Ok(())
        }
        async fn video(&self, _: Option<u32>) -> Result<VideoSource> {
            Err(DeviceError::Unsupported)
        }
        async fn screenshot(&self) -> Result<Vec<u8>> {
            Ok(Vec::new())
        }
        async fn close(&self) {}
    }

    #[tokio::test]
    async fn a_gesture_belongs_to_one_viewer_and_is_lifted_when_it_leaves() {
        let recorder = Arc::new(Recorder::default());
        let input = spawn(recorder.clone());
        let send = |owner, phase, x| {
            let input = input.clone();
            async move {
                input
                    .send(InputCommand::Touch {
                        owner,
                        phase,
                        x,
                        y: 0.0,
                    })
                    .await
            }
        };
        assert!(send(1, TouchPhase::Down, 0.1).await.is_ok());
        assert!(send(2, TouchPhase::Down, 0.9).await.is_ok());
        assert!(send(2, TouchPhase::Up, 0.9).await.is_ok());
        assert!(send(1, TouchPhase::Move, 0.2).await.is_ok());
        assert!(input.send(InputCommand::Release { owner: 1 }).await.is_ok());
        // An action after it proves the queue has been drained.
        let (reply, done) = oneshot::channel();
        let action = DeviceAction::Press {
            button: DeviceButton::Home,
        };
        let stop = None;
        assert!(input
            .send(InputCommand::Action {
                action,
                stop,
                reply
            })
            .await
            .is_ok());
        assert!(done.await.expect("reply").is_ok());
        let got = recorder.0.lock().expect("lock").clone();
        assert_eq!(
            got,
            [
                (TouchPhase::Down, 0.1),
                (TouchPhase::Move, 0.2),
                (TouchPhase::Up, 0.2)
            ]
        );
    }

    #[tokio::test]
    async fn scroll_deltas_share_one_drag_and_a_nudge_never_touches() {
        let recorder = Arc::new(Recorder(Mutex::default(), true));
        let input = spawn(recorder.clone());
        let scroll = |dx| {
            let input = input.clone();
            async move {
                let (reply, done) = oneshot::channel();
                let action = DeviceAction::Scroll {
                    x: 0.5,
                    y: 0.5,
                    dx,
                    dy: 0.0,
                };
                let stop = None;
                let sent = input
                    .send(InputCommand::Action {
                        action,
                        stop,
                        reply,
                    })
                    .await;
                assert!(sent.is_ok() && done.await.expect("reply").is_ok());
            }
        };
        scroll(-0.005).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_millis(500)).await;
        tokio::task::yield_now().await;
        assert!(recorder.0.lock().expect("lock").is_empty());
        scroll(-0.125).await;
        scroll(-0.125).await;
        tokio::time::advance(Duration::from_millis(500)).await;
        tokio::task::yield_now().await;
        let got = recorder.0.lock().expect("lock").clone();
        let (first, rest) = got.split_first().expect("a drag");
        let (last, moves) = rest.split_last().expect("a lift");
        assert_eq!(
            (*first, *last),
            ((TouchPhase::Down, 0.5), (TouchPhase::Up, 0.75))
        );
        assert!(moves.len() > 2, "paced moves");
        assert!(moves.iter().all(|(phase, _)| *phase == TouchPhase::Move));
    }
}
