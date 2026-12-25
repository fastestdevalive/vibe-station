//! Hiding and bringing back rows for Revert and Undo, and the chat's origin.
//!
//! A reverted row is never deleted. It is `superseded` like any hidden row, and
//! `revert_id` says which Revert hid it, so Undo brings back exactly those and
//! leaves rows that were hidden before alone. Undo in turn hides everything
//! written since the Revert (its card and any automatic turn) under
//! `undo-<revert id>`.
//!
//! `chat_origin` has at most one row: how a forked or reverted chat must be
//! continued. No row means an ordinary chat.

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use vst_types::NormalizedEvent;

use crate::transcript::{insert_message, NativeWatermark, TranscriptStore};

/// How a chat that was forked or reverted must be continued.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatOrigin {
    /// A failed load is an error, never a silent new chat.
    pub must_load: bool,
    /// Exported history the next message points the agent at.
    pub history_path: Option<String>,
}

/// Hides the live rows at or after `seq` under `revert_id`; returns their turn ids.
fn hide_rows(
    txn: &Transaction<'_>,
    sid: &str,
    seq: i64,
    revert_id: &str,
) -> rusqlite::Result<Vec<String>> {
    let turns = txn
        .prepare(
            "SELECT DISTINCT turn_id FROM message
             WHERE session_id = ?1 AND seq >= ?2 AND superseded = 0 AND turn_id IS NOT NULL",
        )?
        .query_map(params![sid, seq], |r| r.get(0))?
        .collect::<Result<Vec<String>, _>>()?;
    txn.execute(
        "UPDATE message SET superseded = 1, revert_id = ?3
         WHERE session_id = ?1 AND seq >= ?2 AND superseded = 0",
        params![sid, seq, revert_id],
    )?;
    Ok(turns)
}

fn unhide_rows(txn: &Transaction<'_>, sid: &str, revert_id: &str) -> rusqlite::Result<()> {
    txn.execute(
        "UPDATE message SET superseded = 0, revert_id = NULL
         WHERE session_id = ?1 AND revert_id = ?2",
        params![sid, revert_id],
    )?;
    Ok(())
}

/// Seq of the live card row of `revert_id`.
fn card_seq(
    conn: &rusqlite::Connection,
    sid: &str,
    revert_id: &str,
) -> rusqlite::Result<Option<i64>> {
    conn.query_row(
        "SELECT seq FROM message
         WHERE session_id = ?1 AND superseded = 0 AND kind = 'revert'
           AND json_extract(payload, '$.revertCard.revertId') = ?2",
        params![sid, revert_id],
        |r| r.get(0),
    )
    .optional()
}

fn write_origin(
    conn: &rusqlite::Connection,
    sid: &str,
    origin: Option<&ChatOrigin>,
) -> rusqlite::Result<()> {
    match origin {
        Some(o) => conn.execute(
            "INSERT OR REPLACE INTO chat_origin (session_id, must_load, history_path)
             VALUES (?1, ?2, ?3)",
            params![sid, o.must_load, o.history_path],
        ),
        None => conn.execute("DELETE FROM chat_origin WHERE session_id = ?1", [sid]),
    }?;
    Ok(())
}

impl TranscriptStore {
    /// Hides every row at or after `seq` under `revert_id`; returns the turn
    /// ids that lost rows.
    ///
    /// # Errors
    /// Any SQLite error; nothing is changed then.
    pub fn hide_from(&mut self, seq: i64, revert_id: &str) -> rusqlite::Result<Vec<String>> {
        let txn = self.conn.transaction()?;
        let turns = hide_rows(&txn, &self.session_id, seq, revert_id)?;
        crate::turn_outline::invalidate(&txn, &mut self.outline, &self.session_id)?;
        txn.commit()?;
        self.search.reset_open_run();
        Ok(turns)
    }

    /// Brings back the rows hidden under `revert_id`.
    ///
    /// # Errors
    /// Any SQLite error; nothing is changed then.
    pub fn unhide(&mut self, revert_id: &str) -> rusqlite::Result<()> {
        let txn = self.conn.transaction()?;
        unhide_rows(&txn, &self.session_id, revert_id)?;
        crate::turn_outline::invalidate(&txn, &mut self.outline, &self.session_id)?;
        // A search rebuild that ran while they were hidden left them out.
        self.search.mark_stale(&txn, &self.session_id);
        txn.commit()?;
        self.search.reset_open_run();
        Ok(())
    }

