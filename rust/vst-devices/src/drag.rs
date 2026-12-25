//! Scrolling on a platform with no wheel: one finger stays down across the
//! scroll deltas and lifts once they stop. Deltas too small to leave the tap
//! area never touch, so they can't click anything.

use std::time::Duration;

use tokio::time::Instant;
use vst_types::devices::TouchPhase;

use crate::backend::Session;
use crate::error::Result;

const IDLE: Duration = Duration::from_millis(150);
/// Movement, as a fraction of the picture, before the finger goes down.
const SLOP: f32 = 0.02;
/// A move jumps at most this far, and moves are a frame apart: iOS ignores
/// most of a drag that happens in no time.
const STEP: f32 = 0.03;
const STEP_GAP: Duration = Duration::from_millis(16);
const MAX_STEPS: f32 = 8.0;

#[derive(Clone, Copy)]
struct Drag {
    anchor: (f32, f32),
    at: (f32, f32),
    down: bool,
}

#[derive(Default)]
pub(crate) struct Scroller {
    drag: Option<Drag>,
    idle_at: Option<Instant>,
}

impl Scroller {
    /// When [`Scroller::finish`] is due.
    pub fn deadline(&self) -> Option<Instant> {
        self.idle_at
    }

    /// Content moving down the page (`dy > 0`) is the finger moving up.
    pub async fn scroll(
        &mut self,
        session: &dyn Session,
        (x, y): (f32, f32),
        (dx, dy): (f32, f32),
    ) -> Result<()> {
        let mut drag = self.drag.unwrap_or(Drag {
            anchor: (x, y),
            at: (x, y),
            down: false,
        });
        let from = drag.at;
        drag.at = (drag.at.0 - dx, drag.at.1 - dy);
        self.idle_at = Some(Instant::now() + IDLE);
        self.drag = Some(drag);
        let (ax, ay) = drag.anchor;
        if !drag.down && (drag.at.0 - ax).hypot(drag.at.1 - ay) < SLOP {
            return Ok(());
        }
        let from = if drag.down { from } else { drag.anchor };
        if !drag.down {
            session.touch(TouchPhase::Down, ax, ay).await?;
            drag.down = true;
            self.drag = Some(drag);
        }
        let inside = (drag.at.0.clamp(0.0, 1.0), drag.at.1.clamp(0.0, 1.0));
        let (x, y) = (inside.0 - from.0, inside.1 - from.1);
        let steps = (x.hypot(y) / STEP).ceil().clamp(1.0, MAX_STEPS);
        for step in 1..=steps as u8 {
            tokio::time::sleep(STEP_GAP).await;
            let part = f32::from(step) / steps;
            session
                .touch(TouchPhase::Move, from.0 + x * part, from.1 + y * part)
                .await?;
        }
        self.idle_at = Some(Instant::now() + IDLE);
        // Out of picture: lift, and the next delta starts again.
        if inside != drag.at {
            return self.finish(session).await;
        }
        Ok(())
    }

    /// Lifts the finger, if the scroll put one down.
    pub async fn finish(&mut self, session: &dyn Session) -> Result<()> {
        self.idle_at = None;
        match self.drag.take() {
            Some(d) if d.down => {
                let (x, y) = (d.at.0.clamp(0.0, 1.0), d.at.1.clamp(0.0, 1.0));
                session.touch(TouchPhase::Up, x, y).await
            }
            _ => Ok(()),
        }
    }
}
