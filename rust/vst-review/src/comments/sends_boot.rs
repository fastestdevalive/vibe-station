//! Boot: settle every send a previous daemon left `sending` (`docs/COMMENTS.md`,
//! "Sending"; first match wins), repair dead attachments and sweep old pictures. Runs after
//! the schedule poller's `recover_orphans` and before it fires.

use std::sync::Arc;

use vst_store::comment_sends::SendingSend;
use vst_types::AsyncResult;
use vst_types::CommentSends;

use crate::comments::attach::all_receivable;
use crate::comments::handle::ReviewHandle;

/// `(session_id, send_id)` -> the turn id of the session's live `user` row whose
/// `comments.sendId` is `send_id` (`None` = no such row or session).
pub type SentTurnReader = Arc<dyn Fn(&str, &str) -> AsyncResult<Option<String>> + Send + Sync>;

/// What a boot settle did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SendBootReport {
    pub finished: u32,
    pub kept: u32,
    pub cancelled: u32,
    pub detached: u32,
}

enum Verdict {
    Finish {
        session: String,
        turn: Option<String>,
    },
    /// A scheduled row still owns it; its session is the receiver.
    Keep {
        session: String,
    },
    Cancel,
}

impl ReviewHandle {
    async fn verdict(&self, send: &SendingSend, sent_turn: &SentTurnReader) -> Option<Verdict> {
        if let Some(session) = &send.sent_to {
            if let Some(turn) = sent_turn(session, &send.send_id).await {
                return Some(Verdict::Finish {
                    session: session.clone(),
                    turn: Some(turn),
                });
            }
        }
        let row = match self.0.store.get_scheduled_message(&send.send_id).await {
            Ok(row) => row,
            Err(e) => {
                // Unknown is not "no row": leave the send for the next boot.
                tracing::warn!("[vst] comment boot: row read failed: {e}");
                return None;
            }
        };
        let Some(row) = row else {
            return Some(Verdict::Cancel);
        };
        let immediate = row.origin.as_deref() == Some("immediate");
        let terminal = immediate || row.channel.as_deref() == Some("tmux");
        // A failed row of a session a reset archived is never retried.
        let archived = row.status == "failed"
            && self
                .0
                .store
                .find_session(&row.session_id)
                .await
                .is_some_and(|(_, s)| s.archived_at.is_some());
        Some(match row.status.as_str() {
            "failed" if archived => Verdict::Cancel,
            "sent" if terminal => Verdict::Finish {
                session: row.session_id,
                turn: None,
            },
            "pending" | "failed" if !immediate => Verdict::Keep {
                session: row.session_id,
            },
            _ => Verdict::Cancel,
        })
    }

    /// See the module docs.
    pub async fn settle_sends_at_boot(&self, sent_turn: SentTurnReader) -> SendBootReport {
        let mut report = SendBootReport::default();
        let sends = match self.0.store.sending_comment_sends(None).await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("[vst] comment boot: listing sends failed: {e}");
                return report;
            }
        };
        for send in sends {
            match self.verdict(&send, &sent_turn).await {
                Some(Verdict::Finish { session, turn }) => {
                    if self
                        .finish_send(&send.send_id, &session, turn.as_deref())
                        .await
                        .is_ok()
                    {
                        report.finished += 1;
                    }
                }
                Some(Verdict::Keep { session }) => {
                    if send.sent_to.as_deref() != Some(session.as_str()) {
                        self.move_send(&send.send_id, &session).await;
                    }
                    report.kept += 1;
                }
                Some(Verdict::Cancel) => {
                    if self.cancel_send(&send.send_id).await.is_ok() {
                        report.cancelled += 1;
                    }
                }
                None => {}
            }
        }
        let projects = self.0.store.get_all_projects().await;
        // No projects at all can be a failed manifest migration: touch nothing.
        if !projects.is_empty() {
            match self
                .0
                .store
                .detach_unreceivable_comments(all_receivable(&projects))
                .await
            {
                Ok(changed) => {
                    report.detached = u32::try_from(changed.len()).unwrap_or(u32::MAX);
                    self.push_threads(&changed);
                }
                Err(e) => tracing::warn!("[vst] comment boot: detach failed: {e}"),
            }
        }
        self.sweep_comment_pictures().await;
        tracing::info!(
            finished = report.finished,
            kept = report.kept,
            cancelled = report.cancelled,
            detached = report.detached,
            "[vst] comment boot settle"
        );
        report
    }
}
