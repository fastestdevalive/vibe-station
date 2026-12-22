use rusqlite::params;
use vst_types::NormalizedEvent;

use crate::transcript::TranscriptStore;
use crate::transcript_pages::split_rows;

pub const WINDOW_TURNS: i64 = 15;
pub const WINDOW_BYTE_BUDGET: usize = 300 * 1024;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AroundPage {
    pub events: Vec<NormalizedEvent>,
    pub oldest_seq: Option<i64>,
    pub has_more: bool,
    pub turns_before: i64,
}

/// SQL expression for a row's turn identity: its `turn_id`, or the row itself for
/// legacy rows written without one (so those never merge into one giant turn).
pub(crate) const TURN_KEY_SQL: &str = "COALESCE(turn_id, 'seq:' || seq)";

/// SQL predicate selecting the rows that can open a window turn: rows of a
/// `turn_id` turn, and `user` rows without one. Any other row without a
/// `turn_id` (status, message_generated, task_signal, a legacy reply) belongs to
/// the turn before it, so it neither shrinks a window nor starts one mid-turn.
const TURN_START_ROWS_SQL: &str = "superseded = 0 AND (turn_id IS NOT NULL OR kind = 'user')";

/// SQL predicate selecting the rows that make up user turns: live, non-silent
/// `user` rows. `json_valid` guards `json_extract` against a malformed payload.
pub(crate) const USER_TURN_ROWS_SQL: &str = "superseded = 0
       AND kind = 'user'
       AND json_valid(payload)
       AND COALESCE(json_extract(payload, '$.silent'), 0) = 0";

impl TranscriptStore {
    /// Distinct top-level user turns strictly after `seq` (`SessionPlan.turns_since_plan`):
    /// one primary-key range count; silent and nested (`parentToolUseId`) rows never count.
    pub fn top_level_user_turns_after(&self, seq: i64) -> rusqlite::Result<i64> {
        self.conn.query_row(
            &format!(
                "SELECT COUNT(DISTINCT {TURN_KEY_SQL}) FROM message
                 WHERE session_id = ?1 AND seq > ?2 AND {USER_TURN_ROWS_SQL}
                   AND json_extract(payload, '$.parentToolUseId') IS NULL"
            ),
            params![self.session_id, seq],
            |r| r.get(0),
        )
    }

    /// Number of distinct user turns strictly before `seq`.
    pub fn user_turns_before(&self, seq: i64) -> rusqlite::Result<i64> {
        self.conn.query_row(
            &format!(
                "SELECT COUNT(DISTINCT {TURN_KEY_SQL}) FROM message
                 WHERE session_id = ?1 AND seq < ?2 AND {USER_TURN_ROWS_SQL}"
            ),
            params![self.session_id, seq],
            |r| r.get(0),
        )
    }

    /// [`Self::user_turns_before`] for page readers with no error channel: a
    /// failure is logged and reads as 0.
    pub(crate) fn user_turns_before_lossy(&self, seq: i64) -> i64 {
        self.user_turns_before(seq).unwrap_or_else(|e| {
            tracing::warn!(session_id = %self.session_id, seq, "user_turns_before failed: {e}");
            0
        })
    }

    /// Number of distinct user turns in the session.
    pub(crate) fn user_turn_count(&self) -> rusqlite::Result<i64> {
        self.user_turns_before(i64::MAX)
    }

