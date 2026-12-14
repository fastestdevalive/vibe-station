use super::*;
use vst_store::transcript::{open_transcript_store, ImportOptions};

const ID: &str = "11111111-1111-4111-8111-111111111111";
const FIXTURE_HOME: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/grok/tui-session/home"
);

fn request() -> NativeImportRequest {
    NativeImportRequest {
        session_id: "grok-test".into(),
        agent_chat_id: ID.into(),
        cwd: "/tmp".into(),
        watermark: None,
        account_dir: None,
    }
}

fn change(req: &NativeImportRequest, exported: &str, seal: bool) -> NativeHistoryChange {
    reconcile(req, parse_export(exported).unwrap(), None, seal).unwrap()
}

#[test]
fn legacy_watermark_and_rewind_import_only_the_replacement() {
    let source = find_updates_jsonl(Path::new(FIXTURE_HOME), ID).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("updates.jsonl");
    std::fs::copy(
        source.with_file_name("summary.json"),
        dir.path().join("summary.json"),
    )
    .unwrap();
    let original = std::fs::read_to_string(source).unwrap();
    std::fs::write(&path, &original).unwrap();
    let mut req = request();
    let (turns, lines) = read_legacy(&path, ID).unwrap();
    assert_eq!(lines, 3);
    let first = reconcile(&req, turns, Some(lines), false).unwrap();
    assert_eq!(first.result.events.len(), 2);
    let old_id = first.result.events[0].turn_id.clone().unwrap();
    assert_eq!(first.result.events[1].turn_id.as_ref(), Some(&old_id));
    let rewind = serde_json::json!({
        "method": "_x.ai/session/update",
        "params": {"sessionId": ID, "update": {
            "sessionUpdate": "rewind_marker", "target_prompt_index": 0
        }}
    });
    let replacement = original.replace("hello from fixture", "replacement");
    std::fs::write(&path, format!("{original}\n{rewind}\n{replacement}")).unwrap();
    let (turns, lines) = read_legacy(&path, ID).unwrap();
    req.watermark = Some(first.result.next_watermark);
    let next = reconcile(&req, turns, Some(lines), false).unwrap();
    assert_eq!(next.superseded_turn_ids, vec![old_id]);
    assert_eq!(next.result.events.len(), 2);
    assert_eq!(next.result.events[0].text.as_deref(), Some("replacement"));

    req.watermark = Some("3".into());
    let (turns, lines) = read_legacy(&path, ID).unwrap();
    let migrated = reconcile(&req, turns, Some(lines), false).unwrap();
    assert_eq!(migrated.result.events.len(), 2);
}

#[test]
fn legacy_partial_tail_remains_available_to_the_next_import() {
    let source = find_updates_jsonl(Path::new(FIXTURE_HOME), ID).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("updates.jsonl");
    std::fs::copy(
        source.with_file_name("summary.json"),
        dir.path().join("summary.json"),
    )
    .unwrap();
    let original = std::fs::read_to_string(source).unwrap();
    let mut records = original.lines();
    let user = records.next().unwrap();
    let reply = records.next().unwrap();
    let split = reply.len() / 2;
    std::fs::write(&path, format!("{user}\n{}", &reply[..split])).unwrap();

    let (_, lines) = read_legacy(&path, ID).unwrap();
    assert_eq!(lines, 1);

    std::fs::write(&path, format!("{user}\n{reply}\n")).unwrap();
    let (turns, lines) = read_legacy(&path, ID).unwrap();
    assert_eq!(lines, 2);
    assert_eq!(turns.len(), 1);
    assert!(!turns[0].assistant.is_empty());
}

