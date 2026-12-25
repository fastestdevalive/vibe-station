//! Revert and Undo on the stored rows: which rows are hidden, which come back,
//! and that the outline and search follow the live rows.

use vst_store::transcript::{open_transcript_store, NativeWatermark, TranscriptStore};
use vst_store::transcript_revert::ChatOrigin;
use vst_store::transcript_search::{SearchRequest, SearchScope};
use vst_types::{NormalizedEvent, NormalizedEventKind, RevertCard};

fn event(kind: &str, turn: &str, text: &str) -> NormalizedEvent {
    let mut ev: NormalizedEvent = serde_json::from_value(serde_json::json!({
        "id": format!("{turn}-{kind}"),
        "sessionId": "s1",
        "ts": "2026-01-01T00:00:00Z",
        "provider": "claude",
        "kind": kind,
    }))
    .unwrap();
    ev.turn_id = Some(turn.into());
    ev.text = Some(text.into());
    ev
}

fn add_turn(store: &mut TranscriptStore, turn: &str, word: &str) -> i64 {
    let first = store.append(&mut event("user", turn, word));
    store.append(&mut event("text", turn, "ok"));
    first
}

fn revert(store: &mut TranscriptStore, from_seq: i64, id: &str) -> Vec<String> {
    let mut card = event("revert", &format!("revert-{id}"), "");
    card.kind = NormalizedEventKind::Revert;
    card.revert_card = Some(RevertCard {
        revert_id: id.into(),
        reverted_to: card.ts.clone(),
        messages_removed: 1,
        files_reverted: 0,
        memory: vst_types::ChatMemory::Exact,
    });
    store.commit_revert(from_seq, id, &mut card, None).unwrap()
}

fn live_turns(store: &TranscriptStore) -> Vec<String> {
    let mut turns: Vec<String> = store
        .read_all()
        .into_iter()
        .filter_map(|e| e.turn_id)
        .collect();
    turns.dedup();
    turns
}

fn outline_labels(store: &mut TranscriptStore) -> Vec<String> {
    while !store.catch_up_step().unwrap() {}
    let window = store.outline_window(0, 100).unwrap().unwrap();
    window.turns.into_iter().map(|t| t.label).collect()
}

fn hits(store: &mut TranscriptStore, word: &str) -> usize {
    let request = SearchRequest {
        q: word.to_string(),
        scope: SearchScope::All,
        after: None,
        limit: 100,
        snippets: false,
    };
    while !store.backfill_step().unwrap() {}
    store.search(&request).unwrap().total
}

#[test]
fn undo_brings_back_only_the_rows_its_own_revert_hid() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open_transcript_store(dir.path(), "s1").unwrap();
    add_turn(&mut store, "t1", "alpha");
    add_turn(&mut store, "t2", "bravo");
    let t3 = add_turn(&mut store, "t3", "charlie");
    store.set_native_watermark("claude", "7");

    // Revert A removes t3, revert B removes t2 (and A's card).
    revert(&mut store, t3, "a");
    assert!(store.get_native_watermark().is_none());
    let t2 = store.first_seq_of_turn("t2").unwrap();
    let mut removed = revert(&mut store, t2, "b");
    removed.sort();
    assert_eq!(removed, ["revert-a", "t2"]);

    let old = ChatOrigin {
        must_load: true,
        history_path: None,
    };
    let mark = NativeWatermark {
        cli: "claude".into(),
        cursor: "7".into(),
    };
    store.commit_undo("b", Some(&old), Some(&mark)).unwrap();

    assert_eq!(live_turns(&store), ["t1", "t2", "revert-a"]);
    assert_eq!(store.chat_origin(), Some(old));
    assert_eq!(store.get_native_watermark(), Some(mark));
    assert!(store.revert_card_live("a").unwrap());
    assert!(!store.revert_card_live("b").unwrap());
    assert_eq!(outline_labels(&mut store), ["alpha", "bravo"]);
    assert_eq!(hits(&mut store, "bravo"), 1);
    assert_eq!(hits(&mut store, "charlie"), 0);
    // A card is not history.
    assert_eq!(store.count_since_last_break(), 4);
}

#[test]
fn undo_hides_the_card_and_the_automatic_turn_after_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open_transcript_store(dir.path(), "s1").unwrap();
    add_turn(&mut store, "t1", "alpha");
    let t2 = add_turn(&mut store, "t2", "bravo");
    revert(&mut store, t2, "a");
    store.append(&mut event("text", "notif-1", "background"));

    let mut removed = store.commit_undo("a", None, None).unwrap();
    removed.sort();

    assert_eq!(removed, ["notif-1", "revert-a"]);
    assert_eq!(live_turns(&store), ["t1", "t2"]);
    // Without a live card there is nothing to undo, and nothing changes.
    assert!(store.commit_undo("a", None, None).is_err());
    assert_eq!(live_turns(&store), ["t1", "t2"]);
}
