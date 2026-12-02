//! Dev-sandbox held rows (`dev-keep-working`): split out to keep `mod.rs` under the line limit.

use super::*;

/// Dev-held live session: reports the seeded held state until Stop / a real send.
#[tokio::test]
async fn dev_held_live_session_keeps_held_meta_until_stop() {
    let s = session();
    std::fs::create_dir_all(&s.0.data_dir).unwrap();
    std::fs::write(s.0.data_dir.join(dev_hold::DEV_QUEUE_FILE), r#"["a","b"]"#).unwrap();
    // Off (the default without the feature): plain idle meta.
    assert_eq!(s.get_meta().turn_state, TurnState::Idle);
    s.set_dev_held_for_test(true);
    let m = s.get_meta();
    assert_eq!(m.turn_state, TurnState::Responding);
    assert_eq!(m.queue_depth, 2);
    assert_eq!(m.queued_turns[0].message, "a");
    // Cancelling a seeded id is a clean "not found" (the route maps it to 404), never a panic.
    assert!(!s.cancel_queued_turn(&m.queued_turn_ids[0]));
    assert!(s.begin_edit_queued_turn(&m.queued_turn_ids[0]).is_none());
    // Stop reports success and clears the hold.
    assert!(s.stop_active_turn(None));
    let m = s.get_meta();
    assert_eq!(m.turn_state, TurnState::Idle);
    assert!(m.queued_turns.is_empty());
}

/// Stop on a dev-held row must also move the DISPLAYED status: the same decider a real
/// Stop ends in writes `waiting_for_human` and broadcasts `session:state`.
#[tokio::test]
async fn dev_held_stop_settles_the_lifecycle_through_the_decider() {
    let s = session();
    let mut rx = s.0.broadcaster.0.subscribe();
    s.set_dev_held_for_test(true);
    assert!(s.stop_active_turn(None));
    let got = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            match rx.recv().await {
                Ok(vst_types::ServerEvent::SessionState {
                    session_id,
                    state,
                    reason,
                }) => return (session_id, state, reason),
                Ok(_) => continue,
                Err(e) => panic!("broadcast closed: {e}"),
            }
        }
    })
    .await
    .expect("session:state after Stop");
    assert_eq!(got.0, "s1");
    assert_eq!(got.1, LifecycleState::WaitingForHuman);
    assert_eq!(got.2, None);
    // A second Stop is a no-op (hold already released).
    assert!(!s.stop_active_turn(None));
}

#[tokio::test]
async fn dev_held_is_replaced_by_a_real_send() {
    let s = session();
    std::fs::create_dir_all(&s.0.data_dir).unwrap();
    std::fs::write(s.0.data_dir.join(dev_hold::DEV_QUEUE_FILE), r#"["a"]"#).unwrap();
    s.set_dev_held_for_test(true);
    let res = s.enqueue("real".into(), vec![], None, None);
    let m = s.get_meta();
    assert!(m
        .queued_turn_ids
        .iter()
        .all(|id| !id.starts_with("dev-queued-")));
    assert!(m.queued_turn_ids.contains(&res.turn_id) || m.turn_state == TurnState::Responding);
    assert!(m.queued_turn_ids.len() <= 1);
}
