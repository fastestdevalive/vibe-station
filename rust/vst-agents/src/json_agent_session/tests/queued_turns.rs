use super::*;

/// 1.T7 — cancel_queued_turn persists EXACTLY ONE event for that turn
/// (Decision 7): the `cancelled: true` row is now the only row, not the
/// second of two.
#[tokio::test]
async fn cancel_queued_turn_still_persists_cancelled_event() {
    let s = session();
    let res = s.enqueue("hello".into(), vec![], None, None);

    let cancelled = s.cancel_queued_turn(&res.turn_id);
    assert!(cancelled, "cancel of a queued turn should succeed");

    let events: Vec<_> = s
        .read_transcript()
        .into_iter()
        .filter(|e| e.turn_id.as_deref() == Some(res.turn_id.as_str()))
        .collect();
    assert_eq!(events.len(), 1, "exactly one row for a cancelled turn");
    assert_eq!(
        events[0].cancelled,
        Some(true),
        "the single row must carry cancelled: true"
    );
}

/// 2.T1 — get_meta() reports queued_turns for every turn still in the live
/// queue (Decision 3). No `.await` in between, so the spawned drain task
/// provably hasn't run yet and both turns are still in `s.queue`.
#[tokio::test]
async fn get_meta_reports_queued_turns_from_queue() {
    let s = session();
    let a = s.enqueue("first".into(), vec![], None, None);
    let b = s.enqueue("second".into(), vec![], None, None);

    let queued = s.get_meta().queued_turns;
    assert_eq!(queued.len(), 2, "both queued turns must be reported");

    let by_id: std::collections::HashMap<String, String> = queued
        .iter()
        .map(|qt| (qt.turn_id.clone(), qt.message.clone()))
        .collect();
    assert_eq!(by_id.get(&a.turn_id).map(|s| s.as_str()), Some("first"));
    assert_eq!(by_id.get(&b.turn_id).map(|s| s.as_str()), Some("second"));
}

/// 2.T2 — get_meta() reports queued_turns for a turn withdrawn into the
/// editing hold (Decision 3) — a held turn has no persisted transcript
/// event post-fix, so its text must still be surfaced from `s.holds`.
#[tokio::test]
async fn get_meta_reports_queued_turns_from_holds() {
    let s = session();
    let res = s.enqueue("original".into(), vec![], None, None);
    let held = s.begin_edit_queued_turn(&res.turn_id);
    assert!(held.is_some(), "turn should be withdrawable into the hold");

    let queued = s.get_meta().queued_turns;
    assert_eq!(queued.len(), 1, "the held turn must still be reported");
    assert_eq!(queued[0].turn_id, res.turn_id);
    assert_eq!(queued[0].message, "original");
}
