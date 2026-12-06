//! SQLite transcript store — ports `daemon/src/services/sqliteTranscriptStore.ts`,
//! `transcriptStore.ts` (the port interface), and `transcriptMigration.ts`.
//!
//! One DB file per session (`messages.db`), living beside the legacy
//! `messages.jsonl`. WAL mode + single writer. This is a **synchronous**,
//! per-session handle: production async callers MUST wrap it in
//! `spawn_blocking` (Gotcha #4). It is exercised synchronously by tests, exactly
//! as the TS tests do.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use rusqlite::{params, Connection};
use vst_types::{CarryOver, NormalizedEvent, NormalizedEventKind};

/// Default page size for the bounded forward `since()` replay.
pub const SINCE_PAGE_SIZE: i64 = 200;

/// Max bytes for a `tool_result.content` / `tool_diff` before it is capped.
/// Mirrors `TOOL_RESULT_MAX_BYTES` in `toolResultCap.ts`.
pub const TOOL_RESULT_MAX_BYTES: usize = 20_000;

/// `PRAGMA user_version` value marking a session DB whose stored whole-file
/// edit diffs have already been trimmed into hunks (`vst_diff::trim_tool_diffs`).
/// One-shot per DB: bump only if a future change makes existing rows need
/// another pass.
const DIFF_TRIM_BACKFILL_VERSION: i64 = 1;

/// Outcome of a native-history import pass.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportOutcome {
    pub imported: i64,
    pub turns_imported: i64,
    pub turns_skipped: i64,
    pub cursor: String,
}

/// Options for `import_transaction`.
#[derive(Clone, Debug)]
pub struct ImportOptions {
    pub cli: String,
    pub cursor: String,
}

/// The native cursor watermark persisted for a session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeWatermark {
    pub cli: String,
    pub cursor: String,
}

pub use crate::transcript_window::{AroundPage, WINDOW_BYTE_BUDGET, WINDOW_TURNS};

/// Last model + last real-usage summary for the status-bar meta rebuild.
#[derive(Clone, Debug, Default)]
pub struct TranscriptMeta {
    pub model: Option<String>,
    pub usage: Option<vst_types::UsageInfo>,
    pub commands: Option<Vec<vst_types::Command>>,
    /// Derived plan projection (`vst_types::plan_projection`); filled by `last_meta`.
    pub plan: Option<vst_types::SessionPlan>,
}

/// A bounded backward window plus its keyset cursor.
#[derive(Clone, Debug)]
pub struct TranscriptPage {
    pub events: Vec<NormalizedEvent>,
    pub oldest_seq: Option<i64>,
    pub has_more: bool,
    pub turns_before: i64,
    /// Sum of the stored `payload` lengths (UTF-8 bytes) of the rows loaded
    /// for this page. Approximates the replay frame size: it counts rows
    /// `parse_row` may drop and excludes the re-serialised frame envelope.
    pub payload_bytes: usize,
}

/// A bounded forward window plus its keyset cursor.
#[derive(Clone, Debug)]
pub struct SincePage {
    pub events: Vec<NormalizedEvent>,
    pub next_seq: Option<i64>,
    pub has_more: bool,
    /// Sum of the stored `payload` lengths (UTF-8 bytes) of the rows loaded
    /// for this page; see `TranscriptPage::payload_bytes`.
    pub payload_bytes: usize,
}

fn kind_str(kind: NormalizedEventKind) -> &'static str {
    match kind {
        NormalizedEventKind::SessionInit => "session_init",
        NormalizedEventKind::User => "user",
        NormalizedEventKind::Thinking => "thinking",
        NormalizedEventKind::Text => "text",
        NormalizedEventKind::ToolUse => "tool_use",
        NormalizedEventKind::ToolResult => "tool_result",
        NormalizedEventKind::Usage => "usage",
        NormalizedEventKind::Result => "result",
        NormalizedEventKind::Error => "error",
        NormalizedEventKind::Status => "status",
        NormalizedEventKind::ModeUpdate => "mode_update",
        NormalizedEventKind::CommandsUpdate => "commands_update",
        NormalizedEventKind::MessageGenerated => "message_generated",
        NormalizedEventKind::SessionBreak => "session_break",
        NormalizedEventKind::TaskSignal => "task_signal",
        NormalizedEventKind::Plan => "plan",
    }
}

/// A usage event reflects a real model call: billed tokens, or a context-window
/// snapshot (which carries window/cost the status bar needs even at zero tokens).
fn has_real_usage(usage: &Option<vst_types::UsageInfo>) -> bool {
    usage
        .as_ref()
        .is_some_and(|u| u.total_tokens > 0 || u.context_window.is_some())
}

/// Content fingerprint of one tool-less turn, the key for idempotent import:
/// `u:` + trimmed user text when the turn has a user row, else `a:` + trimmed
/// concatenation (seq order) of its assistant `text` rows (the prefixes keep a
/// prompt and an assistant reply with equal text apart). One normalization for
/// imported groups and for turns already in the log, so an autonomous turn
/// persisted live as many small streamed rows matches its one-row imported
/// copy. `None` (never matches) when there is no text.
fn fingerprint(user: Option<&str>, assistant: &str) -> Option<String> {
    let (tag, t) = match user {
        Some(u) => ("u:", u.trim()),
        None => ("a:", assistant.trim()),
    };
    (!t.is_empty()).then(|| format!("{tag}{t}"))
}

/// `fingerprint` of an imported group's events.
fn group_fingerprint(events: &[NormalizedEvent]) -> Option<String> {
    let user = events
        .iter()
        .find(|e| e.kind == NormalizedEventKind::User)
        .and_then(|e| e.text.as_deref());
    let assistant: String = events
        .iter()
        .filter(|e| e.kind == NormalizedEventKind::Text)
        .filter_map(|e| e.text.as_deref())
        .collect();
    fingerprint(user, &assistant)
}

/// Mutates `ev` in place, capping oversized `tool_result.content` and
/// `tool_diff` text. Ported from `capToolResultContent` (`toolResultCap.ts`).
///
/// `pub` so `vst-agents` (JsonAgentSession's event handling) can apply the same
/// cap on live-session events. The transcript store's constructor backfill and
/// `import_transaction` invoke it directly (flagged in the part's report for
/// reconciliation when part 05 lands).
pub fn cap_tool_result_content(ev: &mut NormalizedEvent) {
    if ev.kind == NormalizedEventKind::ToolResult {
        if let Some(tr) = ev.tool_result.as_mut() {
            if let Some(content) = tr.content.as_ref() {
                let size = content.len();
                if size > TOOL_RESULT_MAX_BYTES {
                    tr.content = Some(format!("(tool result omitted — {size} bytes)"));
                }
            }
        }
    }
    if let Some(diffs) = ev.tool_diffs.as_mut() {
        for diff in diffs.iter_mut() {
            let old_size = diff.old_text.as_ref().map_or(0, String::len);
            let new_size = diff.new_text.len();
            if old_size <= TOOL_RESULT_MAX_BYTES && new_size <= TOOL_RESULT_MAX_BYTES {
                continue;
            }
            if old_size > TOOL_RESULT_MAX_BYTES {
                diff.old_text = None;
            }
            if new_size > TOOL_RESULT_MAX_BYTES {
                diff.new_text = format!("(diff omitted — {new_size} bytes)");
            }
        }
    }
}

