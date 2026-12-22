//! Byte-bounded transcript page readers (`tail`, `page_before`, `since`) and the
//! row scans `page_around` shares with them.
//!
//! Pages may start and end inside a turn; a page is always a contiguous seq
//! range of live rows. `B` is [`WINDOW_BYTE_BUDGET`], counted in UTF-8 bytes of
//! the stored payloads.

use rusqlite::{params, OptionalExtension};
use vst_types::NormalizedEvent;

use crate::transcript::{SincePage, TranscriptPage, TranscriptStore};
use crate::transcript_cut::{choose_cut_start, CutRow};
use crate::transcript_window::WINDOW_BYTE_BUDGET;

/// Rows `tail` serves when it can't size or cut a page.
const TAIL_FALLBACK_ROWS: i64 = 20;

/// Result of a reverse scan over `[floor, end)`.
pub(crate) struct Fit {
    /// Oldest seq whose suffix fits `max`.
    pub full: i64,
    /// Oldest seq whose suffix fits `half`.
    pub half: i64,
    /// Every row down to `floor` fits `max`.
    pub reached_floor: bool,
}

/// One stored row; `event` is `None` for a malformed payload.
pub(crate) struct Row {
    pub seq: i64,
    pub bytes: usize,
    pub event: Option<NormalizedEvent>,
}

/// The parsed events of `rows` and the sum of their stored payload bytes.
pub(crate) fn split_rows(rows: Vec<Row>) -> (Vec<NormalizedEvent>, usize) {
    let bytes = rows.iter().map(|r| r.bytes).sum();
    (rows.into_iter().filter_map(|r| r.event).collect(), bytes)
}

fn empty_page() -> TranscriptPage {
    TranscriptPage {
        events: vec![],
        oldest_seq: None,
        has_more: false,
        turns_before: 0,
        payload_bytes: 0,
    }
}

impl TranscriptStore {
    /// Walk rows newest first from `end` (exclusive) down to `floor`, stopping at
    /// the first row that pushes the sum over `max`. The newest row always
    /// "fits", so the result is `None` only for an empty range.
    pub(crate) fn scan_back(
        &self,
        floor: i64,
        end: i64,
        max: usize,
        half: usize,
    ) -> rusqlite::Result<Option<Fit>> {
        let mut stmt = self.conn.prepare(
            "SELECT seq, LENGTH(CAST(payload AS BLOB)) FROM message
             WHERE session_id = ?1 AND superseded = 0 AND seq >= ?2 AND seq < ?3
             ORDER BY seq DESC",
        )?;
        let mut rows = stmt.query(params![self.session_id, floor, end])?;
        let mut fit: Option<Fit> = None;
        let mut sum = 0usize;
        while let Some(row) = rows.next()? {
            let seq: i64 = row.get(0)?;
            let bytes = usize::try_from(row.get::<_, i64>(1)?).unwrap_or(0);
            sum = sum.saturating_add(bytes);
            match fit.as_mut() {
                None => {
                    fit = Some(Fit {
                        full: seq,
                        half: seq,
                        reached_floor: true,
                    });
                }
                Some(f) if sum > max => {
                    f.reached_floor = false;
                    break;
                }
                Some(f) => {
                    f.full = seq;
                    if sum <= half {
                        f.half = seq;
                    }
                }
            }
        }
        Ok(fit)
    }

