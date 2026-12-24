//! OpenCode store reading: v2 and unknown schemas, finding a terminal launch's
//! chat, and the Rich Chat ↔ Terminal round trip. Importing the older
//! `message`/`part` layout is covered by `native_history_import.rs`.

mod common;

use std::path::Path;
use std::sync::Arc;

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::native_history_importer::{NativeHistoryImporter, NativeImportRequest};
use vst_agents::opencode_import::{create_opencode_history_importer, find_launch_chat, LaunchChat};
use vst_store::transcript::open_transcript_store;
use vst_types::{NormalizedEvent, NormalizedEventKind as Kind};

const MARKER: &str = "<!-- VSTPRMT:s1 -->";

fn v2_db(path: &Path) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, directory TEXT);
         CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
             time_created INTEGER, data TEXT);",
    )
    .unwrap();
    db
}

fn chat(db: &Connection, id: &str, dir: &str, parent: Option<&str>, users: &[&str]) {
    db.execute(
        "INSERT INTO session_v2 (id, parent_id, directory) VALUES (?1, ?2, ?3)",
        params![id, parent, dir],
    )
    .unwrap();
    for (i, text) in users.iter().enumerate() {
        row(db, id, i as i64, "user", json!({ "text": text }));
    }
}

fn row(db: &Connection, chat: &str, seq: i64, kind: &str, data: Value) {
    db.execute(
        "INSERT INTO session_message VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            format!("{chat}-{seq}"),
            chat,
            kind,
            seq,
            1000 + seq,
            data.to_string()
        ],
    )
    .unwrap();
}

fn request(watermark: Option<&str>) -> NativeImportRequest {
    NativeImportRequest {
        session_id: "s1".into(),
        agent_chat_id: "c1".into(),
        cwd: "/w".into(),
        watermark: watermark.map(str::to_string),
        account_dir: None,
    }
}

#[test]
fn v2_store_imports_turns_and_resumes_after_the_watermark() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("opencode.db");
    let db = v2_db(&path);
    chat(&db, "c1", "/w", None, &[&format!("hello\n\n{MARKER}")]);
    row(
        &db,
        "c1",
        1,
        "assistant",
        json!({
            "model": { "id": "m1" },
            "tokens": { "input": 2, "output": 3, "cache": { "read": 0, "write": 0 } },
            "content": [
                { "type": "reasoning", "text": "hm" },
                { "type": "tool", "id": "t1", "name": "read", "state": {
                    "status": "completed", "input": { "path": "a" },
                    "content": [{ "type": "text", "text": "file" }] } },
                { "type": "tool", "id": "t2", "name": "shell", "state": {
                    "status": "error", "input": {}, "error": { "message": "nope" } } },
                { "type": "text", "text": "done" },
            ],
        }),
    );
    row(&db, "c1", 2, "idle", json!({ "outcome": "succeeded" }));

    let importer = create_opencode_history_importer(Some(path.display().to_string()));
    let res = importer.read_history(&request(None)).unwrap().result;
    let kinds: Vec<_> = res.events.iter().map(|e| e.kind).collect();
    assert_eq!(
        kinds,
        [
            Kind::User,
            Kind::Thinking,
            Kind::ToolUse,
            Kind::ToolResult,
            Kind::ToolUse,
            Kind::ToolResult,
            Kind::Text,
            Kind::Usage
        ]
    );
    // The launch marker is ours, not something the user typed.
    assert_eq!(res.events[0].text.as_deref(), Some("hello"));
    assert_eq!(res.events[2].tool_name.as_deref(), Some("read"));
    let result = |i: usize| res.events[i].tool_result.clone().unwrap();
    assert_eq!(result(3).content.as_deref(), Some("file"));
    assert_eq!(result(5).content.as_deref(), Some("nope"));
    assert_eq!(result(5).is_error, Some(true));
    assert!(res
        .events
        .iter()
        .all(|e| e.turn_id.as_deref() == Some("c1-0")));

    assert_eq!(res.next_watermark, "1002");
    assert_eq!(
        importer.current_cursor(&request(None)).as_deref(),
        Some("1002")
    );
    let again = importer
        .read_history(&request(Some("1002")))
        .unwrap()
        .result;
    assert!(again.events.is_empty());
    assert_eq!(again.next_watermark, "1002");
}