/// A migration result for a legacy `messages.jsonl` import.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationResult {
    pub migrated: bool,
    pub imported: i64,
    pub lines: i64,
}

/// Import a session's legacy `messages.jsonl` into `db` if the DB has no rows
/// for that session yet. Idempotent + non-destructive. Ported from
/// `migrateJsonlIntoDb` (`transcriptMigration.ts`).
fn migrate_jsonl_into_db(
    conn: &mut Connection,
    session_id: &str,
    jsonl_path: &Path,
) -> rusqlite::Result<MigrationResult> {
    if !jsonl_path.exists() {
        return Ok(MigrationResult {
            migrated: false,
            imported: 0,
            lines: 0,
        });
    }
    let existing: i64 = conn.query_row(
        "SELECT COUNT(*) AS n FROM message WHERE session_id = ?1",
        [session_id],
        |r| r.get(0),
    )?;
    if existing > 0 {
        return Ok(MigrationResult {
            migrated: false,
            imported: 0,
            lines: 0,
        });
    }

    let raw = std::fs::read_to_string(jsonl_path).unwrap_or_default();
    let non_empty: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();

    let mut imported: i64 = 0;
    let txn = conn.transaction()?;
    {
        let mut insert = txn.prepare(
            "INSERT INTO message (session_id, seq, ts, kind, turn_id, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for line in &non_empty {
            let trimmed = line.trim();
            let Ok(ev) = serde_json::from_str::<NormalizedEvent>(trimmed) else {
                continue; // skip malformed legacy line (does not consume a seq)
            };
            insert.execute(params![
                session_id,
                imported,
                ev.ts,
                Some(kind_str(ev.kind)),
                ev.turn_id,
                trimmed
            ])?;
            imported += 1;
        }
    }
    txn.commit()?;

    if imported != non_empty.len() as i64 {
        tracing::warn!(
            "[transcript-migration] session={} imported={} of {} lines ({} malformed skipped)",
            session_id,
            imported,
            non_empty.len(),
            non_empty.len() as i64 - imported
        );
    }

    Ok(MigrationResult {
        migrated: true,
        imported,
        lines: non_empty.len() as i64,
    })
}

/// The synchronous, per-session SQLite transcript store.
pub struct TranscriptStore {
    pub(crate) conn: Connection,
    pub(crate) session_id: String,
    /// Next `log_seq` to assign — seeded from `MAX(seq)+1`.
    pub(crate) next_seq: i64,
    pub(crate) search: crate::transcript_search::SearchWriter,
    pub(crate) outline: crate::turn_outline::OutlineWriter,
    /// Claim on the global open-store cap; released when the store drops.
    _permit: crate::store_budget::Permit,
}

/// Typed passive telemetry. No vendor text is stored in this record.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct CodexTelemetry {
    pub input: Option<i64>,
    pub cached_read: Option<i64>,
    pub cached_write: Option<i64>,
    pub output: Option<i64>,
    pub context_window: Option<i64>,
    pub remaining: Option<i64>,
    pub burn: Option<i64>,
    pub projected_turns: Option<f64>,
    pub hit_rate: Option<f64>,
    pub diagnostic: Option<CodexDiagnostic>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodexDiagnostic {
    RateLimit429,
    TransientOverload,
    UsageQuotaExhausted,
    ContextWindowFull,
    Compaction,
}

/// How long a locked database is retried before a statement fails.
const TRANSCRIPT_BUSY_TIMEOUT: Duration = Duration::from_secs(2);

/// Databases whose one-shot per-open work (jsonl migration, oversized-row
/// backfill) already ran in this process; reopening skips it. One `PathBuf`
/// per session opened since boot.
static MIGRATED: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

fn migrated() -> &'static Mutex<HashSet<PathBuf>> {
    MIGRATED.get_or_init(Mutex::default)
}

const INSERT_MESSAGE_SQL: &str =
    "INSERT INTO message (session_id, seq, ts, kind, turn_id, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6)";

// The message row must never be lost because an index failed: an FTS error is logged,
// flags the index stale (rebuilt before the next search) and the transaction still commits. The
// outline apply is savepointed for the same reason.
fn insert_message(
    txn: &rusqlite::Transaction,
    search: &mut crate::transcript_search::SearchWriter,
    outline: &mut crate::turn_outline::OutlineWriter,
    sid: &str,
    seq: i64,
    ev: &NormalizedEvent,
    payload: &str,
) -> rusqlite::Result<()> {
    txn.execute(
        INSERT_MESSAGE_SQL,
        params![
            sid,
            seq,
            ev.ts,
            Some(kind_str(ev.kind)),
            ev.turn_id,
            payload
        ],
    )?;
    if let Err(e) = search.index_event(txn, sid, seq, ev) {
        tracing::warn!(
            session_id = sid,
            seq,
            "transcript_search: index write failed: {e}"
        );
        search.mark_stale(txn, sid);
    }
    outline.apply_live(txn, sid, seq, ev);
    Ok(())
}