    /// Live rows of `[from, end)` ascending, stopping before the row that pushes
    /// the sum over `max`. `take_first` keeps the first row whatever its size.
    pub(crate) fn rows_asc(
        &self,
        from: i64,
        end: i64,
        max: usize,
        take_first: bool,
        limit: Option<i64>,
    ) -> rusqlite::Result<Vec<Row>> {
        let mut stmt = self.conn.prepare(
            "SELECT seq, payload FROM message
             WHERE session_id = ?1 AND superseded = 0 AND seq >= ?2 AND seq < ?3
             ORDER BY seq ASC LIMIT ?4",
        )?;
        // A negative LIMIT means no limit in SQLite.
        let limit = limit.map_or(-1, |l| l.max(1));
        let mut rows = stmt.query(params![self.session_id, from, end, limit])?;
        let mut out: Vec<Row> = Vec::new();
        let mut sum = 0usize;
        while let Some(row) = rows.next()? {
            let seq: i64 = row.get(0)?;
            let payload: String = row.get(1)?;
            sum = sum.saturating_add(payload.len());
            if sum > max && !(take_first && out.is_empty()) {
                break;
            }
            out.push(Row {
                seq,
                bytes: payload.len(),
                event: self.parse_row(seq, &payload),
            });
        }
        Ok(out)
    }

    /// The index in `rows` (ascending from `F`, ending at the page end) where a
    /// cut page starts; `half_seq` is the seq of `H`.
    pub(crate) fn choose_in(&self, rows: &[Row], half_seq: i64) -> rusqlite::Result<usize> {
        let Some(first) = rows.first() else {
            return Ok(0);
        };
        // The one content row before `F`: it decides whether `F` starts a text run.
        let context: Option<(i64, String)> = self
            .conn
            .query_row(
                "SELECT seq, payload FROM message
                 WHERE session_id = ?1 AND superseded = 0 AND seq < ?2
                   AND kind IN ('user','text','thinking','tool_use','tool_result','error','session_break')
                 ORDER BY seq DESC LIMIT 1",
                params![self.session_id, first.seq],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let to_cut = |ev: Option<&NormalizedEvent>| ev.map_or_else(CutRow::opaque, CutRow::from);
        let context = context.map(|(seq, payload)| to_cut(self.parse_row(seq, &payload).as_ref()));
        let f = usize::from(context.is_some());
        let cut_rows: Vec<CutRow> = context
            .into_iter()
            .chain(rows.iter().map(|r| to_cut(r.event.as_ref())))
            .collect();
        let h = f + rows
            .partition_point(|r| r.seq < half_seq)
            .min(rows.len() - 1);
        Ok(choose_cut_start(&cut_rows, f, h) - f)
    }

    /// Assemble a page from the rows starting at `start`.
    fn page_of(&self, start: i64, rows: Vec<Row>) -> TranscriptPage {
        let (events, payload_bytes) = split_rows(rows);
        TranscriptPage {
            events,
            oldest_seq: Some(start),
            has_more: self.exists_before(start),
            turns_before: self.user_turns_before_lossy(start),
            payload_bytes,
        }
    }

    /// Rows of `[from, end)`, unbudgeted; a read error is logged and reads empty.
    fn rows_all(&self, from: i64, end: i64) -> Vec<Row> {
        self.rows_asc(from, end, usize::MAX, true, None)
            .unwrap_or_else(|e| {
                tracing::warn!(session_id = %self.session_id, "transcript page read failed: {e}");
                Vec::new()
            })
    }

    fn page_from(&self, from_seq: i64) -> TranscriptPage {
        let rows = self.rows_all(from_seq, i64::MAX);
        let mut page = self.page_of(from_seq, rows);
        if page.events.is_empty() {
            page.oldest_seq = None;
        }
        page
    }

    /// The last `n_turns` turns within `max_bytes`, plus a cursor.
    ///
    /// Older turns are included whole while they fit. When the newest turn alone
    /// exceeds `max_bytes`, the page starts inside it (see
    /// [`crate::transcript_cut::choose_cut_start`]); a single row larger than the
    /// budget is returned alone. `usize::MAX` never cuts.
    ///
    /// Only rows up to the budget are sized, newest first, so a giant turn is
    /// never read whole.
    #[must_use]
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
        // `starts` is newest first.
        let Some(&oldest) = starts.last() else {
            return empty_page();
        };
        if max_bytes == usize::MAX {
            return self.page_from(oldest);
        }
        // The byte budget is hard: when it can't be computed, serve the newest few
        // rows (bounded by row count) instead of a whole turn of unknown size.
        let fit = match self.scan_back(oldest, i64::MAX, max_bytes, max_bytes / 2) {
            Ok(Some(fit)) => fit,
            Ok(None) => return empty_page(),
            Err(e) => {
                tracing::warn!(session_id = %self.session_id, "transcript tail sizing failed: {e}");
                return self.page_before(i64::MAX, TAIL_FALLBACK_ROWS);
            }
        };
        // Turn `i` owns `[starts[i], starts[i - 1])`, so it and every newer turn
        // fit exactly when `starts[i] >= fit.full`.
        if let Some(&start) = starts.iter().rev().find(|&&s| s >= fit.full) {
            return self.page_from(start);
        }
        let cut = (|| -> rusqlite::Result<TranscriptPage> {
            let mut rows = self.rows_asc(fit.full, i64::MAX, usize::MAX, true, None)?;
            let index = self.choose_in(&rows, fit.half)?;
            let rows = rows.split_off(index);
            let start = rows.first().map_or(fit.full, |r| r.seq);
            Ok(self.page_of(start, rows))
        })();
        cut.unwrap_or_else(|e| {
            tracing::warn!(session_id = %self.session_id, "transcript tail cut failed: {e}");
            self.page_before(i64::MAX, TAIL_FALLBACK_ROWS)
        })
    }