#[cfg(unix)]
#[test]
fn discovery_skips_symlink_roots_cycles_and_invalid_candidates() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    let sessions = home.path().join("sessions");
    symlink(Path::new(FIXTURE_HOME).join("sessions"), &sessions).unwrap();
    assert!(find_updates_jsonl(home.path(), ID).is_none());
    std::fs::remove_file(&sessions).unwrap();
    let invalid = sessions.join("a").join(ID);
    let valid = sessions.join("b").join(ID);
    std::fs::create_dir_all(&invalid).unwrap();
    std::fs::create_dir_all(&valid).unwrap();
    symlink(&sessions, sessions.join("cycle")).unwrap();
    let fixture = find_updates_jsonl(Path::new(FIXTURE_HOME), ID).unwrap();
    symlink(&fixture, invalid.join("updates.jsonl")).unwrap();
    for dir in [&invalid, &valid] {
        std::fs::copy(
            fixture.with_file_name("summary.json"),
            dir.join("summary.json"),
        )
        .unwrap();
    }
    std::fs::copy(&fixture, valid.join("updates.jsonl")).unwrap();
    let expected = valid.join("updates.jsonl");
    assert_eq!(find_updates_jsonl(home.path(), ID), Some(expected));
    std::fs::write(valid.join("summary.json"), "{}").unwrap();
    assert!(find_updates_jsonl(home.path(), ID).is_none());
}

#[test]
fn terminal_reply_imports_once_and_rewind_replaces_the_prior_import() {
    let dir = tempfile::tempdir().unwrap();
    let mut req = request();
    let mut store = open_transcript_store(dir.path(), &req.session_id).unwrap();
    let rich_chat = "## User\n\nRich Chat question\n\n## Assistant\n\nRich Chat answer\n";
    let terminal = "## User\n\nTerminal question\n\n## Assistant\n\nTerminal answer\n";
    let replacement = "## User\n\nNew Terminal question\n\n## Assistant\n\nNew Terminal answer\n";
    req.watermark = Some(change(&req, rich_chat, true).result.next_watermark);
    for (tail, expected) in [
        (terminal, 2),
        (terminal, 0),
        (replacement, 2),
        (replacement, 0),
    ] {
        let next = change(&req, &format!("{rich_chat}\n{tail}"), false);
        assert_eq!(next.result.events.len(), expected);
        store
            .import_reconciled_transaction(
                next.result.events,
                ImportOptions {
                    cli: "grok".into(),
                    cursor: next.result.next_watermark,
                },
                &next.superseded_turn_ids,
                next.dedupe_content,
            )
            .unwrap();
        req.watermark = Some(store.get_native_watermark().unwrap().cursor);
        let persisted = store.read_all();
        assert_eq!(persisted.len(), 2);
        let latest = change(&request(), tail, false).result.events;
        assert_eq!(persisted[0].text, latest[0].text);
        assert_eq!(persisted[1].text, latest[1].text);
    }
}

#[test]
fn export_keeps_role_headings_inside_code_fences() {
    let turns =
        parse_export("## User\n\nQuestion\n\n## Assistant\n\n```md\n## User\n```\n").unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].assistant.trim(), "```md\n## User\n```");
    assert!(parse_export("unexpected command output").is_none());
}

#[test]
fn rewind_can_replace_a_proven_rich_chat_turn() {
    let original = "## User\n\nOriginal prompt\n\n## Assistant\n\nOriginal reply\n";
    let replacement = "## User\n\nReplacement prompt\n\n## Assistant\n\nReplacement reply\n";
    let mut req = request();
    let live = change(&req, original, false).result.events;
    let live_id = live[0].turn_id.clone().unwrap();
    let mut cursor: Cursor =
        serde_json::from_str(&change(&req, original, true).result.next_watermark).unwrap();
    link_transcript(&mut cursor, &live).unwrap();
    req.watermark = Some(serde_json::to_string(&cursor).unwrap());
    let next = change(&req, replacement, false);
    assert_eq!(next.superseded_turn_ids, vec![live_id]);
    assert_eq!(next.result.events.len(), 2);
}

