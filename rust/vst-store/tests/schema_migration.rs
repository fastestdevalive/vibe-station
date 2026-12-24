//! Schema migration and `write_project_full` regression tests: legacy-DB migration
//! (idempotency, row/index preservation, widened CHECKs) and preserving unread timestamps/new fields.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use vst_store::schema::ensure_schema;
use vst_store::StoreHandle;
use vst_testkit::session_record;
use vst_types::{CliId, ProjectRecord};

fn old_ddl_db() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempdir().unwrap();
    let path = dir.path().join("legacy.db");
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "
        PRAGMA foreign_keys = ON;
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          absolutePath TEXT NOT NULL,
          prefix TEXT NOT NULL,
          isGit INTEGER NOT NULL,
          defaultBranch TEXT,
          createdAt TEXT NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0,
          directSessionSeq INTEGER NOT NULL DEFAULT 0,
          nextWorktreeNum INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE worktrees (
          id TEXT PRIMARY KEY,
          projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          name TEXT,
          branch TEXT NOT NULL,
          baseBranch TEXT,
          baseSha TEXT,
          createdAt TEXT NOT NULL,
          pinnedAt TEXT,
          hiddenAt TEXT,
          sortOrder REAL NOT NULL,
          terminalSeq INTEGER NOT NULL DEFAULT 0,
          agentSeq INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          worktreeId TEXT REFERENCES worktrees(id) ON DELETE CASCADE,
          projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          isMain INTEGER NOT NULL DEFAULT 0 CHECK (isMain = 0 OR worktreeId IS NOT NULL),
          sortOrder REAL NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('agent','terminal')),
          modeId TEXT,
          name TEXT,
          nameSource TEXT CHECK (nameSource IN ('auto','user') OR nameSource IS NULL),
          tmuxName TEXT NOT NULL,
          useTmux INTEGER NOT NULL,
          channel TEXT,
          state TEXT NOT NULL,
          reason TEXT,
          lastTransitionAt TEXT NOT NULL,
          transcriptKind TEXT,
          transcriptPath TEXT,
          agentChatId TEXT,
          modelOverride TEXT,
          pinnedAt TEXT,
          initialPrompt TEXT,
          archivedAt TEXT,
          handoffSummary TEXT
        );
        CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          scopeKind TEXT NOT NULL CHECK (scopeKind IN ('worktree','project')),
          scopeId TEXT NOT NULL,
          path TEXT NOT NULL,
          pathKey TEXT NOT NULL,
          inRepo INTEGER NOT NULL,
          hash TEXT,
          size INTEGER,
          mtimeMs INTEGER,
          pinned INTEGER NOT NULL DEFAULT 0,
          pinnedAt TEXT,
          hidden INTEGER NOT NULL DEFAULT 0,
          missing INTEGER NOT NULL DEFAULT 0,
          editCount INTEGER NOT NULL DEFAULT 1,
          writers TEXT NOT NULL DEFAULT '[]',
          addedVia TEXT NOT NULL DEFAULT 'capture',
          createdAt TEXT NOT NULL,
          lastWrittenAt TEXT NOT NULL,
          checkedAt TEXT
        );
        CREATE TABLE comments (
          id TEXT PRIMARY KEY,
          scopeKind TEXT NOT NULL CHECK (scopeKind IN ('worktree','project')),
          scopeId TEXT NOT NULL,
          pin INTEGER NOT NULL,
          path TEXT NOT NULL,
          pathKind TEXT NOT NULL CHECK (pathKind IN ('repo','artifact')),
          surface TEXT NOT NULL,
          diffScope TEXT,
          baseSha TEXT,
          side TEXT,
          lineStart INTEGER,
          lineEnd INTEGER,
          oldStart INTEGER,
          oldEnd INTEGER,
          newStart INTEGER,
          newEnd INTEGER,
          quote TEXT NOT NULL,
          prefix TEXT NOT NULL DEFAULT '',
          suffix TEXT NOT NULL DEFAULT '',
          occurrence INTEGER NOT NULL DEFAULT 0,
          text TEXT NOT NULL,
          anchor TEXT NOT NULL DEFAULT 'anchored',
          anchorReason TEXT,
          curStart INTEGER,
          curEnd INTEGER,
          movedFrom TEXT,
          attachedTo TEXT,
          attachedAt TEXT,
          attachTouchedAt TEXT,
          restoredReason TEXT,
          blockBytes INTEGER NOT NULL DEFAULT 0,
          version INTEGER NOT NULL DEFAULT 1,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL
        );
        INSERT INTO projects (id, absolutePath, prefix, isGit, createdAt)
          VALUES ('p1', '/tmp/p1', 'p1', 1, '2026-01-01T00:00:00Z');
        INSERT INTO sessions (id, projectId, isMain, sortOrder, type, tmuxName, useTmux, state, lastTransitionAt)
          VALUES ('s1', 'p1', 0, 1.0, 'agent', 'vst-s1', 1, 'idle', '2026-01-01T00:00:00Z'),
                 ('s2', 'p1', 0, 2.0, 'terminal', 'vst-s2', 1, 'idle', '2026-01-01T00:00:00Z');
        INSERT INTO artifacts (id, scopeKind, scopeId, path, pathKey, inRepo, createdAt, lastWrittenAt)
          VALUES ('a1', 'project', 'p1', 'foo.txt', 'foo.txt', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO comments (id, scopeKind, scopeId, pin, path, pathKind, surface, quote, text, createdAt, updatedAt)
          VALUES ('c1', 'project', 'p1', 1, 'foo.txt', 'repo', 'file', 'fn main()', 'note', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        ",
    )
    .unwrap();
    (dir, path)
}

