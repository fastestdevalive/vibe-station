//! The one-time import of the old review comments.

use vst_store::comment_import::import_legacy_comments;
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::{CommentThread, MessageState};

fn comment(
    conn: &rusqlite::Connection,
    id: &str,
    pin: u32,
    attached: Option<(&str, &str)>,
    held: Option<&str>,
) {
    conn.execute(
        "INSERT INTO comments (id, scopeKind, scopeId, pin, path, pathKind, surface, lineStart, \
         lineEnd, quote, text, anchor, curStart, curEnd, attachedTo, attachedAt, heldBy, \
         createdAt, updatedAt) VALUES (?1, 'worktree', 'w1', ?2, 'a.rs', 'repo', 'file', 3, 3, \
         'q', ?1, 'outdated', 5, 5, ?3, ?4, ?5, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        rusqlite::params![
            id,
            pin,
            attached.map(|a| format!("session:{}", a.0)),
            attached.map(|a| a.1),
            held
        ],
    )
    .unwrap();
}

fn scheduled(
    conn: &rusqlite::Connection,
    row: &str,
    status: &str,
    origin: &str,
    state: &str,
    comments: &[(&str, u32)],
) {
    let comments: Vec<_> = comments
        .iter()
        .map(|(id, pin)| {
            serde_json::json!({
                "id": id, "pin": pin, "path": "b.rs", "pathKind": "repo", "surface": "file",
                "quote": "q", "text": id, "anchor": "anchored"
            })
        })
        .collect();
    let payload = serde_json::json!({
        "state": state, "scopeKind": "worktree", "scopeId": "w1", "name": "main",
        "comments": comments
    });
    conn.execute(
        "INSERT INTO scheduled_messages (id, sessionId, message, fireAt, createdAt, updatedAt, \
         status, origin, commentsSnapshot) VALUES (?1, 'sess-row', '', 'x', 'x', 'x', ?2, ?3, ?4)",
        rusqlite::params![row, status, origin, payload.to_string()],
    )
    .unwrap();
}

#[tokio::test]
async fn attached_held_and_scheduled_comments_become_threads_once() {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("t.db")).unwrap();
    {
        let conn = store.raw_conn();
        conn.execute_batch("DROP TABLE comment_threads; DROP TABLE comment_messages;")
            .unwrap();
        comment(
            &conn,
            "old-attach",
            1,
            Some(("s-old", "2026-01-01T00:00:00Z")),
            None,
        );
        comment(
            &conn,
            "new-attach",
            2,
            Some(("s-new", "2026-01-02T00:00:00Z")),
            None,
        );
        // A row that does not decode is skipped, not fatal.
        comment(&conn, "broken", 8, None, None);
        conn.execute("UPDATE comments SET quote = x'00' WHERE id = 'broken'", [])
            .unwrap();
        // A held row whose pin a live row took.
        comment(&conn, "held", 2, None, Some("hold-1"));
        scheduled(
            &conn,
            "row-pending",
            "pending",
            "schedule",
            "held",
            &[("sched", 1)],
        );
        scheduled(
            &conn,
            "row-failed",
            "failed",
            "schedule",
            "held",
            &[("failed", 9)],
        );
        // Delivered by a Terminal paste, and already restored: not imported.
        scheduled(
            &conn,
            "row-sent",
            "sent",
            "immediate",
            "held",
            &[("pasted", 10)],
        );
        scheduled(
            &conn,
            "row-restored",
            "failed",
            "schedule",
            "restored",
            &[("back", 11)],
        );

        let report = import_legacy_comments(&conn).unwrap().unwrap();
        assert_eq!(report.threads, 5);
        assert_eq!(import_legacy_comments(&conn).unwrap(), None);
        // Every unsent row that had comments must never go out bare.
        let bare: Vec<String> = conn
            .prepare("SELECT id FROM scheduled_messages WHERE withComments = 0")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(bare, vec!["row-sent".to_string()]);
    }
    let threads = store
        .list_comment_threads(&ScopeKey::worktree("w1"), false, None)
        .await
        .unwrap();
    let get = |id: &str| -> CommentThread { threads.iter().find(|t| t.id == id).unwrap().clone() };
    assert_eq!(threads.len(), 5);

    let new = get("new-attach");
    assert_eq!(
        (new.number, new.messages[0].attached_to.as_deref()),
        (2, Some("s-new"))
    );
    assert_eq!(get("old-attach").messages[0].attached_to, None);
    let anchor = new.anchor.unwrap();
    assert_eq!(anchor.lines.map(|l| l.start), Some(5));

    // Renumbered around the live pins.
    let held = get("held");
    assert_eq!(
        (held.number, held.messages[0].state),
        (3, MessageState::Draft)
    );
    assert_eq!(held.messages[0].attached_to, None);

    let sched = get("sched");
    let m = &sched.messages[0];
    // Pin 1 is taken: renumbered above every number so far.
    assert_eq!(sched.number, 10);
    assert_eq!(m.state, MessageState::Sending);
    assert_eq!(m.send_id.as_deref(), Some("row-pending"));
    assert_eq!(m.sent_to.as_deref(), Some("sess-row"));
    assert_eq!(m.attached_to.as_deref(), Some("sess-row"));

    let failed = get("failed");
    assert_eq!(
        (failed.number, failed.messages[0].state),
        (9, MessageState::Draft)
    );
    assert_eq!(failed.messages[0].attached_to, None);
}