    /// Keyset page of at least `limit` rows (when they exist) strictly before
    /// `seq`. It extends back to the start of the oldest row's turn while that
    /// fits the byte budget, and otherwise starts inside the turn.
    #[must_use]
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
        let Some((limit_seq, limit_turn)) = rows.last() else {
            return empty_page();
        };
        let limit_seq = *limit_seq;
        let turn_start = match limit_turn {
            Some(t) => self.turn_first_seq(t),
            None => limit_seq,
        };
        let bounded = (|| -> rusqlite::Result<TranscriptPage> {
            let budget = WINDOW_BYTE_BUDGET;
            let fit = self.scan_back(turn_start, seq, budget, budget / 2)?;
            let page = match fit {
                Some(fit) if !fit.reached_floor => {
                    let from = limit_seq.min(fit.full);
                    let mut rows = self.rows_asc(from, seq, usize::MAX, true, None)?;
                    let index = self.choose_in(&rows, limit_seq.min(fit.half))?;
                    let rows = rows.split_off(index);
                    let start = rows.first().map_or(from, |r| r.seq);
                    self.page_of(start, rows)
                }
                _ => self.page_of(turn_start, self.rows_all(turn_start, seq)),
            };
            Ok(page)
        })();
        bounded.unwrap_or_else(|e| {
            tracing::warn!(session_id = %self.session_id, "transcript page_before failed: {e}");
            self.page_of(limit_seq, self.rows_all(limit_seq, seq))
        })
    }

    /// Forward page of events strictly newer than `seq`, up to the byte budget
    /// (always at least one row) and, when given, `limit` rows.
    #[must_use]
    pub fn since(&self, seq: i64, limit: Option<i64>) -> SincePage {
        let rows = self
            .rows_asc(
                seq.saturating_add(1),
                i64::MAX,
                WINDOW_BYTE_BUDGET,
                true,
                limit,
            )
            .unwrap_or_else(|e| {
                tracing::warn!(session_id = %self.session_id, "transcript since failed: {e}");
                Vec::new()
            });
        let Some(last_seq) = rows.last().map(|r| r.seq) else {
            return SincePage {
                events: vec![],
                next_seq: None,
                has_more: false,
                payload_bytes: 0,
            };
        };
        let (events, payload_bytes) = split_rows(rows);
        SincePage {
            events,
            next_seq: Some(last_seq),
            has_more: self.exists_after(last_seq),
            payload_bytes,
        }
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
}
