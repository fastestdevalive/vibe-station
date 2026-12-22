//! Byte-bounded pages that start and end inside a turn.

use std::path::Path;

use vst_store::transcript::{open_transcript_store, TranscriptStore, WINDOW_BYTE_BUDGET};
use vst_types::{NormalizedEvent, NormalizedEventKind as Kind};

const SESSION_ID: &str = "test-session";
const B: usize = WINDOW_BYTE_BUDGET;

fn ev(kind: Kind, turn_id: &str, text: &str) -> NormalizedEvent {
    NormalizedEvent {
        session_id: SESSION_ID.into(),
        kind,
        turn_id: Some(turn_id.into()),
        text: Some(text.into()),
        ..NormalizedEvent::default()
    }
}

/// A `user` row followed by repeating thinking / text / tool groups, `rows` long.
fn long_turn(turn_id: &str, rows: usize, pad: usize) -> Vec<NormalizedEvent> {
    let pad = "x".repeat(pad);
    let mut out = vec![ev(Kind::User, turn_id, "go")];
    for i in 1..rows {
        let group = i / 10;
        let kind = match i % 10 {
            0..=5 => Kind::Thinking,
            6 | 7 => Kind::Text,
            8 => Kind::ToolUse,
            _ => Kind::ToolResult,
        };
        let mut e = ev(kind, turn_id, &pad);
        if matches!(kind, Kind::ToolUse | Kind::ToolResult) {
            e.tool_id = Some(format!("{turn_id}-{group}"));
        }
        out.push(e);
    }
    out
}

fn store_with(dir: &Path, mut events: Vec<NormalizedEvent>) -> TranscriptStore {
    let mut store = open_transcript_store(dir, SESSION_ID).unwrap();
    let n = events.len();
    assert_eq!(store.append_batch(&mut events).unwrap(), n);
    store
}

fn sql(dir: &Path, statement: &str) {
    rusqlite::Connection::open(dir.join("messages.db"))
        .unwrap()
        .execute(statement, [])
        .unwrap();
}

fn seqs(events: &[NormalizedEvent]) -> Vec<i64> {
    events.iter().map(|e| e.log_seq.unwrap()).collect()
}

fn bytes(events: &[NormalizedEvent]) -> usize {
    events
        .iter()
        .map(|e| serde_json::to_string(e).unwrap().len())
        .sum()
}

/// `page_before` from `cursor` to the top; returns every seq seen, ascending.
fn walk_back(store: &TranscriptStore, mut cursor: i64, limit: i64) -> Vec<i64> {
    let mut all = Vec::new();
    loop {
        let page = store.page_before(cursor, limit);
        assert!(page.payload_bytes <= B, "{}", page.payload_bytes);
        let next = page.oldest_seq.expect("non-empty page");
        assert!(next < cursor, "paging must make progress");
        let mut got = seqs(&page.events);
        got.extend(all);
        all = got;
        cursor = next;
        if !page.has_more {
            return all;
        }
    }
}

#[test]
fn long_turn_pages_are_bounded_and_complete() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_with(dir.path(), long_turn("t1", 15_000, 200));
    let every: Vec<i64> = (0..15_000).collect();

    let tail = store.tail(15, B);
    assert!(tail.payload_bytes <= B);
    assert!(tail.payload_bytes > B / 4);
    assert!(tail.has_more);
    assert_eq!(tail.turns_before, 1);
    let oldest = tail.oldest_seq.unwrap();
    assert_eq!(seqs(&tail.events), (oldest..15_000).collect::<Vec<_>>());

    let mut walked = walk_back(&store, oldest, 20);
    walked.extend(seqs(&tail.events));
    assert_eq!(walked, every);

    let mut forward = Vec::new();
    let mut cursor = -1;
    loop {
        let page = store.since(cursor, None);
        assert!(page.payload_bytes <= B);
        forward.extend(seqs(&page.events));
        cursor = page.next_seq.unwrap();
        if !page.has_more {
            break;
        }
    }
    assert_eq!(forward, every);

    for seq in [0, 7_500, 14_999] {
        let page = store.page_around(seq, 15, B).unwrap();
        assert!(bytes(&page.events) <= B, "around {seq}");
        let got = seqs(&page.events);
        assert!(got.contains(&seq), "around {seq}");
        assert!(got.windows(2).all(|w| w[1] == w[0] + 1), "contiguous");
        assert_eq!(page.oldest_seq, got.first().copied());
        assert_eq!(page.has_more, got[0] > 0);
        assert_eq!(page.turns_before, i64::from(got[0] > 0));
    }
    // An outline jump (the turn start) opens at the turn's user row.
    assert_eq!(store.page_around(0, 15, B).unwrap().oldest_seq, Some(0));
}

