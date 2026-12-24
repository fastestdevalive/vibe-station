//! DDL of the shared comment threads (`comment_threads`, `comment_messages`).
//! No CHECKs and no foreign keys: scopes and sessions are soft references (a
//! project save deletes and re-inserts worktrees and sessions).

use rusqlite::Connection;

/// Create the tables and indexes if absent.
pub(crate) fn create_comment_tables(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS comment_threads (
      id         TEXT PRIMARY KEY,
      scopeKind  TEXT NOT NULL,
      scopeId    TEXT NOT NULL,
      number     INTEGER NOT NULL,
      targetKind TEXT NOT NULL,
      targetKey  TEXT NOT NULL,
      target     TEXT NOT NULL,
      anchor     TEXT,
      pictureId  TEXT,
      resolvedAt TEXT,
      resolvedBy TEXT,
      createdAt  TEXT NOT NULL,
      updatedAt  TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_comment_threads_number
      ON comment_threads(scopeKind, scopeId, number);
    CREATE INDEX IF NOT EXISTS idx_comment_threads_key
      ON comment_threads(scopeKind, scopeId, targetKey);

    CREATE TABLE IF NOT EXISTS comment_messages (
      id         TEXT PRIMARY KEY,
      threadId   TEXT NOT NULL,
      author     TEXT NOT NULL,
      text       TEXT NOT NULL,
      state      TEXT NOT NULL,
      attachedTo TEXT,
      sendId     TEXT,
      sentTo     TEXT,
      turnId     TEXT,
      sentAt     TEXT,
      resolves   INTEGER NOT NULL DEFAULT 0,
      createdAt  TEXT NOT NULL,
      updatedAt  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_comment_messages_thread ON comment_messages(threadId);
    CREATE INDEX IF NOT EXISTS idx_comment_messages_send
      ON comment_messages(sendId) WHERE sendId IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_comment_messages_one_unsent
      ON comment_messages(threadId) WHERE state != 'sent';
  ",
    )
}
