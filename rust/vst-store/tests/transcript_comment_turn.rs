//! `TranscriptStore::comment_turn`: what a turn that carried comments came to.

use vst_store::transcript::{open_transcript_store, TURN_STOPPED_TEXT};
use vst_types::comment_threads::CommentTurnState::{self, Answered, Running};
use vst_types::NormalizedEvent;

type Row = (&'static str, &'static str, &'static str);
type Case<'a> = (
    &'a str,
    &'a [Row],
    Option<&'a str>,
    Option<CommentTurnState>,
);

/// Rows as `(kind, turn, text)`.
fn state(rows: &[Row], turn: &str, active: Option<&str>) -> Option<CommentTurnState> {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open_transcript_store(dir.path(), "s").unwrap();
    for (i, (kind, turn, text)) in rows.iter().enumerate() {
        let mut e: NormalizedEvent = serde_json::from_value(serde_json::json!({
            "id": format!("e{i}"), "sessionId": "s", "ts": "2026-01-01T00:00:00Z",
            "provider": "claude", "kind": kind, "turnId": turn, "text": text,
        }))
        .unwrap();
        store.append(&mut e);
    }
    store.comment_turn(turn, active).map(|t| t.state)
}

#[test]
fn only_a_normal_end_with_text_is_answered_and_only_the_live_run_is_running() {
    let user = ("user", "a", "fix");
    let said = ("text", "a", "done");
    let end = ("result", "a", "");
    let cases: &[Case] = &[
        ("running", &[user], Some("a"), Some(Running)),
        ("running with text", &[user, said], Some("a"), Some(Running)),
        ("lost in a crash", &[user, said], None, None),
        ("ended", &[user, said, end], None, Some(Answered)),
        (
            "ended, next one runs",
            &[user, said, end],
            Some("b"),
            Some(Answered),
        ),
        ("ended without text", &[user, end], None, None),
        ("failed", &[user, said, ("error", "a", "boom")], None, None),
        (
            "refused",
            &[user, said, end, ("error", "a", "refused")],
            None,
            None,
        ),
        (
            "stopped",
            &[user, said, ("status", "a", TURN_STOPPED_TEXT)],
            None,
            None,
        ),
        (
            "crashed, a later turn ended",
            &[
                user,
                said,
                ("user", "b", "x"),
                ("text", "b", "y"),
                ("result", "b", ""),
            ],
            None,
            None,
        ),
        (
            "crashed, a later turn runs",
            &[user, ("user", "b", "x")],
            Some("b"),
            None,
        ),
    ];
    for (name, rows, active, want) in cases {
        assert_eq!(state(rows, "a", *active), *want, "{name}");
    }

    // Steered into the run of `r`, which ends it.
    let steered = [
        ("user", "r", "go"),
        ("text", "r", "ok"),
        user,
        ("text", "r", "done"),
    ];
    assert_eq!(state(&steered, "a", Some("r")), Some(Running));
    let ended = [&steered[..], &[("result", "r", "")]].concat();
    assert_eq!(state(&ended, "a", None), Some(Answered));
    // Text from before the steer is not an answer to it.
    let silent = [
        ("user", "r", "go"),
        ("text", "r", "ok"),
        user,
        ("result", "r", ""),
    ];
    assert_eq!(state(&silent, "a", None), None);
}