#[test]
fn legacy_db_migration_preserves_rows_and_indexes_and_is_idempotent() {
    let (_dir, path) = old_ddl_db();
    let conn = Connection::open(&path).unwrap();

    ensure_schema(&conn).unwrap();

    let s_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
        .unwrap();
    let a_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM artifacts", [], |r| r.get(0))
        .unwrap();
    let c_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM comments", [], |r| r.get(0))
        .unwrap();
    assert_eq!((s_count, a_count, c_count), (2, 1, 1));

    for idx in [
        "idx_sessions_worktreeId",
        "idx_sessions_projectId",
        "idx_sessions_vibeId",
        "idx_artifacts_scope_pathkey",
        "idx_comments_scope_pin_live",
    ] {
        let found: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?1",
                [idx],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(found, 1, "missing index {idx}");
    }

    conn.execute(
        "INSERT INTO sessions (id, projectId, vibeId, isMain, sortOrder, type, tmuxName, useTmux, state, lastTransitionAt)
         VALUES ('sv1', NULL, 'v1', 0, 1.0, 'agent', 'vst-sv1', 0, 'idle', '2026-01-01T00:00:00Z')",
        [],
    )
    .unwrap();
    assert!(conn
        .execute(
            "INSERT INTO sessions (id, projectId, vibeId, isMain, sortOrder, type, tmuxName, useTmux, state, lastTransitionAt)
             VALUES ('bad', NULL, NULL, 0, 1.0, 'agent', 'vst-bad', 0, 'idle', '2026-01-01T00:00:00Z')",
            [],
        )
        .is_err());

    conn.execute(
        "INSERT INTO artifacts (id, scopeKind, scopeId, path, pathKey, inRepo, createdAt, lastWrittenAt)
         VALUES ('a2', 'vibe', 'v1', 'out.md', 'out.md', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        [],
    )
    .unwrap();

    let before: Vec<String> = conn
        .prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    ensure_schema(&conn).unwrap();
    let after: Vec<String> = conn
        .prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(before, after);
}

#[tokio::test]
async fn write_project_full_keeps_later_unread_timestamps_and_new_fields() {
    let dir = tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("t.db")).unwrap();

    let s = vst_types::SessionRecord {
        dir: "sub/dir".into(),
        cli: Some(CliId::Claude),
        last_turn_ended_at: Some("2026-01-01T00:01:00Z".into()),
        last_viewed_at: Some("2026-01-01T00:00:30Z".into()),
        ..session_record("s1")
    };
    let proj = ProjectRecord {
        id: "p1".into(),
        absolute_path: "/tmp/p1".into(),
        prefix: "p1".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00Z".into(),
        hidden: None,
        direct_sessions: vec![s],
        direct_session_seq: Some(1),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: Some("file:logo.png".into()),
        icon_placeholder: Some("rocket".into()),
        pinned_at: Some("2026-01-01T00:00:00Z".into()),
    };
    store.add_project(proj).await.unwrap();

    {
        let conn = Connection::open(dir.path().join("t.db")).unwrap();
        conn.execute(
            "UPDATE sessions SET lastTurnEndedAt = ?1, lastViewedAt = ?2 WHERE id = 's1'",
            params!["2026-01-01T00:05:00Z", "2026-01-01T00:04:00Z"],
        )
        .unwrap();
    }

    store
        .mutate_project("p1", |p| {
            let mut p = p.clone();
            p.direct_sessions[0].name = Some("renamed".into());
            Ok(p)
        })
        .await
        .unwrap();

    let got = store.get_project("p1").await.unwrap();
    assert_eq!(got.icon.as_deref(), Some("file:logo.png"));
    assert_eq!(got.icon_placeholder.as_deref(), Some("rocket"));
    assert_eq!(got.pinned_at.as_deref(), Some("2026-01-01T00:00:00Z"));
    let gs = &got.direct_sessions[0];
    assert_eq!(gs.dir, "sub/dir");
    assert_eq!(gs.cli, Some(CliId::Claude));
    assert_eq!(
        gs.last_turn_ended_at.as_deref(),
        Some("2026-01-01T00:05:00Z")
    );
    assert_eq!(gs.last_viewed_at.as_deref(), Some("2026-01-01T00:04:00Z"));
}