#[test]
fn export_tool_sections_are_not_part_of_the_reply() {
    for (fixture, turns_expected) in [
        (
            include_str!("../../tests/fixtures/grok/export-terminal-phantom-grok.md"),
            2,
        ),
        (
            include_str!("../../tests/fixtures/grok/export-acp-echo-hi.md"),
            1,
        ),
    ] {
        let turns = parse_export(fixture).unwrap();
        assert_eq!(turns.len(), turns_expected);
        for turn in &turns {
            for leaked in ["## Tools", "- Execute:", "- Read:", "## Assistant"] {
                assert!(!turn.assistant.contains(leaked), "{}", turn.assistant);
            }
        }
    }
    let turns = parse_export(include_str!(
        "../../tests/fixtures/grok/export-acp-echo-hi.md"
    ))
    .unwrap();
    assert_eq!(
        turns[0].assistant.trim(),
        "I'll run `echo hi`, then reply with OK.\n\nOK"
    );
}

#[test]
fn a_prose_tools_heading_stays_in_the_reply() {
    let turns =
        parse_export("## User\n\nQ\n\n## Assistant\n\n## Tools\n\nUse a hammer.\n").unwrap();
    assert_eq!(turns[0].assistant.trim(), "## Tools\n\nUse a hammer.");
}

#[test]
fn legacy_chunks_around_a_tool_call_are_paragraphs_and_still_link_to_the_live_turn() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("updates.jsonl");
    std::fs::write(
        dir.path().join("summary.json"),
        serde_json::json!({"info": {"id": ID, "cwd": "/tmp"}}).to_string(),
    )
    .unwrap();
    let row = |kind: &str, text: &str| {
        let update = serde_json::json!({
            "sessionUpdate": kind, "content": {"type": "text", "text": text}
        });
        let row = serde_json::json!({
            "method": "session/update", "params": {"sessionId": ID, "update": update}
        });
        format!("{row}\n")
    };
    std::fs::write(
        &path,
        [
            row("user_message_chunk", "Run it"),
            row("agent_message_chunk", "Running."),
            row("tool_call", ""),
            row("agent_message_chunk", "OK"),
        ]
        .concat(),
    )
    .unwrap();
    let (turns, lines) = read_legacy(&path, ID).unwrap();
    assert_eq!(turns[0].assistant, "Running.\n\nOK");

    let live = change(
        &request(),
        "## User\n\nRun it\n\n## Assistant\n\nRunning.OK\n",
        false,
    )
    .result
    .events;
    let live_id = live[0].turn_id.clone();
    let mut cursor: Cursor = serde_json::from_str(
        &reconcile(&request(), turns, Some(lines), true)
            .unwrap()
            .result
            .next_watermark,
    )
    .unwrap();
    link_transcript(&mut cursor, &live).unwrap();
    assert_eq!(cursor.turns[0].imported_id, live_id);
}

#[test]
fn a_failed_seal_does_not_reimport_rich_chat_turns() {
    let turn = |word: &str| format!("## User\n\nSay {word}\n\n## Assistant\n\n{word}\n\n");
    let mut req = request();
    let first = change(&req, &turn("ONE"), false);
    let mut transcript = first.result.events;
    req.watermark = Some(first.result.next_watermark);
    // Rich Chat adds TWO, then the seal cannot read the history.
    let live = change(&request(), &turn("TWO"), false).result.events;
    let live_id = live[0].turn_id.clone();
    transcript.extend(live);
    req.watermark = seal_change(&req, None, &transcript);

    let history = [turn("ONE"), turn("TWO"), turn("THREE")].concat();
    let next = change(&req, &history, false);
    let texts: Vec<_> = next.result.events.iter().map(|e| e.text.clone()).collect();
    assert_eq!(texts, [Some("Say THREE".into()), Some("THREE".into())]);
    let cursor: Cursor = serde_json::from_str(&next.result.next_watermark).unwrap();
    assert_eq!(cursor.turns[1].imported_id, live_id);
    assert!(cursor.pending.is_empty());

    req.watermark = Some(next.result.next_watermark);
    let repeated = change(&req, &[history, turn("TWO")].concat(), false);
    assert_eq!(repeated.result.events.len(), 2);
    assert_eq!(repeated.result.events[0].text.as_deref(), Some("Say TWO"));
}