    /// First seq of every user turn, ascending. A hit at `seq` is in user turn
    /// `starts.partition_point(|&s| s <= seq)` (1-based; 0 = before the first).
    pub(crate) fn user_turn_starts(&self) -> rusqlite::Result<Vec<i64>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT MIN(seq) AS first_seq FROM message
             WHERE session_id = ?1 AND {USER_TURN_ROWS_SQL}
             GROUP BY {TURN_KEY_SQL} ORDER BY first_seq ASC"
        ))?;
        let result = stmt
            .query_map(params![self.session_id], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(result)
    }

    /// First seq of every window turn, ascending: each `turn_id` turn and each
    /// `user` row without one, plus the first live row when it precedes them
    /// (leading rows that no turn owns form one turn of their own).
    pub(crate) fn turn_starts(&self) -> rusqlite::Result<Vec<i64>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT first_seq FROM (
               SELECT MIN(seq) AS first_seq FROM message
               WHERE session_id = ?1 AND {TURN_START_ROWS_SQL}
               GROUP BY {TURN_KEY_SQL}
               UNION
               SELECT MIN(seq) FROM message WHERE session_id = ?1 AND superseded = 0
             ) WHERE first_seq IS NOT NULL ORDER BY first_seq ASC"
        ))?;
        let result = stmt
            .query_map(params![self.session_id], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(result)
    }

    /// Window around `around_seq` within `max_bytes`.
    ///
    /// When the turn containing `around_seq` fits, the window is turn-aligned:
    /// that turn plus neighbouring turns. Otherwise it is only a part of that
    /// turn which contains `around_seq` (and starts at the turn start when that
    /// is within half the budget).
    pub fn page_around(
        &self,
        around_seq: i64,
        n_turns: i64,
        max_bytes: usize,
    ) -> rusqlite::Result<AroundPage> {
        let n = (n_turns.max(1)) as usize;

        let starts = self.turn_starts()?;
        if starts.is_empty() {
            return Ok(AroundPage::default());
        }

        // Find which turn contains around_seq
        let center_idx = starts
            .partition_point(|&s| s <= around_seq)
            .saturating_sub(1);

        let Some(center_size) = self.turn_size(&starts, center_idx, max_bytes)? else {
            return self.page_within_turn(&starts, center_idx, around_seq, max_bytes);
        };

        let (from_seq, to_seq) = pick_window(
            starts.len(),
            center_idx,
            center_size,
            n,
            max_bytes,
            |i, cap| self.turn_size(&starts, i, cap),
        )
        .map(|(oldest, newest)| turn_range_bounds(&starts, oldest, newest))?;

        let (events, _) = split_rows(self.rows_asc(from_seq, to_seq, usize::MAX, true, None)?);

        let oldest_seq = events.first().and_then(|e| e.log_seq).or(Some(from_seq));
        self.around_page(events, oldest_seq, from_seq)
    }

    /// The part of an over-budget turn around `around_seq`: cut back to half the
    /// budget, then filled forward to the budget or the turn end.
    fn page_within_turn(
        &self,
        starts: &[i64],
        center_idx: usize,
        around_seq: i64,
        max_bytes: usize,
    ) -> rusqlite::Result<AroundPage> {
        let (turn_start, turn_end) = turn_range_bounds(starts, center_idx, center_idx);
        // A stale jump can point before the first live row.
        let seq = around_seq.max(turn_start);
        let through = seq.saturating_add(1);
        let Some(fit) = self.scan_back(turn_start, through, max_bytes / 2, max_bytes / 4)? else {
            return Ok(AroundPage::default());
        };

        let from = if fit.reached_floor {
            turn_start
        } else {
            fit.full
        };
        let mut rows = self.rows_asc(from, through, usize::MAX, true, None)?;
        if !fit.reached_floor {
            let index = self.choose_in(&rows, fit.half)?;
            rows = rows.split_off(index);
        }
        let start = rows.first().map_or(from, |r| r.seq);

        let used: usize = rows.iter().map(|r| r.bytes).sum();
        rows.extend(self.rows_asc(
            through,
            turn_end,
            max_bytes.saturating_sub(used),
            false,
            None,
        )?);

        let (events, _) = split_rows(rows);
        self.around_page(events, Some(start), start)
    }

    fn around_page(
        &self,
        events: Vec<NormalizedEvent>,
        oldest_seq: Option<i64>,
        from_seq: i64,
    ) -> rusqlite::Result<AroundPage> {
        Ok(AroundPage {
            events,
            oldest_seq,
            has_more: self.exists_before(from_seq),
            turns_before: self.user_turns_before(from_seq)?,
        })
    }

    /// Payload bytes of turn `idx`, or `None` as soon as they exceed `cap`, so a
    /// giant turn is never sized whole.
    fn turn_size(&self, starts: &[i64], idx: usize, cap: usize) -> rusqlite::Result<Option<usize>> {
        let (from, to) = turn_range_bounds(starts, idx, idx);
        let mut stmt = self.conn.prepare_cached(
            "SELECT LENGTH(CAST(payload AS BLOB)) FROM message
             WHERE session_id = ?1 AND superseded = 0 AND seq >= ?2 AND seq < ?3",
        )?;
        let mut rows = stmt.query(params![self.session_id, from, to])?;
        let mut sum = 0usize;
        while let Some(row) = rows.next()? {
            sum = sum.saturating_add(usize::try_from(row.get::<_, i64>(0)?).unwrap_or(0));
            if sum > cap {
                return Ok(None);
            }
        }
        Ok(Some(sum))
    }
}

fn turn_range_bounds(starts: &[i64], from_idx: usize, to_idx: usize) -> (i64, i64) {
    let from_seq = starts[from_idx];
    let to_seq = if to_idx + 1 < starts.len() {
        starts[to_idx + 1]
    } else {
        i64::MAX
    };
    (from_seq, to_seq)
}

/// Select the oldest and newest turn index of the window around `center_idx`,
/// by turn count and byte budget. `turn_size(idx, cap)` is `None` when the turn
/// is larger than `cap`.
fn pick_window(
    turns: usize,
    center_idx: usize,
    center_size: usize,
    n: usize,
    max_bytes: usize,
    turn_size: impl Fn(usize, usize) -> rusqlite::Result<Option<usize>>,
) -> rusqlite::Result<(usize, usize)> {
    let mut acc_bytes = center_size;
    let mut oldest = center_idx;
    let mut newest = center_idx;

    let mut older_wanted = (n - 1) / 2;
    let mut newer_wanted = n - 1 - older_wanted;

    let mut can_add_older = true;
    let mut can_add_newer = true;

    while (can_add_older && older_wanted > 0) || (can_add_newer && newer_wanted > 0) {
        if can_add_older && older_wanted > 0 {
            if oldest > 0 {
                match turn_size(oldest - 1, max_bytes - acc_bytes)? {
                    Some(size) => {
                        acc_bytes += size;
                        oldest -= 1;
                        older_wanted -= 1;
                    }
                    None => can_add_older = false,
                }
            } else {
                can_add_older = false;
                newer_wanted += older_wanted;
                older_wanted = 0;
            }
        }

        if can_add_newer && newer_wanted > 0 {
            if newest + 1 < turns {
                match turn_size(newest + 1, max_bytes - acc_bytes)? {
                    Some(size) => {
                        acc_bytes += size;
                        newest += 1;
                        newer_wanted -= 1;
                    }
                    None => can_add_newer = false,
                }
            } else {
                can_add_newer = false;
            }
        }
    }

    Ok((oldest, newest))
}