#[tokio::test]
async fn a_failed_import_still_boots_with_empty_tables() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("t.db");
    {
        let store = StoreHandle::open(&db).unwrap();
        let conn = store.raw_conn();
        conn.execute_batch("DROP TABLE comment_threads; DROP TABLE comment_messages;")
            .unwrap();
        comment(&conn, "old", 1, None, None);
        scheduled(&conn, "row", "pending", "schedule", "held", &[("sched", 2)]);
        // Fails the import after the live rows were already inserted.
        conn.execute_batch("ALTER TABLE scheduled_messages RENAME COLUMN createdAt TO made")
            .unwrap();
    }
    let store = StoreHandle::open(&db).unwrap();
    let threads = store
        .list_comment_threads(&ScopeKey::worktree("w1"), false, None)
        .await
        .unwrap();
    assert!(threads.is_empty());
    {
        let conn = store.raw_conn();
        let count = |sql: &str| -> u32 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
        assert_eq!(count("SELECT COUNT(*) FROM comments WHERE id = 'old'"), 1);
        // The scheduled row still needs its comments, so it never goes out bare.
        assert_eq!(
            count("SELECT withComments FROM scheduled_messages WHERE id = 'row'"),
            1
        );
    }
    // The data is repaired: the next boot imports, once.
    store
        .raw_conn()
        .execute_batch("ALTER TABLE scheduled_messages RENAME COLUMN made TO createdAt")
        .unwrap();
    drop(store);
    let store = StoreHandle::open(&db).unwrap();
    let threads = store
        .list_comment_threads(&ScopeKey::worktree("w1"), false, None)
        .await
        .unwrap();
    let mut ids: Vec<&str> = threads.iter().map(|t| t.id.as_str()).collect();
    ids.sort_unstable();
    assert_eq!(ids, ["old", "sched"]);
    assert_eq!(import_legacy_comments(&store.raw_conn()).unwrap(), None);
}

#[tokio::test]
async fn a_schedule_never_reads_as_bare_when_it_cannot_be_marked() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("t.db");
    {
        let store = StoreHandle::open(&db).unwrap();
        let conn = store.raw_conn();
        conn.execute_batch("DROP TABLE comment_threads; DROP TABLE comment_messages;")
            .unwrap();
        scheduled(&conn, "row", "pending", "schedule", "held", &[("sched", 1)]);
        conn.execute_batch(
            "CREATE TRIGGER no_mark BEFORE UPDATE OF withComments ON scheduled_messages \
             BEGIN SELECT RAISE(ABORT, 'no'); END",
        )
        .unwrap();
    }
    let store = StoreHandle::open(&db).unwrap();
    let row = store.get_scheduled_message("row").await.unwrap().unwrap();
    assert!(row.with_comments);
}
