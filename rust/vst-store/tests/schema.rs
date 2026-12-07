//! Behavior contract for `dbSchema.ts` (part 01-storage).
//! Ported 1:1 from `daemon/src/__tests__/dbSchema.test.ts`.

use rusqlite::Connection;
use vst_store::schema::ensure_schema;

fn columns(conn: &Connection, table: &str) -> Vec<String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .unwrap();
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    cols
}

fn tables(conn: &Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .unwrap();
    let names: Vec<String> = stmt
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    names
}

#[test]
fn fresh_db_includes_branch_is_placeholder_default_0() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    let cols = columns(&conn, "worktrees");
    assert!(cols.iter().any(|c| c == "branchIsPlaceholder"));
    conn.execute(
        "INSERT INTO projects (id, absolutePath, prefix, isGit, createdAt) VALUES ('proj-1', '/fake/proj-1', 'proj', 1, ?1)",
        ["2024-01-01T00:00:00.000Z"],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO worktrees (id, projectId, branch, createdAt, sortOrder) VALUES ('wt-1', 'proj-1', 'main-ish', ?1, 0)",
        ["2024-01-01T00:00:00.000Z"],
    )
    .unwrap();
    let val: i64 = conn
        .query_row(
            "SELECT branchIsPlaceholder FROM worktrees WHERE id = 'wt-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(val, 0);
}

#[test]
fn pre_existing_worktrees_without_branch_is_placeholder_gets_backfilled() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE worktrees (
            id TEXT PRIMARY KEY,
            projectId TEXT NOT NULL,
            name TEXT,
            branch TEXT NOT NULL,
            baseBranch TEXT,
            baseSha TEXT,
            createdAt TEXT NOT NULL,
            pinnedAt TEXT,
            sortOrder REAL NOT NULL,
            terminalSeq INTEGER NOT NULL DEFAULT 0,
            agentSeq INTEGER NOT NULL DEFAULT 0
        );",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO worktrees (id, projectId, branch, createdAt, sortOrder) VALUES ('wt-old', 'proj-old', 'legacy-branch', ?1, 0)",
        ["2024-01-01T00:00:00.000Z"],
    )
    .unwrap();
    assert!(!columns(&conn, "worktrees")
        .iter()
        .any(|c| c == "branchIsPlaceholder"));
    ensure_schema(&conn).unwrap();
    let cols = columns(&conn, "worktrees");
    assert!(cols.iter().any(|c| c == "branchIsPlaceholder"));
    let (branch, ph): (String, i64) = conn
        .query_row(
            "SELECT branch, branchIsPlaceholder FROM worktrees WHERE id='wt-old'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(branch, "legacy-branch");
    assert_eq!(ph, 0);
    ensure_schema(&conn).unwrap();
}

#[test]
fn pre_existing_worktrees_without_hidden_at_gets_backfilled() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE worktrees (
            id TEXT PRIMARY KEY,
            projectId TEXT NOT NULL,
            name TEXT,
            branch TEXT NOT NULL,
            baseBranch TEXT,
            baseSha TEXT,
            createdAt TEXT NOT NULL,
            pinnedAt TEXT,
            sortOrder REAL NOT NULL,
            terminalSeq INTEGER NOT NULL DEFAULT 0,
            agentSeq INTEGER NOT NULL DEFAULT 0,
            branchIsPlaceholder INTEGER NOT NULL DEFAULT 0
        );",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO worktrees (id, projectId, branch, createdAt, sortOrder) VALUES ('wt-old', 'proj-old', 'legacy-branch', ?1, 0)",
        ["2024-01-01T00:00:00.000Z"],
    )
    .unwrap();
    assert!(!columns(&conn, "worktrees").iter().any(|c| c == "hiddenAt"));
    ensure_schema(&conn).unwrap();
    assert!(columns(&conn, "worktrees").iter().any(|c| c == "hiddenAt"));
    let (branch, hidden): (String, Option<String>) = conn
        .query_row(
            "SELECT branch, hiddenAt FROM worktrees WHERE id='wt-old'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(branch, "legacy-branch");
    assert!(hidden.is_none());
    ensure_schema(&conn).unwrap();
}