    /// The commit point of a Revert, in one transaction: hide the rows from
    /// `from_seq`, append the card row, set the chat's origin and forget the
    /// native import position. Returns the turn ids that lost rows.
    ///
    /// # Errors
    /// Any SQLite error; nothing is changed then.
    pub fn commit_revert(
        &mut self,
        from_seq: i64,
        revert_id: &str,
        card: &mut NormalizedEvent,
        origin: Option<&ChatOrigin>,
    ) -> rusqlite::Result<Vec<String>> {
        let seq = self.next_seq;
        card.log_seq = Some(seq);
        let payload = serde_json::to_string(card).unwrap_or_default();
        let sid = &self.session_id;
        let committed = (|| {
            let txn = self.conn.transaction()?;
            let turns = hide_rows(&txn, sid, from_seq, revert_id)?;
            crate::turn_outline::invalidate(&txn, &mut self.outline, sid)?;
            insert_message(
                &txn,
                &mut self.search,
                &mut self.outline,
                sid,
                seq,
                card,
                &payload,
            )?;
            write_origin(&txn, sid, origin)?;
            txn.execute("DELETE FROM native_watermark WHERE session_id = ?1", [sid])?;
            txn.commit()?;
            Ok(turns)
        })();
        self.search.reset_open_run();
        match committed {
            Ok(turns) => {
                self.next_seq = seq + 1;
                Ok(turns)
            }
            Err(e) => {
                self.outline.reset();
                card.log_seq = None;
                Err(e)
            }
        }
    }

    /// The commit point of an Undo, in one transaction: hide the rows from the
    /// card on, bring back the reverted rows and restore the chat's origin and
    /// import position. Returns the turn ids that lost rows.
    ///
    /// # Errors
    /// Any SQLite error, or `QueryReturnedNoRows` when the card is not live;
    /// nothing is changed then.
    pub fn commit_undo(
        &mut self,
        revert_id: &str,
        origin: Option<&ChatOrigin>,
        watermark: Option<&NativeWatermark>,
    ) -> rusqlite::Result<Vec<String>> {
        let txn = self.conn.transaction()?;
        let sid = &self.session_id;
        let Some(from_seq) = card_seq(&txn, sid, revert_id)? else {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        };
        let turns = hide_rows(&txn, sid, from_seq, &format!("undo-{revert_id}"))?;
        unhide_rows(&txn, sid, revert_id)?;
        crate::turn_outline::invalidate(&txn, &mut self.outline, sid)?;
        self.search.mark_stale(&txn, sid);
        write_origin(&txn, sid, origin)?;
        txn.execute("DELETE FROM native_watermark WHERE session_id = ?1", [sid])?;
        if let Some(w) = watermark {
            txn.execute(
                "INSERT INTO native_watermark (session_id, cli, cursor) VALUES (?1, ?2, ?3)",
                params![sid, w.cli, w.cursor],
            )?;
        }
        txn.commit()?;
        self.search.reset_open_run();
        Ok(turns)
    }

    /// Whether the Revert `revert_id` reached its commit point and was not undone.
    ///
    /// # Errors
    /// Any SQLite error: "could not look" is not "no".
    pub fn revert_card_live(&self, revert_id: &str) -> rusqlite::Result<bool> {
        Ok(card_seq(&self.conn, &self.session_id, revert_id)?.is_some())
    }

    /// `None` = an ordinary chat.
    pub fn chat_origin(&self) -> Option<ChatOrigin> {
        self.conn
            .query_row(
                "SELECT must_load, history_path FROM chat_origin WHERE session_id = ?1",
                [&self.session_id],
                |r| {
                    Ok(ChatOrigin {
                        must_load: r.get(0)?,
                        history_path: r.get(1)?,
                    })
                },
            )
            .ok()
    }

    /// Sets or (`None`) clears the chat's origin.
    ///
    /// # Errors
    /// Any SQLite error.
    pub fn set_chat_origin(&mut self, origin: Option<&ChatOrigin>) -> rusqlite::Result<()> {
        write_origin(&self.conn, &self.session_id, origin)
    }
}