#[test]
fn a_pending_rewind_keeps_the_prior_turns_and_remembers_new_live_ones() {
    let mut req = request();
    let original = "## User\n\nA\n\n## Assistant\n\na\n";
    let first = change(&req, original, false);
    let old_id = first.result.events[0].turn_id.clone().unwrap();
    let mut transcript = first.result.events;
    req.watermark = Some(first.result.next_watermark);
    let rewound = "## User\n\nB\n\n## Assistant\n\nb\n";
    transcript.extend(change(&request(), rewound, false).result.events);
    let sealed = change(&req, rewound, true);
    req.watermark = seal_change(&req, Some(sealed), &transcript);

    let next = change(&req, rewound, false);
    assert_eq!(next.superseded_turn_ids, vec![old_id]);
    assert!(next.result.events.is_empty());
}

#[test]
fn never_typed_session_exists_without_history() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join("sessions").join("cwd").join(ID);
    assert!(!session_exists_in(home.path(), ID));
    std::fs::create_dir_all(&dir).unwrap();
    assert!(!session_exists_in(home.path(), ID), "no summary yet");
    let summary =
        |id: &str| serde_json::json!({ "info": { "id": id, "cwd": home.path() } }).to_string();
    std::fs::write(dir.join("summary.json"), summary(ID)).unwrap();
    assert!(session_exists_in(home.path(), ID));
    assert!(find_updates_jsonl(home.path(), ID).is_none());
    std::fs::write(
        dir.join("summary.json"),
        summary("22222222-2222-4222-8222-222222222222"),
    )
    .unwrap();
    assert!(!session_exists_in(home.path(), ID));
}

/// A real legacy log (grok 1.0.112, ids and paths replaced): the tool call it
/// records is imported between the two reply chunks, as Rich Chat showed it live.
#[test]
fn legacy_tool_calls_are_imported_in_order() {
    const TOOLS_ID: &str = "22222222-2222-4222-8222-222222222222";
    let home = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/grok/tui-session-tools/home"
    );
    let path = find_updates_jsonl(Path::new(home), TOOLS_ID).unwrap();
    let (turns, lines) = read_legacy(&path, TOOLS_ID).unwrap();
    let req = NativeImportRequest {
        agent_chat_id: TOOLS_ID.into(),
        ..request()
    };
    let events = reconcile(&req, turns, Some(lines), false)
        .unwrap()
        .result
        .events;
    let kinds: Vec<_> = events.iter().map(|e| e.kind).collect();
    assert_eq!(
        kinds,
        [
            NormalizedEventKind::User,
            NormalizedEventKind::Text,
            NormalizedEventKind::ToolUse,
            NormalizedEventKind::ToolResult,
            NormalizedEventKind::ToolResult,
            NormalizedEventKind::Text,
        ]
    );
    let turn_id = events[0].turn_id.clone();
    assert!(events.iter().all(|e| e.turn_id == turn_id));
    let tool_id = "call-17167597-4415-4421-8bb2-fdec7dc5ac10-0";
    assert!(events[2..5]
        .iter()
        .all(|e| e.tool_id.as_deref() == Some(tool_id)));
    assert_eq!(events[2].tool_input.as_ref().unwrap()["command"], "echo hi");
    assert_eq!(
        events[4].tool_status,
        Some(vst_types::ToolStatus::Completed)
    );
    assert_eq!(
        events[4].tool_result.as_ref().unwrap().content.as_deref(),
        Some("hi\n")
    );
    assert_eq!(events[5].text.as_deref(), Some("OK"));
}
