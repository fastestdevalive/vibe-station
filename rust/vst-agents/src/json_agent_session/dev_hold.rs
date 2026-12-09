//! Dev-sandbox-only overlay for a SEEDED `working` Rich Chat session that has no live turn
//! (`VST_DEV_KEEP_WORKING=1`, see `vst_git::dev_switch`). With the switch off this is a no-op.
//!
//! A stored `working` row with no live `JsonAgentSession` otherwise reads as an idle meta
//! (`assemble_meta`), so the composer shows no Stop button and no queue. This lifts the meta to
//! `responding` and, if the seed wrote `dev-queue.json` (a JSON array of message strings) in the
//! session's data dir, lists them as queued turns. It never touches the store, the lifecycle
//! axis or a live session: a live session created for the row keeps it via `State::dev_held` until a real turn / Stop.

use std::path::Path;

use vst_types::{LifecycleState, QueuedTurnMeta, SessionMeta, TurnState};

/// File the demo seed drops beside `messages.jsonl`.
pub const DEV_QUEUE_FILE: &str = "dev-queue.json";

/// Whether a freshly built live session starts in the held state: the switch is on and its stored
/// lifecycle is `working` (a seeded row; a real session starts `not_started`/`idle`).
pub fn starts_held(lifecycle: LifecycleState, keep: bool) -> bool {
    keep && lifecycle == LifecycleState::Working
}

/// Apply the overlay. `keep` is `vst_git::dev_switch::keep_working()` (a parameter for tests).
pub fn overlay_held_meta(
    meta: &mut SessionMeta,
    lifecycle: LifecycleState,
    data_dir: &Path,
    keep: bool,
) {
    if !keep || lifecycle != LifecycleState::Working || meta.turn_state != TurnState::Idle {
        return;
    }
    meta.turn_state = TurnState::Responding;
    let queued: Vec<String> = std::fs::read(data_dir.join(DEV_QUEUE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    for (i, message) in queued.into_iter().enumerate() {
        let turn_id = format!("dev-queued-{}-{i}", meta.session_id);
        meta.queued_turn_ids.push(turn_id.clone());
        meta.queued_turns.push(QueuedTurnMeta {
            turn_id,
            message,
            attachments: None,
            mentions: None,
            comments: None,
            client_message_id: None,
        });
    }
    meta.queue_depth = meta.queued_turns.len() as i64;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json_agent_session::meta::{assemble_meta, MetaOptions};
    use vst_store::transcript::TranscriptMeta;

    fn idle_meta() -> SessionMeta {
        assemble_meta(
            &MetaOptions {
                session_id: "s1".into(),
                cli: "claude".into(),
                mode_id: None,
                mode_name: None,
                model_override: None,
                cwd: None,
                model_overridden: false,
                requested_model: None,
            },
            &TranscriptMeta::default(),
        )
    }

    #[test]
    fn starts_held_needs_switch_and_working() {
        assert!(starts_held(LifecycleState::Working, true));
        assert!(!starts_held(LifecycleState::Working, false));
        assert!(!starts_held(LifecycleState::Idle, true));
    }

    #[test]
    fn off_is_a_noop() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(DEV_QUEUE_FILE), r#"["a"]"#).unwrap();
        let mut m = idle_meta();
        overlay_held_meta(&mut m, LifecycleState::Working, dir.path(), false);
        assert_eq!(m.turn_state, TurnState::Idle);
        assert!(m.queued_turns.is_empty());
    }

    #[test]
    fn on_lifts_working_and_lists_the_queue() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(DEV_QUEUE_FILE), r#"["first","second"]"#).unwrap();
        let mut m = idle_meta();
        overlay_held_meta(&mut m, LifecycleState::Working, dir.path(), true);
        assert_eq!(m.turn_state, TurnState::Responding);
        assert_eq!(m.queue_depth, 2);
        assert_eq!(m.queued_turn_ids.len(), 2);
        assert_eq!(m.queued_turns[1].message, "second");
    }

    #[test]
    fn on_ignores_non_working_and_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut idle = idle_meta();
        overlay_held_meta(&mut idle, LifecycleState::Idle, dir.path(), true);
        assert_eq!(idle.turn_state, TurnState::Idle);
        let mut m = idle_meta();
        overlay_held_meta(&mut m, LifecycleState::Working, dir.path(), true);
        assert_eq!(m.turn_state, TurnState::Responding);
        assert!(m.queued_turns.is_empty());
    }
}