#[test]
fn pre_existing_sessions_without_pr_stale_since_gets_backfilled() {
    let conn = Connection::open_in_memory().unwrap();
    // A sessions table created before the PR columns existed.
    conn.execute_batch(
        "CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            worktreeId TEXT,
            projectId TEXT NOT NULL,
            isMain INTEGER NOT NULL DEFAULT 0,
            sortOrder REAL NOT NULL,
            type TEXT NOT NULL,
            modeId TEXT,
            name TEXT,
            nameSource TEXT,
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
        );",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO sessions (id, projectId, sortOrder, type, tmuxName, useTmux, state, lastTransitionAt) \
         VALUES ('s-old', 'proj-old', 0, 'agent', 'tmux-old', 1, 'idle', ?1)",
        ["2024-01-01T00:00:00.000Z"],
    )
    .unwrap();
    assert!(!columns(&conn, "sessions")
        .iter()
        .any(|c| c == "prStaleSince"));
    ensure_schema(&conn).unwrap();
    assert!(columns(&conn, "sessions")
        .iter()
        .any(|c| c == "prStaleSince"));
    let stale: Option<String> = conn
        .query_row(
            "SELECT prStaleSince FROM sessions WHERE id = 's-old'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(stale.is_none());
    ensure_schema(&conn).unwrap();
}

#[test]
fn fresh_db_has_tunnel_state_table() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    let ts = tables(&conn);
    assert!(ts.iter().any(|t| t == "tunnel_state"));
}

#[test]
fn leaves_legacy_auth_sessions_table_untouched() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE auth_sessions (
            nonce TEXT PRIMARY KEY,
            createdAt TEXT NOT NULL,
            createdVia TEXT NOT NULL
        );",
    )
    .unwrap();
    conn.execute("INSERT INTO auth_sessions (nonce, createdAt, createdVia) VALUES ('n-old', '1', 'password')", [])
        .unwrap();
    ensure_schema(&conn).unwrap();
    let cols = columns(&conn, "auth_sessions");
    assert!(!cols.iter().any(|c| c == "tunnelUrl"));
    let n: String = conn
        .query_row(
            "SELECT nonce FROM auth_sessions WHERE nonce='n-old'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, "n-old");
}

#[test]
fn fresh_db_does_not_create_auth_sessions_table() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    let ts = tables(&conn);
    assert!(!ts.iter().any(|t| t == "auth_sessions"));
}

#[test]
fn ensure_schema_is_idempotent() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    ensure_schema(&conn).unwrap();
}

/// A database from before `nameSource = 'agent'`: the narrow CHECK is widened
/// once (rows kept, indexes recreated), and re-running is a no-op.
#[test]
fn narrow_name_source_check_is_widened_and_rows_kept() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            worktreeId TEXT,
            projectId TEXT NOT NULL,
            isMain INTEGER NOT NULL DEFAULT 0,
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
        INSERT INTO sessions
          (id, projectId, isMain, sortOrder, type, name, nameSource, tmuxName, useTmux, state, lastTransitionAt)
        VALUES
          ('s1', 'p1', 0, 0, 'agent', 'placeholder', 'auto', 'pane', 1, 'idle', '2026-01-01T00:00:00.000Z');",
    )
    .unwrap();
    // The narrow CHECK rejects 'agent' before the migration.
    assert!(conn
        .execute(
            "UPDATE sessions SET nameSource = 'agent' WHERE id = 's1'",
            []
        )
        .is_err());

    ensure_schema(&conn).unwrap();

    let (name, source): (String, String) = conn
        .query_row(
            "SELECT name, nameSource FROM sessions WHERE id = 's1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(name, "placeholder", "the row survives the rebuild");
    assert_eq!(source, "auto");

    conn.execute(
        "UPDATE sessions SET nameSource = 'agent' WHERE id = 's1'",
        [],
    )
    .unwrap();

    // Idempotent: the second pass does not rebuild again.
    ensure_schema(&conn).unwrap();
    let source: String = conn
        .query_row("SELECT nameSource FROM sessions WHERE id = 's1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(source, "agent");

    // The indexes are recreated by the rebuild.
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='sessions'")
        .unwrap();
    let indexes: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(indexes.iter().any(|i| i == "idx_sessions_worktreeId"));
    assert!(indexes.iter().any(|i| i == "idx_sessions_projectId"));
}

#[test]
fn all_expected_tables_present() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    for t in [
        "projects",
        "worktrees",
        "sessions",
        "manifest_migrations",
        "user_ordered_lists",
        "tunnel_state",
        "global_drafts",
        "shared_prefs",
    ] {
        assert!(tables(&conn).iter().any(|x| x == t), "missing table {t}");
    }
}

