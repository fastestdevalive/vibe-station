//! SQLite schema — ports `daemon/src/services/dbSchema.ts` (`ensureSchema`).
//!
//! Creates tables/indexes if absent and applies required pragmas. Safe to call
//! on every store open — every statement is idempotent.

use rusqlite::{Connection, OptionalExtension};

use crate::comment_import::import_legacy_comments;

/// Bumped whenever the schema shape changes in a way that needs a fresh
/// migration pass. Mirrors `CURRENT_SCHEMA_VERSION` in dbSchema.ts.
pub const CURRENT_SCHEMA_VERSION: i64 = 1;

/// Create tables/indexes if absent and apply required pragmas. Idempotent.
pub fn ensure_schema(db: &Connection) -> rusqlite::Result<()> {
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "foreign_keys", "ON")?;

    db.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      absolutePath TEXT NOT NULL,
      prefix TEXT NOT NULL,
      isGit INTEGER NOT NULL,
      defaultBranch TEXT,
      createdAt TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      directSessionSeq INTEGER NOT NULL DEFAULT 0,
      nextWorktreeNum INTEGER NOT NULL DEFAULT 1,
      lspEnabled INTEGER
    );

    CREATE TABLE IF NOT EXISTS worktrees (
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
      agentSeq INTEGER NOT NULL DEFAULT 0,
      branchIsPlaceholder INTEGER NOT NULL DEFAULT 0,
      lspEnabled INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_worktrees_projectId ON worktrees(projectId);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      worktreeId TEXT REFERENCES worktrees(id) ON DELETE CASCADE,
      projectId TEXT REFERENCES projects(id) ON DELETE CASCADE,
      vibeId TEXT CHECK ((projectId IS NULL) <> (vibeId IS NULL)),
      isMain INTEGER NOT NULL DEFAULT 0 CHECK (isMain = 0 OR worktreeId IS NOT NULL),
      sortOrder REAL NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('agent','terminal')),
      modeId TEXT,
      name TEXT,
      nameSource TEXT CHECK (nameSource IN ('auto','user','agent') OR nameSource IS NULL),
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
      handoffSummary TEXT,
      accountId TEXT
    );

    CREATE TABLE IF NOT EXISTS manifest_migrations (
      projectId TEXT PRIMARY KEY,
      migratedAt TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS user_ordered_lists (
      userId TEXT NOT NULL,
      scopeKey TEXT NOT NULL,
      itemIds TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (userId, scopeKey)
    );

    CREATE TABLE IF NOT EXISTS tunnel_state (
      id         INTEGER PRIMARY KEY,
      enabled    INTEGER NOT NULL DEFAULT 0,
      currentUrl TEXT,
      currentPid INTEGER,
      startedAt  TEXT,
      port       INTEGER
    );

    CREATE TABLE IF NOT EXISTS global_drafts (
      id         TEXT PRIMARY KEY,
      draftPrompt TEXT,
      draftConfig TEXT,
      createdAt  TEXT NOT NULL
    );

    -- NO foreign key on purpose: every project save deletes and re-inserts
    -- that project's sessions (see `save_project`), and draft rows must
    -- outlive a session delete — empty tombstones are never purged, so a
    -- purge would restart `revision` at 1 under open clients holding a higher
    -- one. Session deletion removes the row explicitly (draft_text owner).
    -- Server-owned, revisioned user preferences shared across devices (no FK,
    -- like draft_texts). First key: `dashboardGrouping`.
    CREATE TABLE IF NOT EXISTS shared_prefs (
      key       TEXT PRIMARY KEY,
      value     TEXT NOT NULL,
      revision  INTEGER NOT NULL,
      updatedAt TEXT NOT NULL,
      clientId  TEXT
    );

    CREATE TABLE IF NOT EXISTS draft_texts (
      scope     TEXT PRIMARY KEY,
      text      TEXT NOT NULL,
      revision  INTEGER NOT NULL,
      updatedAt TEXT NOT NULL,
      clientId  TEXT
    );

    -- NO foreign key to sessions on purpose: every project save deletes and
    -- re-inserts that project's sessions (see `save_project`), and an
    -- `ON DELETE CASCADE` here silently wiped every pending scheduled message.
    -- Rows for genuinely deleted sessions are purged explicitly
    -- (`purge_scheduled_messages_for_missing_sessions`).
    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id            TEXT PRIMARY KEY,
      sessionId     TEXT NOT NULL,
      message       TEXT NOT NULL,
      attachments   TEXT,
      fireAt        TEXT NOT NULL,
      createdAt     TEXT NOT NULL,
      updatedAt     TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','sent','cancelled','failed')),
      sentAt        TEXT,
      sentTurnId    TEXT,
      failureReason TEXT,
      claimedAt     TEXT
    );
  ",
    )?;

    // MCP server (`mcp.rs`). NO foreign keys on purpose (same reason as
    // `scheduled_messages`); new tables only, so older daemons ignore them.
    // `mcp_sessions` rows are removed with the session's permission rows.
    db.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS mcp_config (
      id             INTEGER PRIMARY KEY CHECK (id = 1),
      enabled        INTEGER NOT NULL DEFAULT 0,
      kind           TEXT NOT NULL,
      port           INTEGER NOT NULL,
      hostname       TEXT,
      customUrl      TEXT,
      publicUrl      TEXT,
      deviceName     TEXT,
      instanceId     TEXT NOT NULL,
      serverPid      INTEGER,
      helperPid      INTEGER,
      tunnelPid      INTEGER
    );
    CREATE TABLE IF NOT EXISTS mcp_clients (
      clientId     TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      redirectUris TEXT NOT NULL,
      authMethod   TEXT NOT NULL,
      secretHash   TEXT,
      lastAccess   TEXT,   -- not NULL once the app has had access
      createdAt    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_grants (
      clientId   TEXT PRIMARY KEY,
      access     TEXT NOT NULL,
      createdAt  INTEGER NOT NULL,
      lastUsedAt INTEGER NOT NULL,
      lastAddress TEXT
    );
    CREATE TABLE IF NOT EXISTS mcp_tokens (
      hash          TEXT PRIMARY KEY,
      clientId      TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('code','access','refresh')),
      parentHash    TEXT,
      expiresAt     INTEGER NOT NULL,
      usedAt        INTEGER,
      voidedAt      INTEGER,
      redirectUri   TEXT,
      codeChallenge TEXT,
      supersededAt  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_clientId ON mcp_tokens(clientId);
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_parentHash ON mcp_tokens(parentHash);
    CREATE TABLE IF NOT EXISTS mcp_sessions (
      sessionId  TEXT PRIMARY KEY,
      clientId   TEXT NOT NULL,
      clientName TEXT NOT NULL,
      hostKind   TEXT,
      createdAt  INTEGER NOT NULL
    );
  ",
    )?;

    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_scheduled_messages_sessionId ON scheduled_messages(sessionId);",
    )?;
    // Delivery claim (set while a delivery is in flight) — added as a column so
    // databases that already created the table pick it up.
    add_column_if_missing(db, "scheduled_messages", "claimedAt", "TEXT")?;
    drop_scheduled_messages_session_fk(db)?;
    // Terminal-delivery columns. MUST come after the FK rebuild above: that
    // rebuild copies a fixed column list, so a column added before it would be
    // dropped on a legacy database.
    add_column_if_missing(db, "scheduled_messages", "channel", "TEXT")?;
    add_column_if_missing(db, "scheduled_messages", "deliveryPhase", "TEXT")?;
    add_column_if_missing(db, "scheduled_messages", "failureKind", "TEXT")?;
    add_column_if_missing(db, "scheduled_messages", "commentsSnapshot", "TEXT")?;
    add_column_if_missing(db, "scheduled_messages", "origin", "TEXT")?;
    // The poller's due-scan: `status = 'pending' AND fireAt <= now`.
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_scheduled_messages_due ON scheduled_messages(status, fireAt);",
    )?;

    // Artifacts: files agents wrote, per worktree/project scope. NO foreign
    // keys on purpose (same reason as `scheduled_messages`: a project save
    // re-inserts worktrees/sessions, so a cascade would wipe every row);
    // `scopeId` / `writers` are soft references, purged explicitly
    // (`purge_scope`, `purge_orphan_artifacts`). `CURRENT_SCHEMA_VERSION` stays
    // 1 (additive). Later columns MUST go through `add_column_if_missing`
    // below, never only into this `CREATE TABLE`.
    db.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS artifacts (
      id            TEXT PRIMARY KEY,
      scopeKind     TEXT NOT NULL CHECK (scopeKind IN ('worktree','project','vibe')),
      scopeId       TEXT NOT NULL,
      path          TEXT NOT NULL,
      pathKey       TEXT NOT NULL,
      inRepo        INTEGER NOT NULL,
      hash          TEXT,
      size          INTEGER,
      mtimeMs       INTEGER,
      pinned        INTEGER NOT NULL DEFAULT 0,
      pinnedAt      TEXT,
      hidden        INTEGER NOT NULL DEFAULT 0,
      missing       INTEGER NOT NULL DEFAULT 0,
      editCount     INTEGER NOT NULL DEFAULT 1,
      writers       TEXT NOT NULL DEFAULT '[]',
      addedVia      TEXT NOT NULL DEFAULT 'capture',
      createdAt     TEXT NOT NULL,
      lastWrittenAt TEXT NOT NULL,
      checkedAt     TEXT
    );

    -- Files recorded as readable assets of an outside-root artifact row
    -- (in-app browser reports). They die with their artifact row and do not
    -- count toward ARTIFACT_CAP or appear in the Artifacts list. Limit 1,000
    -- per document is enforced by the owner (`vst-artifacts`).
    CREATE TABLE IF NOT EXISTS artifact_assets (
      artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
      path       TEXT NOT NULL,
      pathKey    TEXT NOT NULL,
      PRIMARY KEY (artifactId, pathKey)
    );
  ",
    )?;

    // `comments` is only read, once, by the import into comment threads (an old
    // daemon still uses it after a downgrade). Later columns MUST go through
    // `add_column_if_missing`.
    //
    // Dropping the old data (this table and `scheduled_messages.commentsSnapshot`),
    // not before:
    // - drop only if `comment_threads` exists AND `comment_import_retry` does not
    //   (otherwise the old tables still hold the only copy);
    // - keep the import code for several releases, for users who skip versions;
    // - in the same change as the drop, remove the `commentsSnapshot` fallback in
    //   `SCHEDULED_COLS` (`scheduled.rs`) and the creation of the old table and
    //   column here.
    db.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS comments (
      id              TEXT PRIMARY KEY,
      scopeKind       TEXT NOT NULL CHECK (scopeKind IN ('worktree','project','vibe')),
      scopeId         TEXT NOT NULL,
      pin             INTEGER NOT NULL,
      path            TEXT NOT NULL,
      pathKind        TEXT NOT NULL CHECK (pathKind IN ('repo','artifact')),
      surface         TEXT NOT NULL,
      diffScope       TEXT,
      baseSha         TEXT,
      side            TEXT,
      lineStart       INTEGER,
      lineEnd         INTEGER,
      oldStart        INTEGER,
      oldEnd          INTEGER,
      newStart        INTEGER,
      newEnd          INTEGER,
      quote           TEXT NOT NULL,
      prefix          TEXT NOT NULL DEFAULT '',
      suffix          TEXT NOT NULL DEFAULT '',
      occurrence      INTEGER NOT NULL DEFAULT 0,
      text            TEXT NOT NULL,
      anchor          TEXT NOT NULL DEFAULT 'anchored',
      anchorReason    TEXT,
      curStart        INTEGER,
      curEnd          INTEGER,
      movedFrom       TEXT,
      attachedTo      TEXT,
      attachedAt      TEXT,
      attachTouchedAt TEXT,
      restoredReason  TEXT,
      blockBytes      INTEGER NOT NULL DEFAULT 0,
      version         INTEGER NOT NULL DEFAULT 1,
      createdAt       TEXT NOT NULL,
      updatedAt       TEXT NOT NULL
    );

    -- Agent permissions: NO foreign keys to sessions or worktrees on purpose.
    -- A project save deletes and re-inserts sessions/worktrees, so an
    -- ON DELETE CASCADE would wipe choices and revoked/allowed kinds.
    -- Rows are cleared explicitly on session, worktree and project delete.
    CREATE TABLE IF NOT EXISTS permissionLevels (
      scope TEXT NOT NULL CHECK (scope IN ('global','worktree','session')),
      id    TEXT NOT NULL,
      level TEXT NOT NULL,
      PRIMARY KEY (scope, id)
    );

    CREATE TABLE IF NOT EXISTS permissionAllowedKinds (
      sessionId TEXT NOT NULL,
      kind      TEXT NOT NULL,
      PRIMARY KEY (sessionId, kind)
    );

    CREATE TABLE IF NOT EXISTS permissionLaunchedLevels (
      sessionId TEXT NOT NULL PRIMARY KEY,
      level     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folders (
      baseKind  TEXT NOT NULL,
      baseId    TEXT NOT NULL,
      dir       TEXT NOT NULL,
      hiddenAt  TEXT,
      pinnedAt  TEXT,
      sortOrder REAL,
      PRIMARY KEY (baseKind, baseId, dir)
    );

    CREATE TABLE IF NOT EXISTS spaces (
      id        TEXT PRIMARY KEY,
      name      TEXT NOT NULL,
      icon      TEXT,
      pinnedAt  TEXT,
      rev       INTEGER NOT NULL,
      importKey TEXT UNIQUE,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS space_members (
      id        TEXT PRIMARY KEY,
      spaceId   TEXT NOT NULL,
      kind      TEXT NOT NULL,
      sessionId TEXT,
      baseKind  TEXT,
      baseId    TEXT,
      dir       TEXT,
      position  REAL NOT NULL,
      addedAt   TEXT NOT NULL,
      direct    INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS layouts (
      baseKind  TEXT NOT NULL CHECK (baseKind IN ('space','project','worktree','vibe')),
      baseId    TEXT NOT NULL,
      dir       TEXT NOT NULL DEFAULT '',
      rev       INTEGER NOT NULL,
      json      TEXT NOT NULL,
      updatedAt TEXT,
      PRIMARY KEY (baseKind, baseId, dir)
    );

    -- One row per agent spawned by another agent. NO foreign keys on purpose:
    -- the row must outlive its session, worktree and project.
    CREATE TABLE IF NOT EXISTS spawn_records (
      sessionId          TEXT PRIMARY KEY,
      spawnedBy          TEXT NOT NULL,
      spawnedAt          TEXT NOT NULL,
      name               TEXT,
      nameSource         TEXT,
      modeIcon           TEXT,
      cli                TEXT,
      channel            TEXT,
      isMain             INTEGER NOT NULL,
      projectId          TEXT,
      vibeId             TEXT,
      worktreeId         TEXT,
      dir                TEXT,
      worktreeName       TEXT,
      branch             TEXT,
      supersededBy       TEXT,
      createdNewWorktree INTEGER NOT NULL DEFAULT 0,
      endedAt            TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_spawn_records_spawnedBy ON spawn_records(spawnedBy);

    CREATE TABLE IF NOT EXISTS vibes (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      icon           TEXT NOT NULL,
      folder         TEXT NOT NULL,
      defaultCli     TEXT NOT NULL,
      defaultModeId  TEXT,
      defaultModel   TEXT,
      pinnedAt       TEXT,
      createdAt      TEXT NOT NULL,
      lastActivityAt TEXT
    );

  ",
    )?;

    for col in ["heldBy", "heldSession", "heldTurn", "heldAt"] {
        add_column_if_missing(db, "comments", col, "TEXT")?;
    }

    add_column_if_missing(db, "global_drafts", "name", "TEXT")?;
    add_column_if_missing(db, "global_drafts", "nameSource", "TEXT")?;
    add_column_if_missing(db, "global_drafts", "sortOrder", "REAL")?;
    add_column_if_missing(
        db,
        "worktrees",
        "branchIsPlaceholder",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(db, "projects", "lspEnabled", "INTEGER")?;
    add_column_if_missing(db, "worktrees", "lspEnabled", "INTEGER")?;
    add_column_if_missing(db, "worktrees", "hiddenAt", "TEXT")?;
    add_column_if_missing(db, "projects", "openFiles", "TEXT")?;
    add_column_if_missing(db, "worktrees", "openFiles", "TEXT")?;
    // How `worktrees.name` was set (auto/user/agent); NULL on older rows,
    // resolved by `WorktreeRecord::name_state`.
    add_column_if_missing(db, "worktrees", "nameSource", "TEXT")?;
    add_column_if_missing(db, "sessions", "spawnedFrom", "TEXT")?;
    add_column_if_missing(db, "sessions", "supersededBy", "TEXT")?;
    add_column_if_missing(db, "sessions", "prState", "TEXT")?;
    add_column_if_missing(db, "sessions", "prNumber", "INTEGER")?;
    add_column_if_missing(db, "sessions", "prUrl", "TEXT")?;
    add_column_if_missing(db, "sessions", "prCheckedAt", "TEXT")?;
    add_column_if_missing(db, "sessions", "prBranch", "TEXT")?;
    add_column_if_missing(db, "sessions", "prError", "TEXT")?;
    add_column_if_missing(db, "sessions", "prErrorKind", "TEXT")?;
    add_column_if_missing(db, "sessions", "prStaleSince", "TEXT")?;
    add_column_if_missing(db, "sessions", "acpSessionId", "TEXT")?;
    add_column_if_missing(db, "sessions", "draftPrompt", "TEXT")?;
    add_column_if_missing(db, "sessions", "draftConfig", "TEXT")?;
    add_column_if_missing(db, "sessions", "modeIcon", "TEXT")?;
    add_column_if_missing(db, "sessions", "lastActivityAt", "TEXT")?;
    add_column_if_missing(db, "sessions", "lastLine", "TEXT")?;
    add_column_if_missing(db, "sessions", "lastToolName", "TEXT")?;
    add_column_if_missing(db, "sessions", "lastToolDetail", "TEXT")?;
    add_column_if_missing(db, "sessions", "handoffCarryOver", "TEXT")?;
    add_column_if_missing(db, "sessions", "accountId", "TEXT")?;
    add_column_if_missing(db, "sessions", "prProvider", "TEXT")?;
    add_column_if_missing(db, "sessions", "dir", "TEXT NOT NULL DEFAULT ''")?;
    add_column_if_missing(db, "sessions", "cli", "TEXT")?;
    add_column_if_missing(db, "sessions", "lastTurnEndedAt", "TEXT")?;
    add_column_if_missing(db, "sessions", "lastViewedAt", "TEXT")?;
    add_column_if_missing(db, "projects", "icon", "TEXT")?;
    add_column_if_missing(db, "projects", "iconPlaceholder", "TEXT")?;
    add_column_if_missing(db, "projects", "pinnedAt", "TEXT")?;
    // The session that first wrote the file (the comment agent pick); set on
    // insert only.
    add_column_if_missing(db, "artifacts", "createdBy", "TEXT")?;
    // The row was created with comments (they live on their threads).
    add_column_if_missing(
        db,
        "scheduled_messages",
        "withComments",
        "INTEGER NOT NULL DEFAULT 0",
    )?;

    // Must run AFTER every `add_column_if_missing` above so rebuilt tables
    // carry every current column.
    rebuild_table_replacing(
        db,
        "sessions",
        "nameSource IN ('auto','user')",
        "nameSource IN ('auto','user','agent')",
    )?;
    rebuild_table_replacing(
        db,
        "sessions",
        "projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,",
        "projectId TEXT REFERENCES projects(id) ON DELETE CASCADE, vibeId TEXT CHECK ((projectId IS NULL) <> (vibeId IS NULL)),",
    )?;
    rebuild_table_replacing(
        db,
        "sessions",
        "projectId TEXT NOT NULL,",
        "projectId TEXT, vibeId TEXT CHECK ((projectId IS NULL) <> (vibeId IS NULL)),",
    )?;
    rebuild_table_replacing(
        db,
        "artifacts",
        "scopeKind IN ('worktree','project')",
        "scopeKind IN ('worktree','project','vibe')",
    )?;
    rebuild_table_replacing(
        db,
        "comments",
        "scopeKind IN ('worktree','project')",
        "scopeKind IN ('worktree','project','vibe')",
    )?;

    // Recreate all indexes for rebuilt tables (sessions, artifacts)
    // and new tables in one trailing block after every rebuild.
    db.execute_batch(
        "
    CREATE INDEX IF NOT EXISTS idx_sessions_worktreeId ON sessions(worktreeId);
    CREATE INDEX IF NOT EXISTS idx_sessions_projectId ON sessions(projectId);
    CREATE INDEX IF NOT EXISTS idx_sessions_vibeId ON sessions(vibeId);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_scope_pathkey ON artifacts(scopeKind, scopeId, pathKey);
    CREATE INDEX IF NOT EXISTS idx_artifacts_scope_written ON artifacts(scopeKind, scopeId, lastWrittenAt DESC);
    CREATE INDEX IF NOT EXISTS idx_artifacts_scope_hash ON artifacts(scopeKind, scopeId, hash);

    CREATE INDEX IF NOT EXISTS idx_space_members_spaceId ON space_members(spaceId);
  ",
    )?;

    // File checkpoints per turn, and the record of each revert. NO foreign key
    // to `sessions` on purpose (same reason as `scheduled_messages`); rows are
    // removed explicitly (`delete_checkpoints_of_session`).
    db.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS turn_checkpoints (
      sessionId TEXT NOT NULL,
      turnId    TEXT NOT NULL,
      repoKey   TEXT NOT NULL,
      root      TEXT NOT NULL,
      startedAt TEXT NOT NULL,
      endedAt   TEXT,
      off       TEXT,
      changes   TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (sessionId, turnId)
    );
    CREATE TABLE IF NOT EXISTS session_reverts (
      id        TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      state     TEXT NOT NULL
                  CHECK (state IN ('applying','active','undoing','undone','expired')),
      createdAt TEXT NOT NULL,
      payload   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_reverts_sessionId ON session_reverts(sessionId);
  ",
    )?;

    // Comment threads: create the tables and import the old comments, once.
    import_legacy_comments(db)?;

    Ok(())
}

/// Rebuild `table` in place when its stored `CREATE TABLE` DDL contains
/// `needle`, replacing the first occurrence with `replacement`.
///
/// Idempotent: skipped when the table does not exist or no longer contains
/// `needle`. Refuses to run inside an active transaction because toggling
/// `PRAGMA foreign_keys` is a no-op inside a transaction. Indexes on the
/// rebuilt table are dropped by SQLite and must be recreated by the caller's
/// trailing `CREATE INDEX IF NOT EXISTS` block.
fn rebuild_table_replacing(
    db: &Connection,
    table: &str,
    needle: &str,
    replacement: &str,
) -> rusqlite::Result<()> {
    let sql: Option<String> = db
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |r| r.get(0),
        )
        .optional()?;
    let Some(sql) = sql.filter(|s| s.contains(needle)) else {
        return Ok(());
    };
    let Some(open_paren) = sql.find('(') else {
        return Ok(());
    };
    let tmp = format!("{table}_rebuild_new");
    let create_new = format!(
        "CREATE TABLE {tmp} {}",
        sql[open_paren..].replacen(needle, replacement, 1)
    );
    let list = column_names(db, table)?.join(", ");

    if !db.is_autocommit() {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_MISUSE),
            Some(format!("{table} rebuild must not run inside a transaction")),
        ));
    }

    db.pragma_update(None, "foreign_keys", "OFF")?;
    let rebuilt = db.execute_batch(&format!(
        "BEGIN;
         DROP TABLE IF EXISTS {tmp};
         {create_new};
         INSERT INTO {tmp} ({list}) SELECT {list} FROM {table};
         DROP TABLE {table};
         ALTER TABLE {tmp} RENAME TO {table};
         COMMIT;"
    ));
    if rebuilt.is_err() {
        let _ = db.execute_batch("ROLLBACK;");
    }
    db.pragma_update(None, "foreign_keys", "ON")?;
    rebuilt
}