#[test]
fn unreadable_stores_report_unavailable_and_keep_the_watermark() {
    let tmp = tempfile::tempdir().unwrap();
    let unknown = tmp.path().join("unknown.db");
    Connection::open(&unknown)
        .unwrap()
        .execute_batch("CREATE TABLE something_else (id TEXT);")
        .unwrap();
    let garbage = tmp.path().join("garbage.db");
    std::fs::write(&garbage, "not a database").unwrap();
    // Known tables, but every message has a shape we can't decode.
    let reshaped = tmp.path().join("reshaped.db");
    let db = v2_db(&reshaped);
    chat(&db, "c1", "/w", None, &[]);
    row(&db, "c1", 0, "user", json!({ "body": "moved" }));

    for path in [unknown, garbage, reshaped, tmp.path().join("missing.db")] {
        let importer = create_opencode_history_importer(Some(path.display().to_string()));
        assert!(importer.read_history(&request(Some("7"))).is_none());
        let res = importer.import(&request(Some("7")));
        assert!(res.events.is_empty());
        assert_eq!(res.next_watermark, "7");
    }
}

#[test]
fn launch_chat_is_found_by_its_marker_and_never_guessed() {
    let tmp = tempfile::tempdir().unwrap();
    let db = v2_db(&tmp.path().join("opencode.db"));
    let task = format!("task\n\n{MARKER}");
    let find = || find_launch_chat(&db, "VSTPRMT:s1", ["/w", "/w"]).unwrap();

    // Same directory: another session's chat, a subagent, one in another folder,
    // and one that only quotes the marker in a later message.
    chat(&db, "other", "/w", None, &["task\n\n<!-- VSTPRMT:s2 -->"]);
    chat(&db, "child", "/w", Some("mine"), &[&task]);
    chat(&db, "elsewhere", "/x", None, &[&task]);
    chat(&db, "quoting", "/w", None, &["hi", &task]);
    assert_eq!(find(), LaunchChat::NotFound);

    // A marker-only leftover alone is still this session's chat.
    chat(&db, "leftover", "/w", None, &[MARKER]);
    assert_eq!(find(), LaunchChat::Found("leftover".into()));

    // The chat with content wins over marker-only leftovers.
    chat(&db, "mine", "/w", None, &[&task]);
    assert_eq!(find(), LaunchChat::Found("mine".into()));

    chat(&db, "twin", "/w", None, &[MARKER, "typed later"]);
    assert_eq!(find(), LaunchChat::Ambiguous(2));
}

#[test]
fn older_layout_finds_the_launch_chat_and_its_cursor() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("opencode.db");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT);
         CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
         CREATE TABLE part (id TEXT, message_id TEXT, time_created INTEGER, data TEXT);",
    )
    .unwrap();
    let chat = |id: &str, users: &[&str]| {
        db.execute("INSERT INTO session VALUES (?1, NULL, '/w')", [id])
            .unwrap();
        for (i, text) in users.iter().enumerate() {
            let msg = format!("{id}-{i}");
            db.execute(
                "INSERT INTO message VALUES (?1, ?2, ?3, ?4)",
                params![
                    msg,
                    id,
                    1000 + i as i64,
                    json!({"role": "user"}).to_string()
                ],
            )
            .unwrap();
            db.execute(
                "INSERT INTO part VALUES (?1, ?1, 0, ?2)",
                params![msg, json!({"type": "text", "text": text}).to_string()],
            )
            .unwrap();
        }
    };
    let task = format!("task\n\n{MARKER}");
    chat("quoting", &["hi", &task]);
    chat("leftover", &[MARKER]);
    chat("c1", &[&task, "more"]);

    let found = find_launch_chat(&db, "VSTPRMT:s1", ["/w", "/w"]).unwrap();
    assert_eq!(found, LaunchChat::Found("c1".into()));
    let importer = create_opencode_history_importer(Some(path.display().to_string()));
    assert_eq!(
        importer.current_cursor(&request(None)).as_deref(),
        Some("1001")
    );
}

