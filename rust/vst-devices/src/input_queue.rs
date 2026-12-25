//! What one viewer has sent and not yet applied. Pushing never waits, so the
//! loop that sends video can't be stalled by a slow device: scrolls add up,
//! moves replace each other, and a full queue refuses.

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};

use tokio::sync::Notify;
use vst_types::devices::{DeviceAction, DeviceViewerMessage, TouchPhase};

const CAPACITY: usize = 256;
/// Lifting a finger is still taken up to here.
const HARD_CAPACITY: usize = 512;

#[derive(Default)]
struct Queue {
    items: VecDeque<DeviceViewerMessage>,
    closed: bool,
}

#[derive(Default)]
pub struct InputQueue {
    queue: Mutex<Queue>,
    ready: Notify,
}

/// Folds `new` into the newest waiting message when they say the same thing.
fn merge(last: &mut DeviceViewerMessage, new: &DeviceViewerMessage) -> bool {
    use DeviceViewerMessage::{Input, Touch};
    match (last, new) {
        (
            Input {
                action: DeviceAction::Scroll { dx, dy, .. },
            },
            Input {
                action:
                    DeviceAction::Scroll {
                        dx: more_x,
                        dy: more_y,
                        ..
                    },
            },
        ) => {
            *dx += more_x;
            *dy += more_y;
            true
        }
        (
            Touch {
                phase: TouchPhase::Move,
                x,
                y,
            },
            Touch {
                phase: TouchPhase::Move,
                x: new_x,
                y: new_y,
            },
        ) => {
            (*x, *y) = (*new_x, *new_y);
            true
        }
        _ => false,
    }
}

impl InputQueue {
    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// `false` when something the user meant was refused: tell them.
    pub fn push(&self, message: DeviceViewerMessage) -> bool {
        use DeviceViewerMessage::{Input, Touch, Visible};
        let mut queue = self.lock();
        if queue
            .items
            .back_mut()
            .is_some_and(|last| merge(last, &message))
        {
            return true;
        }
        let lifts = matches!(
            message,
            Touch {
                phase: TouchPhase::Up | TouchPhase::Cancel,
                ..
            } | Visible { .. }
        );
        let limit = if lifts { HARD_CAPACITY } else { CAPACITY };
        if queue.items.len() >= limit {
            return matches!(
                message,
                Touch {
                    phase: TouchPhase::Move,
                    ..
                } | Input {
                    action: DeviceAction::Scroll { .. }
                }
            );
        }
        queue.items.push_back(message);
        drop(queue);
        self.ready.notify_one();
        true
    }

    /// The next message; `None` once closed and empty.
    pub async fn pop(&self) -> Option<DeviceViewerMessage> {
        loop {
            {
                let mut queue = self.lock();
                if let Some(message) = queue.items.pop_front() {
                    return Some(message);
                }
                if queue.closed {
                    return None;
                }
            }
            self.ready.notified().await;
        }
    }

    pub fn close(&self) {
        self.lock().closed = true;
        self.ready.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scroll(dy: f32) -> DeviceViewerMessage {
        DeviceViewerMessage::Input {
            action: DeviceAction::Scroll {
                x: 0.5,
                y: 0.5,
                dx: 0.0,
                dy,
            },
        }
    }

    #[tokio::test]
    async fn scrolls_add_up_and_a_full_queue_still_takes_the_lift() {
        let queue = InputQueue::default();
        assert!(queue.push(scroll(0.1)) && queue.push(scroll(0.2)));
        let touch = |phase| DeviceViewerMessage::Touch {
            phase,
            x: 0.0,
            y: 0.0,
        };
        for _ in 1..CAPACITY {
            assert!(queue.push(touch(TouchPhase::Down)));
        }
        assert!(!queue.push(touch(TouchPhase::Down)), "refused when full");
        assert!(queue.push(scroll(0.1)), "dropped without a word");
        assert!(queue.push(touch(TouchPhase::Up)));
        queue.close();
        assert_eq!(queue.pop().await, Some(scroll(0.1 + 0.2)));
        let mut rest = Vec::new();
        while let Some(message) = queue.pop().await {
            rest.push(message);
        }
        assert_eq!(rest.len(), CAPACITY);
        assert_eq!(rest.last(), Some(&touch(TouchPhase::Up)));
    }
}
