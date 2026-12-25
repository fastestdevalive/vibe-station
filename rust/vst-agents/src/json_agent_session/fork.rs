//! Copying this chat up to a message, for Fork (into a new session) and Revert
//! (into itself).
//!
//! [`JsonAgentSession::fork_chat_at`] makes the harness side of the copy. It
//! uses the harness's own fork when it can ([`AgentPlugin::fork_chat`]) and
//! otherwise exports the kept rows to a file the new chat is pointed at. It
//! changes nothing in this session; the caller commits the result
//! ([`JsonAgentSession::copy_rows_up_to`] or
//! [`JsonAgentSession::commit_revert`]).
//!
//! [`AgentPlugin::fork_chat`]: crate::plugin::AgentPlugin::fork_chat

use std::path::{Path, PathBuf};

use vst_store::transcript::open_transcript_store;
use vst_store::transcript_revert::ChatOrigin;
use vst_types::{
    Attachment, CarryOver, ChatIds, ChatMemory, ForkInclude, NormalizedEvent, NormalizedEventKind,
};

use super::JsonAgentSession;
use crate::acp_transport::AcpTransport;
use crate::chat_fork::{ForkError, ForkPoint, ForkRequest, ForkSupport};
use crate::skill_resolution::flatten_skill_text;

/// The session that gets the copy: a new one for Fork, this one for Revert.
#[derive(Clone, Debug)]
pub struct ForkTarget {
    pub session_id: String,
    pub data_dir: PathBuf,
}

/// The copied chat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkOutcome {
    /// Both `None` = a fresh chat.
    pub ids: ChatIds,
    pub origin: Option<ChatOrigin>,
    pub memory: ChatMemory,
    /// The rows before this seq are the copy's history.
    pub cut_seq: i64,
}

/// What the harness has to copy.
#[derive(Debug, PartialEq, Eq)]
enum HarnessCut {
    /// Nothing is kept: a new chat.
    Fresh,
    /// The harness never saw the kept turns (carried over as text).
    Unseen,
    At(ForkPoint),
}

/// A user message that began a turn (a steered or cancelled one did not).
fn starts_turn(ev: &NormalizedEvent) -> bool {
    ev.kind == NormalizedEventKind::User && ev.steered_into.is_none() && ev.cancelled != Some(true)
}

/// The text of a user row the harness received.
fn sent_text(ev: &NormalizedEvent) -> Option<String> {
    (ev.kind == NormalizedEventKind::User && ev.cancelled != Some(true))
        .then(|| flatten_skill_text(ev.text.as_deref().unwrap_or("")))
}

/// Where the copy of the live `rows` ends: before the message of `turn_id`, or
/// after its reply. `None` when no turn of that id began here.
fn cut_point(
    rows: &[NormalizedEvent],
    turn_id: &str,
    include: ForkInclude,
) -> Option<(i64, HarnessCut)> {
    let start = rows
        .iter()
        .position(|e| starts_turn(e) && e.turn_id.as_deref() == Some(turn_id))?;
    let end = match include {
        ForkInclude::Before => start,
        ForkInclude::Through => rows[start + 1..]
            .iter()
            .position(starts_turn)
            .map_or(rows.len(), |i| start + 1 + i),
    };
    let cut_seq = match rows.get(end) {
        Some(first_removed) => first_removed.log_seq?,
        None => rows.last()?.log_seq? + 1,
    };
    if !rows[..end].iter().any(starts_turn) {
        return Some((cut_seq, HarnessCut::Fresh));
    }
    // After a hand-over as text, the harness chat starts at the break.
    let seen_from = rows
        .iter()
        .rposition(|e| {
            e.kind == NormalizedEventKind::SessionBreak && e.carry_over != Some(CarryOver::Native)
        })
        .map_or(0, |i| i + 1);
    let seen = rows.get(seen_from..end).unwrap_or_default();
    let Some(last_turn) = seen.iter().rposition(starts_turn) else {
        return Some((cut_seq, HarnessCut::Unseen));
    };
    let removed = &rows[end..];
    if !removed.iter().any(starts_turn) {
        return Some((cut_seq, HarnessCut::At(ForkPoint::Whole)));
    }
    let point = ForkPoint::AfterTurn {
        turn_id: seen[last_turn].turn_id.clone()?,
        message_id: seen[last_turn..].iter().rev().find_map(|e| {
            (e.kind == NormalizedEventKind::Text)
                .then(|| e.native_message_id.clone())
                .flatten()
        }),
        kept_user_texts: seen.iter().filter_map(sent_text).collect(),
        removed_user_text: removed.iter().find_map(sent_text)?,
    };
    Some((cut_seq, HarnessCut::At(point)))
}