/// One turn: a user row and the reply.
fn turn(db: &Connection, seq: i64, user: &str, reply: &str) {
    row(db, "c1", seq, "user", json!({ "text": user }));
    row(
        db,
        "c1",
        seq + 1,
        "assistant",
        json!({ "content": [{ "type": "text", "text": reply }] }),
    );
}

/// Rich Chat → Terminal → Rich Chat, including a switch back whose import fails
/// (the store is away): no turn is lost or duplicated.
#[tokio::test]
#[allow(clippy::await_holding_lock)] // the home override must outlive the awaits
async fn rich_chat_terminal_round_trip_loses_and_repeats_nothing() {
    const SID: &str = "sess-oc-trip";
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let _guard = vst_agents::home::with_home(home.clone());
    let store_dir = home.join(".local/share/opencode");
    std::fs::create_dir_all(&store_dir).unwrap();
    let (path, away) = (store_dir.join("opencode.db"), store_dir.join("away"));
    let db = v2_db(&path);
    db.execute("INSERT INTO session_v2 (id) VALUES ('c1')", [])
        .unwrap();
    // What Rich Chat wrote itself; its transcript row reads differently, so only
    // the seal keeps it from coming back.
    turn(&db, 0, "from rich chat (expanded)", "ok");

    let mut project = common::make_project("p1");
    project.absolute_path = tmp.path().display().to_string();
    let mut record = common::make_session(SID);
    record.agent_chat_id = Some("c1".into());
    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(project),
        worktree: None,
        session: record,
        plugin: Arc::new(vst_agents::opencode::create_opencode_plugin()),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Opencode,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle: vst_store::StoreHandle::open(tmp.path().join("test.db")).unwrap(),
        broadcaster: vst_types::Broadcaster(tx),
    });
    let users = || -> Vec<String> {
        session
            .read_transcript()
            .into_iter()
            .filter(|e| e.kind == Kind::User)
            .filter_map(|e| e.text)
            .collect()
    };

    session.seal_native_watermark().await; // → Terminal
    turn(&db, 2, "typed in terminal", "sure");
    assert!(session.import_native_history().await.is_some()); // → Rich Chat
    assert_eq!(users(), ["typed in terminal"]);

    session.seal_native_watermark().await; // → Terminal
    turn(&db, 4, "missed by the import", "yes");
    std::fs::rename(&path, &away).unwrap();
    assert!(session.import_native_history().await.is_none()); // → Rich Chat
    session.seal_native_watermark().await; // retry fails too: nothing sealed
    std::fs::rename(&away, &path).unwrap();
    // A Rich Chat turn before the retry: in the store and in the transcript.
    turn(&db, 6, "rich chat after the failure", "done");
    let data_dir = home.join(".vibe-station/projects/p1/sessions").join(SID);
    let mut transcript = open_transcript_store(&data_dir, SID).unwrap();
    for (kind, text) in [
        (Kind::User, "rich chat after the failure"),
        (Kind::Text, "done"),
    ] {
        transcript.append(&mut NormalizedEvent {
            id: format!("live-{text}"),
            session_id: SID.into(),
            kind,
            turn_id: Some("live-turn".into()),
            text: Some(text.into()),
            ..Default::default()
        });
    }
    transcript.close();
    session.seal_native_watermark().await; // → Terminal: retried, then sealed

    assert!(session.import_native_history().await.is_some());
    assert_eq!(
        users(),
        [
            "typed in terminal",
            "rich chat after the failure",
            "missed by the import"
        ]
    );
}