/// Column names of `table`, in declaration order.
fn column_names(db: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let names: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(names)
}

/// Add `column` to `table` via `ALTER TABLE` if `PRAGMA table_info` shows it's
/// absent. Idempotent — skipped once present.
/// Early dev builds created `scheduled_messages` with
/// `sessionId REFERENCES sessions(id) ON DELETE CASCADE`; because a project
/// save deletes and re-inserts its sessions, that cascade wiped every pending
/// scheduled message. Rebuild such a table without the foreign key (rows kept).
fn drop_scheduled_messages_session_fk(db: &Connection) -> rusqlite::Result<()> {
    let sql: Option<String> = db
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_messages'",
            [],
            |r| r.get(0),
        )
        .ok();
    if !sql.is_some_and(|s| s.contains("REFERENCES")) {
        return Ok(());
    }
    db.execute_batch(
        "
    BEGIN;
    ALTER TABLE scheduled_messages RENAME TO scheduled_messages_old;
    CREATE TABLE scheduled_messages (
      id            TEXT PRIMARY KEY,
      sessionId     TEXT NOT NULL,
      message       TEXT NOT NULL,
      attachments   TEXT,
      fireAt        TEXT NOT NULL,
      createdAt     TEXT NOT NULL,
      updatedAt     TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','sent','cancelled','failed')),
      sentAt        TEXT,
      sentTurnId    TEXT,
      failureReason TEXT,
      claimedAt     TEXT
    );
    INSERT INTO scheduled_messages
      (id, sessionId, message, attachments, fireAt, createdAt, updatedAt, status, sentAt, sentTurnId, failureReason, claimedAt)
      SELECT id, sessionId, message, attachments, fireAt, createdAt, updatedAt, status, sentAt, sentTurnId, failureReason, claimedAt
      FROM scheduled_messages_old;
    DROP TABLE scheduled_messages_old;
    COMMIT;
    ",
    )
}

fn add_column_if_missing(
    db: &Connection,
    table: &str,
    column: &str,
    ddl: &str,
) -> rusqlite::Result<()> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = db.prepare(&sql)?;
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;
    if cols.iter().any(|c| c == column) {
        return Ok(());
    }
    let alter = format!("ALTER TABLE {table} ADD COLUMN {column} {ddl}");
    db.execute_batch(&alter)
}
