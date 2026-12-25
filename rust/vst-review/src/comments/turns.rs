//! What became of the turn that carried a comment: derived on the way to a
//! client, never stored. The transcript belongs to the agent engine, so the
//! daemon hands in the reader.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use vst_types::comment_threads::{CommentTurn, MessageState, USER_AUTHOR};
use vst_types::{AsyncResult, CommentThread};

use crate::comments::handle::{or_warn, ReviewHandle};

/// `(session_id, turn_ids)` to what became of each turn that can be told.
pub type TurnReader =
    Arc<dyn Fn(String, Vec<String>) -> AsyncResult<HashMap<String, CommentTurn>> + Send + Sync>;

/// The message that can show a turn state: the thread is open and its newest
/// sent message is the user's, carried by a turn. `(index, session, turn)`.
fn waiting(thread: &CommentThread) -> Option<(usize, &str, &str)> {
    if thread.resolved_at.is_some() {
        return None;
    }
    let (at, m) = thread
        .messages
        .iter()
        .enumerate()
        .rfind(|(_, m)| m.state == MessageState::Sent)?;
    if m.author != USER_AUTHOR {
        return None;
    }
    Some((at, m.sent_to.as_deref()?, m.turn_id.as_deref()?))
}

impl ReviewHandle {
    /// Wire the transcript reader (first call wins).
    pub fn set_turn_reader(&self, reader: TurnReader) {
        let _ = self.0.turns.set(reader);
    }

    /// Fill `CommentMessage::turn` on threads about to leave the daemon.
    pub async fn with_turns(&self, threads: &mut [CommentThread]) {
        let Some(reader) = self.0.turns.get() else {
            return;
        };
        let mut asked: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (_, session, turn) in threads.iter().filter_map(waiting) {
            asked
                .entry(session.to_string())
                .or_default()
                .push(turn.to_string());
        }
        for (session, mut turns) in asked {
            turns.sort();
            turns.dedup();
            let found = reader(session.clone(), turns).await;
            for thread in threads.iter_mut() {
                let hit = waiting(thread).and_then(|(at, s, turn)| {
                    (s == session).then(|| found.get(turn).map(|t| (at, *t)))?
                });
                if let Some((at, state)) = hit {
                    thread.messages[at].turn = Some(state);
                }
            }
        }
    }

    /// Push the threads whose turn state a turn end of this session changes.
    pub(crate) async fn push_turn_ended(&self, session_id: &str) {
        let waiting = self.0.store.comment_threads_waiting_on(session_id).await;
        self.push_threads(&or_warn(waiting, "listing comments of a turn"));
    }
}