/// Copy an upload into `data_dir` and point `attachment` at the copy, so the
/// session owning that dir no longer depends on the one it came from. An upload
/// whose file is already gone keeps its old path.
///
/// # Errors
/// The copy could not be written.
pub fn copy_upload(attachment: &mut Attachment, data_dir: &Path) -> std::io::Result<()> {
    let dir = data_dir.join("uploads").join(&attachment.id);
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(&attachment.name);
    match std::fs::copy(&attachment.path, &target) {
        Ok(_) => attachment.path = target.display().to_string(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    Ok(())
}

/// Kinds carried into another session's transcript.
fn carried_kind(kind: NormalizedEventKind) -> bool {
    matches!(
        kind,
        NormalizedEventKind::User
            | NormalizedEventKind::Thinking
            | NormalizedEventKind::Text
            | NormalizedEventKind::ToolUse
            | NormalizedEventKind::ToolResult
            | NormalizedEventKind::Result
            | NormalizedEventKind::Error
            | NormalizedEventKind::Status
            | NormalizedEventKind::Plan
            | NormalizedEventKind::MessageGenerated
            | NormalizedEventKind::SessionBreak
    )
}

/// The rows of one session as rows of `new_id`: kinds that belong to the old
/// process are dropped, as are the turns in `skip_turn_ids`, and per-session
/// fields are cleared.
pub(super) fn rebind_rows(
    rows: Vec<NormalizedEvent>,
    new_id: &str,
    skip_turn_ids: &[String],
) -> Vec<NormalizedEvent> {
    rows.into_iter()
        .filter(|ev| {
            carried_kind(ev.kind)
                && !ev
                    .turn_id
                    .as_ref()
                    .is_some_and(|t| skip_turn_ids.contains(t))
        })
        .map(|mut ev| {
            ev.session_id = new_id.to_string();
            ev.usage = None;
            ev.model = None;
            ev.agent_chat_id = None;
            ev.log_seq = None;
            ev
        })
        .collect()
}

impl JsonAgentSession {
    /// Copy this chat up to `turn_id`'s message ([`ForkInclude::Before`]) or
    /// reply ([`ForkInclude::Through`]). The caller has checked that the
    /// session is idle.
    ///
    /// # Errors
    /// [`ForkError::Failed`] when the harness refused or the history file
    /// could not be written; nothing has changed then.
    pub async fn fork_chat_at(
        &self,
        turn_id: &str,
        include: ForkInclude,
        target: &ForkTarget,
    ) -> Result<ForkOutcome, ForkError> {
        let rows = self.read_transcript();
        let (cut_seq, cut) = cut_point(&rows, turn_id, include)
            .ok_or_else(|| ForkError::Failed("the message is not in this chat".to_string()))?;
        let copied = match cut {
            HarnessCut::Fresh => {
                return Ok(ForkOutcome {
                    ids: ChatIds::default(),
                    origin: None,
                    memory: ChatMemory::Exact,
                    cut_seq,
                });
            }
            // A chat whose history note is still owed does not hold that history.
            HarnessCut::At(point) if self.chat_origin().and_then(|o| o.history_path).is_none() => {
                self.native_fork(point, turn_id, &target.session_id).await?
            }
            HarnessCut::At(_) | HarnessCut::Unseen => None,
        };
        if let Some(ids) = copied {
            return Ok(ForkOutcome {
                ids,
                origin: Some(ChatOrigin {
                    must_load: true,
                    history_path: None,
                }),
                memory: ChatMemory::Exact,
                cut_seq,
            });
        }

        // Transcript route. A new name each time: Undo may bring back an
        // origin that still points at an older file.
        let path = target
            .data_dir
            .join(format!("history-{}.md", crate::util::new_uuid_v4()));
        let kept: Vec<NormalizedEvent> = rows
            .into_iter()
            .filter(|e| e.log_seq.is_some_and(|seq| seq < cut_seq))
            .collect();
        std::fs::create_dir_all(&target.data_dir)
            .and_then(|()| crate::transcript_export::export_events_markdown(&kept, &path))
            .map_err(|e| ForkError::Failed(format!("history file: {e}")))?;
        Ok(ForkOutcome {
            ids: ChatIds::default(),
            origin: Some(ChatOrigin {
                must_load: false,
                history_path: Some(path.display().to_string()),
            }),
            memory: ChatMemory::Approximate,
            cut_seq,
        })
    }

    /// The harness's own fork. `None` = it cannot make this cut.
    async fn native_fork(
        &self,
        point: ForkPoint,
        turn_id: &str,
        target_session_id: &str,
    ) -> Result<Option<ChatIds>, ForkError> {
        let (stored_acp, stored_chat, model) = {
            let s = self.0.state.lock().unwrap();
            (
                s.session.acp_session_id.clone(),
                s.session.agent_chat_id.clone(),
                self.desired_model_of(&s),
            )
        };
        if self.0.plugin.fork_support() == ForkSupport::None
            || (stored_acp.is_none() && stored_chat.is_none())
        {
            return Ok(None);
        }
        let ctx = self.turn_context(turn_id, None).await;
        let Some(launch) = self.0.plugin.acp_launch(&ctx) else {
            return Ok(None);
        };
        let failed = |e: crate::acp_transport::AcpTransportError| ForkError::Failed(e.to_string());
        let started = std::time::Instant::now();
        // Without the error text: an adapter's can quote the chat.
        let log_failed = |step: &str| {
            tracing::warn!(
                session_id = %self.0.session_id,
                target_session_id,
                cli = %super::provider_str(self.0.cli),
                step,
                elapsed = ?started.elapsed(),
                "chat fork failed"
            );
        };
        // A source that no longer loads must not be copied as an empty chat.
        let conn = match self.connect(launch.spec.clone(), launch.enrich, true).await {
            Ok(conn) => conn,
            // A Fork (another session) can still take the transcript route; a
            // Revert (this session) has to fail and change nothing.
            Err(crate::acp_transport::AcpTransportError::SessionLoadFailed(_))
                if target_session_id != self.0.session_id =>
            {
                tracing::warn!(
                    session_id = %self.0.session_id,
                    "the chat to fork does not load; using the transcript route"
                );
                return Ok(None);
            }
            Err(e) => {
                log_failed("load");
                return Err(failed(e));
            }
        };
        let request = ForkRequest {
            point,
            source: ChatIds {
                acp_session_id: conn.current_session_id(),
                agent_chat_id: stored_chat,
            },
            conn,
            launch: self.resolve_launch(launch.spec, &model).map_err(failed)?,
            meta: self
                .0
                .plugin
                .acp_session_meta(&model, &self.0.system_prompt_file)
                .await,
            cwd: self.0.cwd.clone(),
            account_dir: self.account_dir(),
            source_session_id: self.0.session_id.clone(),
            target_session_id: target_session_id.to_string(),
        };
        match self.0.plugin.fork_chat(request).await {
            Ok(ids) => Ok(Some(ids)),
            Err(ForkError::PointNotFound) => Ok(None),
            Err(e) => {
                log_failed("fork");
                Err(e)
            }
        }
    }

    /// Give the new session `target` this chat's rows before `cut_seq`, its own
    /// copy of their uploads, and its origin. Returns the copied attachments.
    ///
    /// # Errors
    /// An upload or the new transcript could not be written.
    pub fn copy_rows_up_to(
        &self,
        target: &ForkTarget,
        cut_seq: i64,
        origin: Option<&ChatOrigin>,
    ) -> Result<Vec<Attachment>, CopyError> {
        let kept = self
            .read_transcript()
            .into_iter()
            .filter(|e| e.log_seq.is_some_and(|seq| seq < cut_seq))
            .collect();
        let mut rows = rebind_rows(kept, &target.session_id, &[]);
        std::fs::create_dir_all(&target.data_dir)?;
        let mut copied = Vec::new();
        for attachment in rows
            .iter_mut()
            .flat_map(|r| r.attachments.iter_mut().flatten())
        {
            copy_upload(attachment, &target.data_dir)?;
            copied.push(attachment.clone());
        }
        let mut store = open_transcript_store(&target.data_dir, &target.session_id)?;
        store.append_batch(&mut rows)?;
        store.set_chat_origin(origin)?;
        store.close();
        Ok(copied)
    }
}

/// Why a chat could not be copied into a new session.
#[derive(Debug, thiserror::Error)]
pub enum CopyError {
    #[error("file copy failed")]
    Io(#[from] std::io::Error),
    #[error("transcript write failed")]
    Store(#[from] rusqlite::Error),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(seq: i64, kind: NormalizedEventKind, turn: &str, text: &str) -> NormalizedEvent {
        NormalizedEvent {
            log_seq: Some(seq),
            kind,
            turn_id: Some(turn.into()),
            text: Some(text.into()),
            ..Default::default()
        }
    }

    fn chat() -> Vec<NormalizedEvent> {
        use NormalizedEventKind::{Text, User};
        let mut steered = row(2, User, "s", "also");
        steered.steered_into = Some("t1".into());
        let mut reply = row(3, Text, "t1", "one");
        reply.native_message_id = Some("m1".into());
        vec![
            row(0, User, "t1", "first"),
            row(1, Text, "t1", "thinking out loud"),
            steered,
            reply,
            row(4, User, "t2", "second"),
            row(5, Text, "t2", "two"),
        ]
    }

    fn after_first_turn() -> HarnessCut {
        HarnessCut::At(ForkPoint::AfterTurn {
            turn_id: "t1".into(),
            message_id: Some("m1".into()),
            kept_user_texts: vec!["first".into(), "also".into()],
            removed_user_text: "second".into(),
        })
    }

    #[test]
    fn the_cut_is_before_a_message_or_after_its_reply() {
        let rows = chat();
        let cut = |turn, include| cut_point(&rows, turn, include);
        assert_eq!(
            cut("t2", ForkInclude::Before),
            Some((4, after_first_turn()))
        );
        assert_eq!(
            cut("t1", ForkInclude::Through),
            Some((4, after_first_turn()))
        );
        assert_eq!(
            cut("t2", ForkInclude::Through),
            Some((6, HarnessCut::At(ForkPoint::Whole)))
        );
        assert_eq!(cut("t1", ForkInclude::Before), Some((0, HarnessCut::Fresh)));
        // A steered message is not a turn of its own.
        assert_eq!(cut("s", ForkInclude::Before), None);
    }

    #[test]
    fn turns_carried_over_as_text_are_not_in_the_harness_chat() {
        let mut rows = chat();
        let mut marker = row(6, NormalizedEventKind::SessionBreak, "break", "");
        marker.carry_over = Some(CarryOver::Summary);
        rows.push(marker);
        rows.push(row(7, NormalizedEventKind::User, "t3", "third"));

        assert_eq!(
            cut_point(&rows, "t2", ForkInclude::Before),
            Some((4, HarnessCut::Unseen))
        );
    }
}