#[test]
fn mid_turn_cursors_with_superseded_and_steered_rows() {
    let dir = tempfile::tempdir().unwrap();
    let mut events = vec![ev(Kind::User, "t0", "old"), ev(Kind::Text, "t0", "reply")];
    events.extend(long_turn("t1", 2_000, 400));
    let steer_at = events.len();
    events.push(ev(Kind::User, "t2", "steer"));
    events.extend(long_turn("t1", 2_000, 400).split_off(1));
    let store = store_with(dir.path(), events);
    let steer = steer_at as i64;

    // Everything before the steered row's neighbourhood that is superseded
    // neither counts as a turn nor as older history.
    sql(
        dir.path(),
        "UPDATE message SET superseded = 1 WHERE seq < 2",
    );
    let tail = store.tail(15, B);
    assert!(tail.oldest_seq.unwrap() > steer);
    assert_eq!(tail.turns_before, 2);
    assert!(tail.has_more);

    let page = store.page_before(steer + 1, 5);
    assert!(page.oldest_seq.unwrap() < steer);
    assert_eq!(
        page.turns_before, 1,
        "the cut turn counts, the steer does not"
    );

    let first = store.page_before(3, 20);
    assert_eq!(first.oldest_seq, Some(2));
    assert!(!first.has_more);
    assert_eq!(first.turns_before, 0);
}

#[test]
fn page_before_keeps_the_row_limit_over_the_budget() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_with(dir.path(), long_turn("t1", 200, 10_000));
    let page = store.page_before(200, 100);
    assert_eq!(seqs(&page.events), (100..200).collect::<Vec<_>>());
    assert!(page.payload_bytes > B);
    assert!(page.has_more);
}

#[test]
fn page_around_edges_do_not_panic() {
    let dir = tempfile::tempdir().unwrap();
    let mut events = long_turn("old", 3, 10);
    events.extend(long_turn("t1", 2_000, 400));
    let store = store_with(dir.path(), events);
    sql(
        dir.path(),
        "UPDATE message SET superseded = 1 WHERE seq < 3",
    );

    // Older than the first live row.
    let stale = store.page_around(0, 15, B).unwrap();
    assert_eq!(stale.oldest_seq, Some(3));
    assert!(!stale.has_more);

    let end = store.page_around(i64::MAX, 15, B).unwrap();
    assert_eq!(seqs(&end.events).last(), Some(&2_002));
    assert!(bytes(&end.events) <= B);
}

#[test]
fn malformed_row_in_a_cut_zone_neither_panics_nor_stalls() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_with(dir.path(), long_turn("t1", 3_000, 400));
    // Every other row broken, so page starts and their context rows hit them.
    sql(
        dir.path(),
        "UPDATE message SET payload = '{not json' || payload WHERE seq % 2 = 1",
    );
    let tail = store.tail(15, B);
    assert!(tail.payload_bytes <= B);
    let oldest = tail.oldest_seq.unwrap();
    let walked = walk_back(&store, oldest, 1);
    assert_eq!(
        walked,
        (0..oldest).filter(|s| s % 2 == 0).collect::<Vec<_>>()
    );
    // Odd targets are broken rows, even ones are valid and must be in the page.
    for seq in [0, 1_501, 2_999, 2, 1_500, 2_998] {
        let page = store.page_around(seq, 15, B).unwrap();
        assert!(bytes(&page.events) <= B);
        if seq % 2 == 0 {
            assert!(seqs(&page.events).contains(&seq), "target {seq}");
        }
    }
}

#[test]
fn tail_that_cannot_size_rows_serves_a_few_rows_not_the_whole_turn() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_with(dir.path(), long_turn("t1", 3_000, 400));
    // A non-integer seq inside the budget makes the sizing scan fail.
    sql(
        dir.path(),
        "INSERT INTO message (session_id, seq, ts, kind, turn_id, payload)
         VALUES ('test-session', 2900.5, '', 'status', 't1', '{}')",
    );

    let tail = store.tail(15, B);
    assert_eq!(seqs(&tail.events), (2_980..3_000).collect::<Vec<_>>());
    assert_eq!(tail.oldest_seq, Some(2_980));
    assert!(tail.has_more);
}

#[test]
fn unbudgeted_reads_stay_complete_and_an_oversized_row_is_sent_alone() {
    let dir = tempfile::tempdir().unwrap();
    let mut events = long_turn("t1", 2_000, 400);
    events.push(ev(Kind::Text, "t1", &"y".repeat(B + 1)));
    let store = store_with(dir.path(), events);

    assert_eq!(store.tail(15, usize::MAX).events.len(), 2_001);
    assert_eq!(store.read_all().len(), 2_001);

    assert_eq!(seqs(&store.tail(15, B).events), vec![2_000]);
    assert_eq!(seqs(&store.since(1_999, None).events), vec![2_000]);
    assert_eq!(
        seqs(&store.page_around(2_000, 15, B).unwrap().events),
        vec![2_000]
    );
    let before = store.since(1_998, None);
    assert_eq!(seqs(&before.events), vec![1_999]);
    assert!(before.has_more);
}
