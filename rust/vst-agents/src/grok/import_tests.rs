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