#[test]
fn account_column_migration_is_idempotent() {
    // A DB created before `sessions.accountId` existed.
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            worktreeId TEXT,
            projectId TEXT NOT NULL,
            isMain INTEGER NOT NULL DEFAULT 0,
            sortOrder REAL NOT NULL,
            type TEXT NOT NULL,
            tmuxName TEXT NOT NULL,
            useTmux INTEGER NOT NULL,
            state TEXT NOT NULL,
            lastTransitionAt TEXT NOT NULL
        );",
    )
    .unwrap();
    assert!(!columns(&conn, "sessions").iter().any(|c| c == "accountId"));
    ensure_schema(&conn).unwrap();
    assert!(columns(&conn, "sessions").iter().any(|c| c == "accountId"));
    // Running the migrations again is a no-op (the column is not duplicated).
    ensure_schema(&conn).unwrap();
    let occurrences = columns(&conn, "sessions")
        .iter()
        .filter(|c| *c == "accountId")
        .count();
    assert_eq!(occurrences, 1);
}

/// Turn a current database back into a pre-`'agent'` one: the real `sessions`
/// DDL (foreign keys, `isMain` CHECK, every added column) with only the
/// `nameSource` CHECK narrowed.
fn narrow_name_source_check(conn: &Connection) {
    let sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let narrow = sql
        .replacen(
            "nameSource IN ('auto','user','agent')",
            "nameSource IN ('auto','user')",
            1,
        )
        .replacen("sessions", "sessions_narrow", 1);
    conn.execute_batch(&format!(
        "PRAGMA foreign_keys = OFF;
         {narrow};
         DROP TABLE sessions;
         ALTER TABLE sessions_narrow RENAME TO sessions;
         PRAGMA foreign_keys = ON;"
    ))
    .unwrap();
}

/// The widening rebuild keeps the real table's foreign keys, cascades and
/// CHECKs, not just its rows.
#[test]
fn widening_rebuild_keeps_foreign_keys_and_checks() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    narrow_name_source_check(&conn);
    conn.execute_batch(
        "INSERT INTO projects (id, absolutePath, prefix, isGit, createdAt)
           VALUES ('p1', '/tmp/p1', 'p1', 1, '2026-01-01T00:00:00.000Z');
         INSERT INTO worktrees (id, projectId, branch, createdAt, sortOrder)
           VALUES ('w1', 'p1', 'main', '2026-01-01T00:00:00.000Z', 0);
         INSERT INTO sessions
           (id, worktreeId, projectId, isMain, sortOrder, type, name, nameSource,
            tmuxName, useTmux, state, lastTransitionAt)
         VALUES
           ('s1', 'w1', 'p1', 1, 0, 'agent', 'placeholder', 'auto', 'pane', 1, 'idle',
            '2026-01-01T00:00:00.000Z');",
    )
    .unwrap();

    ensure_schema(&conn).unwrap();

    conn.execute(
        "UPDATE sessions SET nameSource = 'agent' WHERE id = 's1'",
        [],
    )
    .unwrap();
    let violations: i64 = conn
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(violations, 0);
    // The isMain CHECK survived: a main session needs a worktree.
    assert!(conn
        .execute(
            "INSERT INTO sessions (id, projectId, isMain, sortOrder, type, tmuxName, useTmux, state, lastTransitionAt)
             VALUES ('s2', 'p1', 1, 0, 'agent', 'pane', 1, 'idle', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .is_err());
    // The worktree cascade survived.
    conn.execute("DELETE FROM worktrees WHERE id = 'w1'", [])
        .unwrap();
    let left: i64 = conn
        .query_row("SELECT count(*) FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0);
}

/// Inside a caller's transaction the rebuild refuses instead of rolling back
/// the caller's work.
#[test]
fn widening_rebuild_refuses_inside_a_transaction() {
    let mut conn = Connection::open_in_memory().unwrap();
    ensure_schema(&conn).unwrap();
    narrow_name_source_check(&conn);
    let txn = conn.transaction().unwrap();
    txn.execute_batch(
        "INSERT INTO projects (id, absolutePath, prefix, isGit, createdAt)
           VALUES ('p1', '/tmp/p1', 'p1', 1, '2026-01-01T00:00:00.000Z');",
    )
    .unwrap();
    assert!(ensure_schema(&txn).is_err());
    txn.commit().unwrap();
    let projects: i64 = conn
        .query_row("SELECT count(*) FROM projects", [], |r| r.get(0))
        .unwrap();
    assert_eq!(projects, 1, "the caller's write survives");
}