impl TranscriptStore {
    fn new(
        db_path: &Path,
        session_id: &str,
        jsonl_path: Option<&Path>,
        permit: crate::store_budget::Permit,
    ) -> rusqlite::Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let mut conn = Connection::open(db_path)?;
        conn.busy_timeout(TRANSCRIPT_BUSY_TIMEOUT)?;
        let first_open = !migrated()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(db_path);
        conn.pragma_update(None, "journal_mode", "WAL").ok();
        conn.pragma_update(None, "synchronous", "NORMAL").ok();
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS message (
              session_id TEXT NOT NULL,
              seq INTEGER NOT NULL,
              ts TEXT,
              kind TEXT,
              turn_id TEXT,
              payload TEXT NOT NULL,
              PRIMARY KEY (session_id, seq)
            );
            CREATE INDEX IF NOT EXISTS idx_message_turn ON message (session_id, turn_id);
            CREATE TABLE IF NOT EXISTS native_watermark (
              session_id TEXT PRIMARY KEY,
              cli TEXT,
              cursor TEXT
            );
            CREATE TABLE IF NOT EXISTS codex_telemetry (
              session_id TEXT PRIMARY KEY,
              payload TEXT NOT NULL
            );
        ",
        )?;

        // Idempotent `superseded` column migration.
        let cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(message)")?;
            let result = stmt
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            result
        };
        if !cols.iter().any(|c| c == "superseded") {
            match conn.execute_batch(
                "ALTER TABLE message ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0",
            ) {
                Ok(()) => {}
                // Two `TranscriptStore::new` calls can race to open the same
                // brand-new session's messages.db concurrently (e.g. a
                // freshly-created direct-agent session's `chat:open` racing
                // its own auto-enqueued turn-1) — both see the column
                // missing via the PRAGMA check above, both attempt the
                // ALTER, and the loser hits this exact SQLite error. That is
                // benign: the column now exists (the winner just added it),
                // which is exactly the postcondition this migration wants.
                // Live-reproduced: this used to propagate all the way to
                // `open_transcript_store`'s `.expect()` and abort the whole
                // daemon process on ONE session's race, taking down every
                // other user's session with it.
                Err(rusqlite::Error::SqliteFailure(_, Some(ref msg)))
                    if msg.contains("duplicate column name") => {}
                Err(e) => return Err(e),
            }
        }

        if let Some(jsonl) = jsonl_path.filter(|_| first_open) {
            migrate_jsonl_into_db(&mut conn, session_id, jsonl)?;
        }

        let mut search = crate::transcript_search::SearchWriter::new();
        // Rows rewritten below invalidate their index entries. The flag is
        // persisted only after `ensure_schema`, because on a DB that predates the
        // index the state table does not exist yet.
        let mut needs_stale = false;

        // One-time whole-file-diff trim — MUST run before the cap below, or a
        // whole-file diff over the cap has already been replaced by
        // "(diff omitted — N bytes)" and is unrecoverable.
        //
        // `opencode v2` stores the file's full old/new text on every edit; this
        // rewrites such rows into one diff per changed hunk.
        // Keyed on `PRAGMA user_version` because it is a per-DB one-shot:
        // freshly-written rows are already trimmed by the live normalize path,
        // and without a marker every passthrough row (Write, NUL, all-changed)
        // would be re-diffed on every open. Idempotent regardless.
        //
        // The marker is per-DB while the rewrite filters on `session_id`: one
        // `messages.db` holds exactly one session's rows today (the path is
        // `<session>/messages.db`), so those scopes coincide. If a DB ever
        // holds rows from another session id, drop the `session_id` filter
        // here or this silently skips them.
        let diff_trim_done: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap_or(0);
        if diff_trim_done < DIFF_TRIM_BACKFILL_VERSION {
            let candidates: Vec<(i64, String)> = {
                // The predicate is expressed in SQL so only rows that actually
                // hold a large old side are parsed: `oldText` NULL/empty is a
                // new-file Write (nothing to trim against). `json_valid` guards
                // the `json_extract` call: a malformed payload would otherwise
                // make this query fail, and the failure propagates through
                // `TranscriptStore::new` to `open_transcript_store`'s
                // `.expect()` — with `panic = "abort"` that takes down every
                // session in the daemon over one bad row.
                let mut stmt = conn.prepare(
                    "SELECT seq, payload FROM message
                     WHERE session_id = ?1
                       AND kind IN ('tool_use', 'tool_result')
                       AND json_valid(payload)
                       AND EXISTS (
                         SELECT 1 FROM json_each(json_extract(payload, '$.toolDiffs')) je
                         WHERE json_extract(je.value, '$.oldText') IS NOT NULL
                           AND json_extract(je.value, '$.oldText') <> ''
                           AND (LENGTH(CAST(json_extract(je.value, '$.oldText') AS BLOB)) >= ?2
                             OR LENGTH(CAST(json_extract(je.value, '$.newText') AS BLOB)) >= ?2)
                       )",
                )?;
                let result = stmt
                    .query_map(params![session_id, vst_diff::MIN_TRIM_BYTES as i64], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                result
            };
            let txn = conn.transaction()?;
            let mut diff_trim_updated = 0;
            {
                let mut upd = txn.prepare(
                    "UPDATE message SET payload = ?1 WHERE session_id = ?2 AND seq = ?3",
                )?;
                for (seq, payload) in &candidates {
                    if let Ok(mut ev) = serde_json::from_str::<NormalizedEvent>(payload) {
                        let Some(diffs) = ev.tool_diffs.as_mut() else {
                            continue;
                        };
                        if !vst_diff::trim_tool_diffs(diffs) {
                            continue;
                        }
                        cap_tool_result_content(&mut ev);
                        // Never write an empty payload on a serialization
                        // failure: `""` is malformed JSON, so the row would be
                        // destroyed AND trip the `json_valid` guard next open.
                        // Leaving it untouched is safe — the backfill retries.
                        let Ok(out) = serde_json::to_string(&ev) else {
                            continue;
                        };
                        upd.execute(params![out, session_id, seq])?;
                        diff_trim_updated += 1;
                    }
                }
            }
            txn.execute_batch(&format!(
                "PRAGMA user_version = {DIFF_TRIM_BACKFILL_VERSION}"
            ))?;
            txn.commit()?;
            if diff_trim_updated > 0 {
                needs_stale = true;
            }
        }

        // Oversized `tool_result` backfill — idempotent; first open per process only
        // (live rows are capped on write), since it scans every tool_result row.
        let oversized: Vec<(i64, String)> = if !first_open {
            Vec::new()
        } else {
            let mut stmt = conn.prepare(
                "SELECT seq, payload FROM message WHERE session_id = ?1 AND kind = 'tool_result' AND LENGTH(payload) > ?2",
            )?;
            let result = stmt
                .query_map(params![session_id, TOOL_RESULT_MAX_BYTES as i64], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            result
        };
        if !oversized.is_empty() {
            let txn = conn.transaction()?;
            let mut oversized_updated = 0;
            {
                let mut upd = txn.prepare(
                    "UPDATE message SET payload = ?1 WHERE session_id = ?2 AND seq = ?3",
                )?;
                for (seq, payload) in &oversized {
                    if let Ok(mut ev) = serde_json::from_str::<NormalizedEvent>(payload) {
                        cap_tool_result_content(&mut ev);
                        let Ok(out) = serde_json::to_string(&ev) else {
                            continue;
                        };
                        // A row over the cap that cannot shrink stays untouched, so
                        // it neither rewrites nor marks the index stale on each open.
                        if out == *payload {
                            continue;
                        }
                        upd.execute(params![out, session_id, seq])?;
                        oversized_updated += 1;
                    }
                }
            }
            txn.commit()?;
            if oversized_updated > 0 {
                needs_stale = true;
            }
        }

        // Seed the writer cursor from the durable max.
        let max_seq: Option<i64> = conn.query_row(
            "SELECT MAX(seq) FROM message WHERE session_id = ?1",
            [session_id],
            |r| r.get(0),
        )?;
        let next_seq = max_seq.map_or(0, |m| m + 1);

        match crate::transcript_search::ensure_schema(&conn, session_id) {
            Ok(()) => {
                if needs_stale {
                    search.mark_stale(&conn, session_id);
                }
            }
            Err(e) => {
                tracing::warn!(session_id, "transcript_search: ensure_schema failed: {e}");
                // Best effort: persist the flag too, so rows appended while stale
                // are re-indexed after a restart (the in-memory flag alone dies
                // with this process). Without a state row this write is a no-op;
                // the next open then seeds one whose backfill covers every row
                // appended meanwhile.
                search.mark_stale(&conn, session_id);
            }
        }

        // A failed schema disables the outline for this open (reads answer 503); the
        // transcript itself stays usable.
        let outline = match crate::turn_outline::ensure_schema(&conn, session_id) {
            Ok(()) => crate::turn_outline::OutlineWriter::new(true),
            Err(e) => {
                tracing::warn!(session_id, "turn_outline: ensure_schema failed: {e}");
                crate::turn_outline::OutlineWriter::new(false)
            }
        };

        migrated()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(db_path.to_path_buf());
        Ok(TranscriptStore {
            conn,
            session_id: session_id.to_string(),
            next_seq,
            search,
            outline,
            _permit: permit,
        })
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Append one event, returning the durable monotonic `log_seq` (also set on
    /// the passed event).
    ///
    /// # Errors
    /// The SQLite insert failed (disk full, I/O error); `next_seq` is not
    /// advanced (the next append reuses the seq) and `ev.log_seq` is reset to
    /// `None`, so the unpersisted event never carries a seq that a later row
    /// will own (a client cursor at that seq would skip the real row).
    pub fn set_codex_telemetry(&self, telemetry: &CodexTelemetry) -> rusqlite::Result<()> {
        let payload = serde_json::to_string(telemetry)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
        self.conn.execute("INSERT INTO codex_telemetry (session_id, payload) VALUES (?1, ?2) ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload WHERE payload != excluded.payload", rusqlite::params![self.session_id, payload])?;
        Ok(())
    }

    pub fn codex_telemetry(&self) -> rusqlite::Result<Option<CodexTelemetry>> {
        use rusqlite::OptionalExtension;
        let payload: Option<String> = self
            .conn
            .query_row(
                "SELECT payload FROM codex_telemetry WHERE session_id=?1",
                [&self.session_id],
                |row| row.get(0),
            )
            .optional()?;
        payload
            .map(|s| {
                serde_json::from_str(&s).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })
            })
            .transpose()
    }

    pub fn try_append(&mut self, ev: &mut NormalizedEvent) -> rusqlite::Result<i64> {
        let seq = self.next_seq;
        ev.log_seq = Some(seq);
        let payload = serde_json::to_string(ev).unwrap_or_default();
        let inserted = self.conn.transaction().and_then(|txn| {
            insert_message(
                &txn,
                &mut self.search,
                &mut self.outline,
                &self.session_id,
                seq,
                ev,
                &payload,
            )?;
            txn.commit()
        });
        if let Err(e) = inserted {
            // A rolled-back insert must not leave the cached run pointing at a dead FTS doc,
            // nor the outline tail counting rows that were rolled back.
            self.search.reset_open_run();
            self.outline.reset();
            ev.log_seq = None;
            return Err(e);
        }
        self.next_seq = seq + 1;
        Ok(seq)
    }

    /// [`try_append`](Self::try_append) that logs a failure instead of
    /// returning it (the row is lost, `ev.log_seq` stays `None`, and the
    /// returned seq was NOT written — callers that care use `try_append`).
    /// Never panics:
    /// this once `.expect()`ed, and with `panic = "abort"` one failed write took
    /// the whole daemon down.
    pub fn append(&mut self, ev: &mut NormalizedEvent) -> i64 {
        let seq = self.next_seq;
        if let Err(e) = self.try_append(ev) {
            tracing::warn!(session_id = %self.session_id, seq, error = %e, "[transcript] append failed; row dropped");
        }
        seq
    }

    /// Full transcript in insertion (`logSeq`) order, live rows only.
    pub fn read_all(&self) -> Vec<NormalizedEvent> {
        let rows: Vec<(i64, String)> = (|| -> rusqlite::Result<Vec<(i64, String)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, payload FROM message WHERE session_id = ?1 AND superseded = 0 ORDER BY seq ASC",
            )?;
            let result = stmt
                .query_map([&self.session_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        rows.iter()
            .filter_map(|(seq, p)| self.parse_row(*seq, p))
            .collect()
    }

    /// The newest `limit` live rows, oldest first (bounded reverse scan; used
    /// to rebuild derived state such as the task tray after a restart).
    pub fn read_last(&self, limit: usize) -> Vec<NormalizedEvent> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows: Vec<(i64, String)> = (|| -> rusqlite::Result<Vec<(i64, String)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, payload FROM message WHERE session_id = ?1 AND superseded = 0 ORDER BY seq DESC LIMIT ?2",
            )?;
            let result = stmt
                .query_map(params![self.session_id, limit], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        rows.iter()
            .rev()
            .filter_map(|(seq, p)| self.parse_row(*seq, p))
            .collect()
    }

    /// Number of persisted live events for this session.
    pub fn count(&self) -> i64 {
        self.conn
            .query_row(
                "SELECT COUNT(*) AS n FROM message WHERE session_id = ?1 AND superseded = 0",
                [&self.session_id],
                |r| r.get(0),
            )
            .unwrap_or(0)
    }

    /// Append a batch of events in a single transaction, assigning each a
    /// monotonic `log_seq`. Modelled on `import_transaction`'s insert loop.
    /// `events` is taken as `&mut [NormalizedEvent]` so each event's `log_seq`
    /// is written back. On any failure the whole batch rolls back and
    /// `next_seq` is untouched.
    pub fn append_batch(&mut self, events: &mut [NormalizedEvent]) -> rusqlite::Result<usize> {
        let mut local_next = self.next_seq;
        let result = (|| -> rusqlite::Result<()> {
            let txn = self.conn.transaction()?;
            for ev in events.iter_mut() {
                ev.log_seq = Some(local_next);
                let payload = serde_json::to_string(&*ev).unwrap_or_default();
                insert_message(
                    &txn,
                    &mut self.search,
                    &mut self.outline,
                    &self.session_id,
                    local_next,
                    ev,
                    &payload,
                )?;
                local_next += 1;
            }
            txn.commit()
        })();
        match result {
            Ok(()) => {
                self.next_seq = local_next;
                Ok(events.len())
            }
            Err(e) => {
                // Rolled back: rows + next_seq untouched. The cached open run may
                // name a document that was rolled back with them.
                self.search.reset_open_run();
                self.outline.reset();
                tracing::warn!(
                    "[transcript] append_batch rollback for session={}: {e}",
                    self.session_id
                );
                Err(e)
            }
        }
    }

    /// Number of live rows after the last `session_break` row, or the whole
    /// count when there is no break row. Used to decide whether carried rows
    /// (which precede a break) have already run a first turn.
    pub fn count_since_last_break(&self) -> i64 {
        let res: rusqlite::Result<i64> = (|| {
            // Last seq of a live session_break row, if any.
            let last_break: Option<i64> = self.conn.query_row(
                "SELECT MAX(seq) FROM message WHERE session_id = ?1 AND kind = 'session_break' AND superseded = 0",
                [&self.session_id],
                |r| r.get(0),
            )?;
            match last_break {
                Some(b) => self.conn.query_row(
                    "SELECT COUNT(*) FROM message WHERE session_id = ?1 AND superseded = 0 AND seq > ?2",
                    params![self.session_id, b],
                    |r| r.get(0),
                ),
                None => Ok(self.count()),
            }
        })();
        res.unwrap_or(0)
    }

    /// The `carry_over` of the last live `session_break` row, or `None` when
    /// there is no break row (or its payload cannot be read).
    ///
    /// Decision 8: a native hand-over leaves 0 live rows after the break (the
    /// carried rows precede it), so `count_since_last_break() == 0` would make a
    /// resumed session re-send the system prompt into a conversation the model
    /// already has. This reads the marker's own `carry_over` (stored in the row's
    /// `payload` JSON — the marker event's field, no separate column).
    pub fn last_break_carry_over(&self) -> Option<CarryOver> {
        let payload: Option<String> = self
            .conn
            .query_row(
                "SELECT payload FROM message WHERE session_id = ?1 AND kind = 'session_break' AND superseded = 0 ORDER BY seq DESC LIMIT 1",
                [&self.session_id],
                |r| r.get(0),
            )
            .ok();
        let event: NormalizedEvent = serde_json::from_str(&payload?).ok()?;
        event.carry_over
    }

    /// Mark every row at/after `seq` superseded; return the distinct `turnId`s
    /// flagged (for the fork broadcast).
    pub fn mark_superseded_from(&mut self, seq: i64) -> Vec<String> {
        let turns: Vec<String> = (|| -> rusqlite::Result<Vec<String>> {
            let mut stmt = self.conn.prepare(
                "SELECT DISTINCT turn_id AS t FROM message WHERE session_id = ?1 AND seq >= ?2 AND turn_id IS NOT NULL AND superseded = 0",
            )?;
            let result = stmt
                .query_map(params![self.session_id, seq], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        if let Err(e) = crate::turn_outline::supersede_from(
            &mut self.conn,
            &mut self.outline,
            &self.session_id,
            seq,
        ) {
            tracing::warn!(session_id = %self.session_id, seq, "[transcript] supersede failed: {e}");
        }
        self.outline.reset();
        turns
    }

    /// First (live) `logSeq` of a turn, if any.
    pub fn first_seq_of_turn(&self, turn_id: &str) -> Option<i64> {
        self.conn
            .query_row(
                "SELECT MIN(seq) AS firstSeq FROM message WHERE session_id = ?1 AND turn_id = ?2 AND superseded = 0",
                params![self.session_id, turn_id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .ok()
            .flatten()
    }

    /// Last model + last real usage + last commands_update, via a bounded
    /// reverse scan.
    pub fn last_meta(&self) -> TranscriptMeta {
        let mut meta = TranscriptMeta::default();
        let mut have_model = false;
        let mut have_usage = false;
        let mut have_commands = false;
        // Newest top-level plan row wins; no plan is looked for past the first
        // (newest) live session break, and a clear row yields `None`.
        let mut plan_done = false;
        let mut plan_seq: Option<i64> = None;
        let rows: Vec<(i64, String)> = (|| -> rusqlite::Result<Vec<(i64, String)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, payload FROM message WHERE session_id = ?1 AND superseded = 0 ORDER BY seq DESC",
            )?;
            let result = stmt
                .query_map([&self.session_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        for (seq, payload) in &rows {
            let Some(ev) = self.parse_row(*seq, payload) else {
                continue;
            };
            if !have_model && ev.model.is_some() {
                meta.model = ev.model.clone();
                have_model = true;
            }
            if !have_usage && has_real_usage(&ev.usage) {
                meta.usage = ev.usage.clone();
                have_usage = true;
            }
            if !have_commands
                && ev.kind == NormalizedEventKind::CommandsUpdate
                && ev.commands.is_some()
            {
                meta.commands = ev.commands.clone();
                have_commands = true;
            }
            if !plan_done {
                if ev.kind == NormalizedEventKind::SessionBreak {
                    plan_done = true;
                } else if let Some(projected) = vst_types::plan_projection(&ev) {
                    meta.plan = projected;
                    plan_seq = Some(*seq);
                    plan_done = true;
                }
            }
            if have_model && have_usage && have_commands && plan_done {
                break;
            }
        }
        if let (Some(plan), Some(seq)) = (meta.plan.as_mut(), plan_seq) {
            plan.turns_since_plan = self
                .top_level_user_turns_after(seq)
                .map(|n| n.clamp(0, u32::MAX as i64) as u32)
                .unwrap_or(0);
        }
        meta
    }

    /// Import native-history events in a single transaction, deduping by
    /// turnId or user-content signature, and persisting the watermark.
    pub fn import_transaction(
        &mut self,
        events: Vec<NormalizedEvent>,
        opts: ImportOptions,
    ) -> ImportOutcome {
        let mut existing_turn_ids: std::collections::HashSet<String> = (|| -> rusqlite::Result<Vec<String>> {
            let mut stmt = self.conn.prepare(
                "SELECT DISTINCT turn_id AS t FROM message WHERE session_id = ?1 AND turn_id IS NOT NULL",
            )?;
            let result = stmt
                .query_map([&self.session_id], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default()
        .into_iter()
        .collect();
        // Fingerprints of every turn already in the log (rows without a turn id
        // count as their own one-row turn), folded straight from the payload's
        // text. A turn holding a cancelled/silent user row (queue-cancel, notice
        // turns) is not real prompt content, so it never suppresses a re-typed
        // prompt.
        let mut existing_fps: std::collections::HashSet<String> = {
            type Row = (Option<String>, String, Option<String>, bool);
            let rows: Vec<Row> = (|| -> rusqlite::Result<Vec<Row>> {
                let mut stmt = self.conn.prepare(
                    "SELECT turn_id, kind, json_extract(payload, '$.text'),
                            COALESCE(json_extract(payload, '$.cancelled'), 0)
                              OR COALESCE(json_extract(payload, '$.silent'), 0)
                     FROM message
                     WHERE session_id = ?1 AND superseded = 0 AND kind IN ('user', 'text')
                     ORDER BY seq",
                )?;
                let result = stmt
                    .query_map([&self.session_id], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(result)
            })()
            .unwrap_or_default();
            // turn key -> (user text, assistant text, has cancelled/silent user row)
            let mut turns: std::collections::HashMap<String, (Option<String>, String, bool)> =
                std::collections::HashMap::new();
            for (i, (turn_id, kind, text, void)) in rows.into_iter().enumerate() {
                let t = turns
                    .entry(turn_id.unwrap_or_else(|| format!("\0{i}")))
                    .or_default();
                if kind == "user" {
                    t.2 |= void;
                    if t.0.is_none() {
                        t.0 = text;
                    }
                } else {
                    t.1.push_str(&text.unwrap_or_default());
                }
            }
            turns
                .values()
                .filter(|(_, _, void)| !void)
                .filter_map(|(u, a, _)| fingerprint(u.as_deref(), a))
                .collect()
        };
        // Existing `tool_use` ids in the live log — a group whose tool_use id
        // already exists was already imported (Decision 4c). Parse the payloads
        // of `kind = 'tool_use'` rows.
        let existing_tool_ids: std::collections::HashSet<String> = {
            let rows: Vec<String> = (|| -> rusqlite::Result<Vec<String>> {
                let mut stmt = self.conn.prepare(
                    "SELECT payload FROM message WHERE session_id = ?1 AND kind = 'tool_use'",
                )?;
                let result = stmt
                    .query_map([&self.session_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(result)
            })()
            .unwrap_or_default();
            let mut set = std::collections::HashSet::new();
            for r in rows {
                if let Ok(ev) = serde_json::from_str::<NormalizedEvent>(&r) {
                    if let Some(id) = ev.tool_id {
                        set.insert(id);
                    }
                }
            }
            set
        };

        // Group events into turns, preserving first-seen order.
        let mut groups: Vec<(Option<String>, Vec<NormalizedEvent>)> = Vec::new();
        let mut by_turn: std::collections::HashMap<String, usize> =
            std::collections::HashMap::new();
        for ev in events {
            match &ev.turn_id {
                None => groups.push((None, vec![ev])),
                Some(tid) => {
                    if let Some(&idx) = by_turn.get(tid) {
                        groups[idx].1.push(ev);
                    } else {
                        by_turn.insert(tid.clone(), groups.len());
                        groups.push((Some(tid.clone()), vec![ev]));
                    }
                }
            }
        }

        let mut imported: i64 = 0;
        let mut turns_imported: i64 = 0;
        let mut turns_skipped: i64 = 0;
        let mut local_next = self.next_seq;

        let result = (|| -> rusqlite::Result<()> {
            let txn = self.conn.transaction()?;
            for (turn_id, group_events) in &groups {
                let has_tools = group_events
                    .iter()
                    .any(|e| e.kind == NormalizedEventKind::ToolUse);
                // Tool-less groups are decided by content; a group with tool use
                // by ids alone (its text may legitimately repeat, e.g. /loop
                // wake-ups that each do new work).
                let fp = (!has_tools)
                    .then(|| group_fingerprint(group_events))
                    .flatten();
                let dup_by_turn = turn_id
                    .as_ref()
                    .is_some_and(|t| existing_turn_ids.contains(t));
                let dup_by_tool = group_events
                    .iter()
                    .filter(|e| e.kind == NormalizedEventKind::ToolUse)
                    .filter_map(|e| e.tool_id.as_deref())
                    .any(|id| existing_tool_ids.contains(id));
                let dup_by_content = fp.as_ref().is_some_and(|f| existing_fps.contains(f));
                if dup_by_turn || dup_by_tool || dup_by_content {
                    turns_skipped += 1;
                    continue;
                }
                for ev in group_events {
                    let mut ev = ev.clone();
                    ev.log_seq = Some(local_next);
                    if let Some(diffs) = ev.tool_diffs.as_mut() {
                        vst_diff::trim_tool_diffs(diffs);
                    }
                    cap_tool_result_content(&mut ev);
                    // Skip a row that cannot serialise rather than writing an
                    // empty payload (malformed JSON) into the transcript.
                    let Ok(payload) = serde_json::to_string(&ev) else {
                        continue;
                    };
                    insert_message(
                        &txn,
                        &mut self.search,
                        &mut self.outline,
                        &self.session_id,
                        local_next,
                        &ev,
                        &payload,
                    )?;
                    local_next += 1;
                    imported += 1;
                }
                turns_imported += 1;
                if let Some(t) = turn_id {
                    existing_turn_ids.insert(t.clone());
                }
                if let Some(f) = fp {
                    existing_fps.insert(f);
                }
            }
            txn.execute(
                "INSERT INTO native_watermark (session_id, cli, cursor) VALUES (?1, ?2, ?3)
                 ON CONFLICT(session_id) DO UPDATE SET cli = excluded.cli, cursor = excluded.cursor",
                params![self.session_id, opts.cli, opts.cursor],
            )?;
            txn.commit()
        })();

        match result {
            Ok(()) => self.next_seq = local_next,
            Err(e) => {
                // Rolled back: rows + watermark unchanged, nextSeq untouched. The
                // cached open run may name a document that was rolled back with them.
                self.search.reset_open_run();
                self.outline.reset();
                tracing::warn!(
                    "[native-import] rollback for session={}: {e}",
                    self.session_id
                );
            }
        }

        tracing::info!(
            "[native-import] session={} cli={} turnsImported={} turnsSkipped={} events={} cursor={}",
            self.session_id,
            opts.cli,
            turns_imported,
            turns_skipped,
            imported,
            opts.cursor
        );
        ImportOutcome {
            imported,
            turns_imported,
            turns_skipped,
            cursor: opts.cursor,
        }
    }

    /// The persisted native cursor watermark, if any.
    pub fn get_native_watermark(&self) -> Option<NativeWatermark> {
        self.conn
            .query_row(
                "SELECT cli, cursor FROM native_watermark WHERE session_id = ?1",
                [&self.session_id],
                |r| {
                    Ok(NativeWatermark {
                        cli: r.get(0)?,
                        cursor: r.get(1)?,
                    })
                },
            )
            .ok()
    }

    /// Seal the native watermark at the CURRENT end of the CLI's store, without
    /// importing anything (Decision 9: json→tty seals so ACP-written Rich-Chat
    /// turns are never re-imported on the next tty→json). Reuses the same
    /// upsert as `import_transaction`.
    pub fn set_native_watermark(&mut self, cli: &str, cursor: &str) {
        // A failed seal is not fatal, but it must be visible: the next tty→json
        // would re-import ACP-written turns (their ids differ from the CLI's).
        if let Err(e) = self.conn.execute(
            "INSERT INTO native_watermark (session_id, cli, cursor) VALUES (?1, ?2, ?3)
             ON CONFLICT(session_id) DO UPDATE SET cli = excluded.cli, cursor = excluded.cursor",
            params![self.session_id, cli, cursor],
        ) {
            tracing::warn!(
                "[native-import] seal failed for session={}: {e}",
                self.session_id
            );
        }
    }

    /// The last `n_turns` whole turns, turn-aligned, plus a cursor.
    ///
    /// The candidate window is the last `n_turns` turns (newest-first, from
    /// the `MIN(seq) GROUP BY turn_id` query). The returned turns are then
    /// narrowed by a **byte** budget: the newest turn is ALWAYS included whole
    /// (turn-aligned windows are a client invariant — tool_call/result pairing
    /// would render a broken latest turn if cut inside), and each older turn
    /// is included only while `acc_bytes + turn_bytes <= max_bytes`, stopping
    /// at the FIRST turn that does not fit (a contiguous new-turns window).
    /// `max_bytes == 0` means the newest turn only. Because the newest turn is
    /// always whole, the worst-case window is `max_bytes + one turn` (a single
    /// turn is unbounded; 1.9 MB observed) — per-event truncation of oversized
    /// turns is a follow-up.
    ///
    /// Sizing uses ONE query over only the candidate window —
    /// `SELECT seq, LENGTH(CAST(payload AS BLOB)) FROM message WHERE ... AND
    /// seq >= starts.last()` — and attributes each row to the turn whose seq
    /// range it sits in (`turn i` owns `[starts[i], starts[i-1])`), matching
    /// exactly what `page_from` loads whatever the turn ids (NULL / interleaved).
    /// It deliberately does NOT add `SUM(LENGTH(payload))` to the GROUP BY
    /// query, which would read every payload in history. Bytes are UTF-8
    /// bytes (`CAST AS BLOB`), not chars.
    pub fn tail(&self, n_turns: i64, max_bytes: usize) -> TranscriptPage {
        let n = n_turns.max(1);
        let starts: Vec<i64> = (|| -> rusqlite::Result<Vec<i64>> {
            let mut stmt = self.conn.prepare(
                "SELECT MIN(seq) AS firstSeq FROM message WHERE session_id = ?1 AND superseded = 0 GROUP BY turn_id ORDER BY firstSeq DESC LIMIT ?2",
            )?;
            let result = stmt
                .query_map(params![self.session_id, n], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        if starts.is_empty() {
            return TranscriptPage {
                events: vec![],
                oldest_seq: None,
                has_more: false,
                turns_before: 0,
                payload_bytes: 0,
            };
        }
        let cut_seq = *starts.last().unwrap();
        // Size ONLY the candidate window (`seq >= cut_seq`). The query is ASC
        // by seq; `starts` is DESC (newest first), which is how the per-turn
        // attribution below walks newest -> oldest.
        let sizes: Option<Vec<(i64, usize)>> = (|| -> rusqlite::Result<Vec<(i64, usize)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, LENGTH(CAST(payload AS BLOB)) FROM message WHERE session_id = ?1 AND superseded = 0 AND seq >= ?2 ORDER BY seq ASC",
            )?;
            let result = stmt
                .query_map(params![self.session_id, cut_seq], |r| {
                    Ok((r.get(0)?, r.get::<_, i64>(1)? as usize))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .ok();
        // Fail closed: if the sizes can't be read, the budget can't be
        // enforced, so serve the newest turn only rather than the whole window.
        let Some(sizes) = sizes else {
            return self.page_from(starts[0]);
        };

        // Attribute each sized row to the turn whose seq range it sits in —
        // `turn i` owns `[starts[i], starts[i-1])`, newest (`i = 0`) owns
        // `[starts[0], inf)`. The sizes query is ASC and `starts` is DESC, so
        // walk backwards through the ASC tail for each turn.
        let mut turn_sizes = vec![0usize; starts.len()];
        let mut pos = sizes.len();
        for i in 0..starts.len() {
            let lo = starts[i];
            let hi = if i == 0 { i64::MAX } else { starts[i - 1] };
            while pos > 0 && sizes[pos - 1].0 >= lo && sizes[pos - 1].0 < hi {
                pos -= 1;
                turn_sizes[i] += sizes[pos].1;
            }
        }

        // Walk newest -> oldest, always including the newest; stop at the
        // first older turn that does not fit.
        let mut cut_index = 0usize; // oldest included turn (newest-first index)
        let mut acc = turn_sizes[0];
        while cut_index + 1 < starts.len() && acc + turn_sizes[cut_index + 1] <= max_bytes {
            cut_index += 1;
            acc += turn_sizes[cut_index];
        }
        self.page_from(starts[cut_index])
    }

    /// Keyset page of events strictly before `seq`, turn-aligned.
    pub fn page_before(&self, seq: i64, limit: i64) -> TranscriptPage {
        let lim = limit.max(1);
        let rows: Vec<(i64, Option<String>)> = (|| -> rusqlite::Result<Vec<(i64, Option<String>)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, turn_id AS turnId FROM message WHERE session_id = ?1 AND superseded = 0 AND seq < ?2 ORDER BY seq DESC LIMIT ?3",
            )?;
            let result = stmt
                .query_map(params![self.session_id, seq, lim], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        if rows.is_empty() {
            return TranscriptPage {
                events: vec![],
                oldest_seq: None,
                has_more: false,
                turns_before: 0,
                payload_bytes: 0,
            };
        }
        let (oldest_seq, oldest_turn) = rows.last().unwrap();
        let start_seq = match oldest_turn {
            Some(t) => self.turn_first_seq(t),
            None => *oldest_seq,
        };
        let (events, payload_bytes) = self.range_asc(start_seq, seq);
        let turns_before = self.user_turns_before_lossy(start_seq);
        TranscriptPage {
            events,
            oldest_seq: Some(start_seq),
            has_more: self.exists_before(start_seq),
            turns_before,
            payload_bytes,
        }
    }

    /// Bounded forward page of events strictly newer than `seq`, with a cursor.
    pub fn since(&self, seq: i64, limit: Option<i64>) -> SincePage {
        let lim = limit.unwrap_or(SINCE_PAGE_SIZE).max(1);
        let rows: Vec<(i64, String)> = (|| -> rusqlite::Result<Vec<(i64, String)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, payload FROM message WHERE session_id = ?1 AND superseded = 0 AND seq > ?2 ORDER BY seq ASC LIMIT ?3",
            )?;
            let result = stmt
                .query_map(params![self.session_id, seq, lim], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        if rows.is_empty() {
            return SincePage {
                events: vec![],
                next_seq: None,
                has_more: false,
                payload_bytes: 0,
            };
        }
        let payload_bytes: usize = rows.iter().map(|(_, p)| p.len()).sum();
        let events: Vec<NormalizedEvent> = rows
            .iter()
            .filter_map(|(s, p)| self.parse_row(*s, p))
            .collect();
        let last_seq = rows.last().unwrap().0;
        SincePage {
            events,
            next_seq: Some(last_seq),
            has_more: self.exists_after(last_seq),
            payload_bytes,
        }
    }

    fn page_from(&self, from_seq: i64) -> TranscriptPage {
        let rows: Vec<(i64, String)> = (|| -> rusqlite::Result<Vec<(i64, String)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, payload FROM message WHERE session_id = ?1 AND superseded = 0 AND seq >= ?2 ORDER BY seq ASC",
            )?;
            let result = stmt
                .query_map(params![self.session_id, from_seq], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        let payload_bytes: usize = rows.iter().map(|(_, p)| p.len()).sum();
        let events: Vec<NormalizedEvent> = rows
            .iter()
            .filter_map(|(s, p)| self.parse_row(*s, p))
            .collect();
        let turns_before = self.user_turns_before_lossy(from_seq);
        TranscriptPage {
            oldest_seq: (!events.is_empty()).then_some(from_seq),
            has_more: self.exists_before(from_seq),
            turns_before,
            events,
            payload_bytes,
        }
    }

    fn range_asc(&self, start_seq: i64, end_seq: i64) -> (Vec<NormalizedEvent>, usize) {
        let rows: Vec<(i64, String)> = (|| -> rusqlite::Result<Vec<(i64, String)>> {
            let mut stmt = self.conn.prepare(
                "SELECT seq, payload FROM message WHERE session_id = ?1 AND superseded = 0 AND seq >= ?2 AND seq < ?3 ORDER BY seq ASC",
            )?;
            let result = stmt
                .query_map(params![self.session_id, start_seq, end_seq], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(result)
        })()
        .unwrap_or_default();
        let payload_bytes: usize = rows.iter().map(|(_, p)| p.len()).sum();
        let events = rows
            .iter()
            .filter_map(|(s, p)| self.parse_row(*s, p))
            .collect();
        (events, payload_bytes)
    }

    fn turn_first_seq(&self, turn_id: &str) -> i64 {
        self.conn
            .query_row(
                "SELECT MIN(seq) AS firstSeq FROM message WHERE session_id = ?1 AND turn_id = ?2 AND superseded = 0",
                params![self.session_id, turn_id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .ok()
            .flatten()
            .unwrap_or(0)
    }

    pub(crate) fn exists_before(&self, seq: i64) -> bool {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM message WHERE session_id = ?1 AND superseded = 0 AND seq < ?2)",
                params![self.session_id, seq],
                |r| r.get::<_, i64>(0),
            )
            .map(|e| e == 1)
            .unwrap_or(false)
    }

    pub(crate) fn exists_after(&self, seq: i64) -> bool {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM message WHERE session_id = ?1 AND superseded = 0 AND seq > ?2)",
                params![self.session_id, seq],
                |r| r.get::<_, i64>(0),
            )
            .map(|e| e == 1)
            .unwrap_or(false)
    }

    /// Parse a stored payload; synthesize `logSeq` for legacy rows (N3).
    /// Returns `None` for a malformed row (skipped, matching the TS reader).
    pub(crate) fn parse_row(&self, seq: i64, payload: &str) -> Option<NormalizedEvent> {
        let mut ev = serde_json::from_str::<NormalizedEvent>(payload).ok()?;
        if ev.log_seq.is_none() {
            ev.log_seq = Some(seq);
        }
        Some(ev)
    }

    /// The connection's `busy_timeout` in ms (test seam).
    #[doc(hidden)]
    pub fn busy_timeout_ms_for_test(&self) -> i64 {
        self.conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap_or(0)
    }

    /// Release the underlying handle.
    pub fn close(self) {
        self.conn.close().ok();
    }
}

/// Forget that a data dir's db was migrated, as in a fresh process (test seam).
#[doc(hidden)]
pub fn forget_migrated_for_test(data_dir: &Path) {
    migrated()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&transcript_db_path(data_dir));
}

/// Standard per-session DB path beside the legacy transcript.
pub fn transcript_db_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("messages.db")
}

/// Open (create) the SQLite store for a session's data dir, migrating any
/// legacy `messages.jsonl` on first open.
///
/// Fallible on purpose: an open can fail for reasons outside our control (a
/// `disk I/O error` while the session's directory is being deleted, a full
/// disk). This used to `.expect()`, and because it runs on the `chat:open`
/// path that one panic poisoned the shared `JsonAgentRegistry` (debug) or
/// aborted the daemon (`panic = "abort"`, release) — Rich Chat died for every
/// session. Callers must surface or degrade, never unwrap in production.
///
/// # Errors
/// Any SQLite error opening, migrating or backfilling the per-session DB.
pub fn open_transcript_store(
    data_dir: &Path,
    session_id: &str,
) -> rusqlite::Result<TranscriptStore> {
    open_transcript_store_with_budget(data_dir, session_id, crate::store_budget::global())
}

/// [`open_transcript_store`] against an explicit budget (test seam).
///
/// # Errors
/// As [`open_transcript_store`].
#[doc(hidden)]
pub fn open_transcript_store_with_budget(
    data_dir: &Path,
    session_id: &str,
    budget: &std::sync::Arc<crate::store_budget::StoreBudget>,
) -> rusqlite::Result<TranscriptStore> {
    let db_path = transcript_db_path(data_dir);
    let jsonl_path = data_dir.join("messages.jsonl");
    // Acquired before the connection opens, so a failed open frees it again.
    let permit = budget.acquire();
    TranscriptStore::new(&db_path, session_id, Some(&jsonl_path), permit)
}
