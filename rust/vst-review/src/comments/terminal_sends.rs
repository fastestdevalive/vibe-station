//! Comments to a Terminal (tmux) agent: the immediate send, the paste body of
//! any row that carries comments, the outcome observer and the
//! `terminal-delivery:updated` events.
//!
//! A send is an `origin = 'immediate'` row of `scheduled_messages` whose id is
//! the `sendId`, inserted already claimed and `waiting`, so the 1 s schedule
//! poller never sees it; then [`TerminalDeliveryHandle::fire`] owns the job.
//! This module never writes a tmux row's terminal state: every outcome reaches
//! [`ReviewHandle::on_terminal_outcome`] through the handle's `OutcomeObserver`
//! (exactly once), which finishes the send when pasted and cancels it otherwise
//! (a failed *scheduled* row keeps its comments, so Retry needs nothing).
//!
//! **Logging:** ids, counts and reasons only, never comment text.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use tokio::sync::broadcast;
use vst_store::TerminalRowRefusal;
use vst_types::artifacts::ScopeKey;
use vst_types::comment_format::{append_block, block_budget};
use vst_types::domain::{ScheduledMessageMeta, ScheduledPhase};
use vst_types::rest::sessions::ScheduledMessageRow;
use vst_types::rest::terminal_deliveries::CreateTerminalDeliveryBody;
use vst_types::terminal_delivery::{DeliveryState, TerminalDelivery, TERMINAL_SEND_MAX_BYTES};
use vst_types::terminal_delivery::{FailureKind, TerminalOutcome, TerminalReadiness};
use vst_types::{
    BeginSend, CancelSendOnDrop, CommentError, CommentSends, SentComments, ServerEvent, SessionType,
};

use crate::comments::handle::{lock, ReviewHandle};
use crate::comments::threads::internal;
use crate::delivery::{OutcomeObserver, PasteBody, TargetResolver, TerminalDeliveryHandle};

/// Why a Terminal send or cancel was refused.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum TerminalError {
    #[error(transparent)]
    Comments(#[from] CommentError),
    /// The session is not a Terminal agent whose CLI can take comments
    /// (HTTP 400 `TERMINAL_DELIVERY_UNSUPPORTED`).
    #[error("{0}")]
    Unsupported(&'static str),
    /// The paste already started; it can no longer be cancelled (409).
    #[error("the paste already started")]
    Pasting,
    /// The request named no comments, so there is nothing to paste (400).
    #[error("no comments to send")]
    NoComments,
}

/// What the Terminal sends need from the daemon: the delivery handle and the
/// resolver that tells a session's current channel and capabilities.
#[derive(Clone)]
pub struct TerminalWiring {
    pub delivery: TerminalDeliveryHandle,
    pub resolver: Arc<dyn TargetResolver>,
}

/// An immediate send this process is following (its row can be deleted under us).
#[derive(Clone)]
struct Live {
    session_id: String,
    message: String,
    state: DeliveryState,
    /// What the last event said, for an outcome that arrives after the send was
    /// already cancelled (its session was deleted).
    scope: ScopeKey,
    comments: SentComments,
}

#[derive(Default)]
struct Book {
    live: HashMap<String, Live>,
    /// Rows whose outcome was already reported (a late phase event must not
    /// resurrect them).
    finished: HashSet<String>,
    /// `finished` in insertion order, so the oldest id is evicted first.
    finished_order: VecDeque<String>,
}

/// Most finished ids remembered (see [`Book::finished`]).
const MAX_FINISHED: usize = 512;

impl Book {
    fn mark_finished(&mut self, id: &str) {
        if self.finished.insert(id.to_string()) {
            self.finished_order.push_back(id.to_string());
        }
        while self.finished_order.len() > MAX_FINISHED {
            if let Some(old) = self.finished_order.pop_front() {
                self.finished.remove(&old);
            }
        }
    }
}

/// State of the Terminal sends kept inside [`ReviewHandle`].
#[derive(Default)]
pub struct TerminalState {
    wiring: OnceLock<TerminalWiring>,
    book: Mutex<Book>,
}

const COMMENTS_GONE: &str = "The attached comments changed; nothing was sent.";

fn is_immediate(row: &ScheduledMessageRow) -> bool {
    row.origin.as_deref() == Some("immediate")
}

fn to_u32(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// The cap is on the whole paste, so a refusal reports it (the block's budget
/// is that cap minus the message).
fn paste_cap(e: CommentError) -> CommentError {
    match e {
        CommentError::TooLarge { unit: "bytes", .. } => CommentError::TooLarge {
            limit: to_u32(TERMINAL_SEND_MAX_BYTES),
            unit: "bytes",
        },
        other => other,
    }
}

fn delivery_state(outcome: TerminalOutcome) -> DeliveryState {
    match outcome {
        TerminalOutcome::Sent => DeliveryState::Sent,
        TerminalOutcome::Failed(FailureKind::TimedOut) => DeliveryState::TimedOut,
        TerminalOutcome::Failed(_) | TerminalOutcome::Gone | TerminalOutcome::Rearmed => {
            DeliveryState::Failed
        }
        TerminalOutcome::Cancelled => DeliveryState::Cancelled,
    }
}

fn delivery_reason(outcome: TerminalOutcome) -> Option<String> {
    match outcome {
        TerminalOutcome::Sent | TerminalOutcome::Cancelled => None,
        TerminalOutcome::Failed(kind) => Some(kind.as_str().to_string()),
        TerminalOutcome::Gone => Some("session_removed".to_string()),
        TerminalOutcome::Rearmed => Some("channel_changed".to_string()),
    }
}

fn state_of_row(row: &ScheduledMessageRow) -> DeliveryState {
    match (row.status.as_str(), row.delivery_phase.as_deref()) {
        ("sent", _) => DeliveryState::Sent,
        ("failed", _) => DeliveryState::Failed,
        (_, Some("pasting")) => DeliveryState::Pasting,
        _ => DeliveryState::Waiting,
    }
}

impl ReviewHandle {
    // ── Wiring ────────────────────────────────────────────────────────────────

    /// Attach the Terminal delivery handle and resolver (once; later calls are
    /// ignored). Needs `&self` because the handle is cloned into the observer
    /// closure before the delivery handle exists.
    pub fn attach_terminal(&self, wiring: TerminalWiring) {
        let _ = self.0.terminal.wiring.set(wiring);
    }

    fn wiring(&self) -> Option<&TerminalWiring> {
        self.0.terminal.wiring.get()
    }

    /// The outcome observer to pass to `TerminalDeliveryHandle::new`. Sync and
    /// non-blocking: the work runs on its own task.
    pub fn terminal_observer(&self) -> OutcomeObserver {
        let me = self.clone();
        Arc::new(move |row_id, outcome| {
            let me = me.clone();
            tokio::spawn(async move { me.on_terminal_outcome(&row_id, outcome).await });
        })
    }

    /// How a row's paste bytes are built: the user's message, then the block of
    /// the comments its send holds now. A row made with comments that holds none
    /// any more fails: a bare message is never pasted. Install it on the
    /// delivery handle with `with_paste_body`.
    pub fn paste_body(&self) -> PasteBody {
        let me = self.clone();
        Arc::new(move |row| {
            let me = me.clone();
            Box::pin(async move { me.paste_text(&row).await })
        })
    }

    async fn paste_text(&self, row: &ScheduledMessageRow) -> Result<String, String> {
        if !row.with_comments {
            return Ok(row.message.clone());
        }
        match self.send_of(&row.id).await {
            Ok(Some((scope, comments))) => {
                let block = self.render_comments(&scope, &comments).await;
                Ok(append_block(row.message.trim_end(), &block))
            }
            Ok(None) => Err(COMMENTS_GONE.to_string()),
            Err(e) => {
                tracing::warn!(row = %row.id, "[vst] comment send read failed: {e}");
                Err(
                    "The attached comments could not be read; the message was not sent."
                        .to_string(),
                )
            }
        }
    }

    /// The scope and comments of a send.
    async fn send_of(
        &self,
        send_id: &str,
    ) -> Result<Option<(ScopeKey, SentComments)>, CommentError> {
        let Some(send) = self.0.store.comment_send(send_id).await.map_err(internal)? else {
            return Ok(None);
        };
        let scope = send.scope.clone();
        let mut comments = self.named(send).await;
        comments.send_id = send_id.to_string();
        Ok(Some((scope, comments)))
    }

    // ── Send ──────────────────────────────────────────────────────────────────

    /// `POST /worktrees/:id/terminal-deliveries`: mark the comments `sending`,
    /// insert the immediate row and start its job. Idempotent by
    /// `terminalDeliveryId`. Runs as its own task: a dropped request never
    /// leaves a waiting row, or a `sending` send, without its job.
    pub async fn send_terminal(
        &self,
        scope: &ScopeKey,
        req: CreateTerminalDeliveryBody,
    ) -> Result<TerminalDelivery, TerminalError> {
        let (me, scope) = (self.clone(), scope.clone());
        tokio::spawn(async move { me.send_terminal_task(&scope, req).await })
            .await
            .map_err(internal)?
    }

    async fn send_terminal_task(
        &self,
        scope: &ScopeKey,
        req: CreateTerminalDeliveryBody,
    ) -> Result<TerminalDelivery, TerminalError> {
        let wiring = self
            .wiring()
            .ok_or(TerminalError::Unsupported(
                "terminal delivery is not available",
            ))?
            .clone();
        self.require_comment_scope(scope).await?;
        if let Some(delivery) = self.existing_delivery(scope, &req).await? {
            return Ok(delivery);
        }
        if req.thread_ids.is_empty() {
            return Err(TerminalError::NoComments);
        }

        // The session must be a Terminal agent of this scope whose CLI can take
        // a multi-line paste.
        let (home, session) = self
            .0
            .store
            .find_session(&req.session_id)
            .await
            .ok_or(CommentError::NotFound)?;
        let session_scope = match home {
            vst_types::SessionHome::Project(project) => match &session.worktree_id {
                Some(w) => ScopeKey::worktree(w.clone()),
                None => ScopeKey::project(project.id),
            },
            vst_types::SessionHome::Vibe(vibe) => ScopeKey::vibe(vibe.id),
        };
        if session_scope != *scope {
            return Err(CommentError::WrongScope.into());
        }
        if session.r#type != SessionType::Agent || session.archived_at.is_some() {
            return Err(TerminalError::Unsupported("not a live agent session"));
        }
        let target = wiring
            .resolver
            .resolve(&req.session_id)
            .await
            .ok_or(CommentError::NotFound)?;
        if !target.channel_is_tmux {
            return Err(TerminalError::Unsupported("not a Terminal agent"));
        }
        if !target.caps.is_some_and(|c| c.multiline_ok) {
            return Err(TerminalError::Unsupported(
                "this agent cannot take comments in its terminal",
            ));
        }

        let message = req.message.clone().unwrap_or_default();
        if message.trim_end().len() >= TERMINAL_SEND_MAX_BYTES {
            return Err(CommentError::TooLarge {
                limit: to_u32(TERMINAL_SEND_MAX_BYTES),
                unit: "bytes",
            }
            .into());
        }
        let id = req.terminal_delivery_id.clone();
        let comments = self
            .begin_send(BeginSend {
                send_id: id.clone(),
                scope: scope.clone(),
                session_id: req.session_id.clone(),
                thread_ids: req.thread_ids.clone(),
                max_bytes: block_budget(TERMINAL_SEND_MAX_BYTES, &message),
            })
            .await
            .map_err(paste_cap)?;
        let guard = CancelSendOnDrop::new(Arc::new(self.clone()), id.clone());
        let now = self.now_iso();
        let inserted = self
            .0
            .store
            .insert_terminal_send_row(
                &id,
                &req.session_id,
                &message,
                None,
                Some("tmux"),
                true,
                &now,
            )
            .await
            .map_err(internal)?;
        let waits_behind = match inserted {
            Ok(n) => n,
            Err(TerminalRowRefusal::InFlight) => {
                // Awaited, so the refusal is answered with drafts again.
                self.cancel_send(&id).await?;
                guard.disarm();
                return Err(CommentError::DeliveryInFlight.into());
            }
            // Another request with this id won: the send is its own.
            Err(TerminalRowRefusal::Duplicate) => {
                guard.disarm();
                return self
                    .existing_delivery(scope, &req)
                    .await?
                    .ok_or_else(|| CommentError::IdTaken.into());
            }
        };
        let row = self
            .0
            .store
            .get_scheduled_message(&id)
            .await
            .map_err(internal)?
            .ok_or_else(|| CommentError::Internal("immediate row vanished".to_string()))?;
        guard.disarm();
        tracing::info!(
            delivery = %id,
            session = %req.session_id,
            count = comments.items.len(),
            "[vst] terminal comment delivery queued"
        );

        let delivery = self
            .delivery_of(
                scope,
                &id,
                &req.session_id,
                &message,
                &comments,
                DeliveryState::Waiting,
                None,
                waits_behind,
            )
            .await;
        lock(&self.0.terminal.book).live.insert(
            id,
            Live {
                session_id: req.session_id.clone(),
                message,
                state: DeliveryState::Waiting,
                scope: scope.clone(),
                comments: comments.clone(),
            },
        );
        self.emit_delivery(delivery.clone());
        wiring.delivery.fire(row).await;
        Ok(delivery)
    }

    /// The delivery a repeated request already made.
    async fn existing_delivery(
        &self,
        scope: &ScopeKey,
        req: &CreateTerminalDeliveryBody,
    ) -> Result<Option<TerminalDelivery>, CommentError> {
        let row = self
            .0
            .store
            .get_scheduled_message(&req.terminal_delivery_id)
            .await
            .map_err(internal)?;
        let Some(row) = row else { return Ok(None) };
        // A finished send repeats as delivered (its row is kept as `sent`).
        let send = match self
            .0
            .store
            .comment_send_or_sent(&row.id)
            .await
            .map_err(internal)?
        {
            Some(send) => Some((send.scope.clone(), self.named(send).await)),
            None => None,
        };
        match send {
            Some((s, comments))
                if is_immediate(&row) && s == *scope && row.session_id == req.session_id =>
            {
                let waits = self.waits_behind(&row.session_id).await;
                Ok(Some(
                    self.delivery_of(
                        scope,
                        &row.id,
                        &row.session_id,
                        &row.message,
                        &comments,
                        state_of_row(&row),
                        None,
                        waits,
                    )
                    .await,
                ))
            }
            _ => Err(CommentError::IdTaken),
        }
    }

    /// `DELETE /terminal-deliveries/:id`: stop the job (the observer then gives
    /// the drafts back). `Pasting` once the paste started.
    pub async fn cancel_terminal(&self, delivery_id: &str) -> Result<(), TerminalError> {
        let wiring = self
            .wiring()
            .ok_or(TerminalError::Unsupported(
                "terminal delivery is not available",
            ))?
            .clone();
        let row = self
            .0
            .store
            .get_scheduled_message(delivery_id)
            .await
            .map_err(internal)?
            .filter(is_immediate)
            .ok_or(CommentError::NotFound)?;
        match wiring
            .delivery
            .cancel_row(&row.session_id, delivery_id)
            .await
            .map_err(internal)?
        {
            vst_store::CancelOutcome::Deleted => Ok(()),
            vst_store::CancelOutcome::InFlight => Err(TerminalError::Pasting),
            vst_store::CancelOutcome::NotFound => Err(CommentError::NotFound.into()),
        }
    }

    /// `GET /sessions/:id/terminal-readiness`: one bounded probe, nothing pasted.
    pub async fn terminal_readiness(&self, session_id: &str) -> TerminalReadiness {
        match self.wiring() {
            Some(w) => w.delivery.probe_once(session_id).await,
            None => TerminalReadiness::Unknown,
        }
    }

    // ── Events ────────────────────────────────────────────────────────────────

    fn emit_delivery(&self, delivery: TerminalDelivery) {
        self.0
            .broadcaster
            .send(ServerEvent::TerminalDeliveryUpdated { delivery });
    }

    #[allow(clippy::too_many_arguments)]
    async fn delivery_of(
        &self,
        scope: &ScopeKey,
        id: &str,
        session_id: &str,
        message: &str,
        comments: &SentComments,
        state: DeliveryState,
        reason: Option<String>,
        waits_behind: u32,
    ) -> TerminalDelivery {
        let block = self.render_comments(scope, comments).await;
        TerminalDelivery {
            id: id.to_string(),
            scope_kind: scope.scope_kind,
            scope_id: scope.scope_id.clone(),
            session_id: session_id.to_string(),
            state,
            thread_ids: comments.items.iter().map(|c| c.thread_id.clone()).collect(),
            comment_count: to_u32(comments.items.len()),
            bytes: to_u32(append_block(message.trim_end(), &block).len()),
            message: Some(message.to_string()).filter(|m| !m.is_empty()),
            reason,
            waits_behind: Some(waits_behind).filter(|n| *n > 0),
            updated_at: self.now_iso(),
        }
    }

    /// How many of the session's scheduled messages are waiting or pasting.
    async fn waits_behind(&self, session_id: &str) -> u32 {
        self.0
            .store
            .list_delivery_rows(session_id)
            .await
            .map_or(0, |rows| {
                to_u32(
                    rows.iter()
                        .filter(|r| !is_immediate(r) && r.delivery_phase.is_some())
                        .count(),
                )
            })
    }

    /// In-flight immediate sends that carry comments of `scope` (the list route).
    pub(crate) async fn thread_terminal_deliveries(
        &self,
        scope: &ScopeKey,
    ) -> Result<Vec<TerminalDelivery>, CommentError> {
        let rows = self
            .0
            .store
            .list_pending_immediate_rows()
            .await
            .map_err(internal)?;
        let mut out = Vec::new();
        for row in rows {
            let Some((_, comments)) = self.send_of(&row.id).await?.filter(|(s, _)| s == scope)
            else {
                continue;
            };
            let waits = self.waits_behind(&row.session_id).await;
            out.push(
                self.delivery_of(
                    scope,
                    &row.id,
                    &row.session_id,
                    &row.message,
                    &comments,
                    state_of_row(&row),
                    None,
                    waits,
                )
                .await,
            );
        }
        Ok(out)
    }

    // ── Outcomes ──────────────────────────────────────────────────────────────

    /// One terminal outcome of a tmux row (the delivery handle's observer, once
    /// per outcome). A row without comments is none of our business.
    pub async fn on_terminal_outcome(&self, row_id: &str, outcome: TerminalOutcome) {
        // A transient read error must not read as "no row": retry once.
        let mut read = self.0.store.get_scheduled_message(row_id).await;
        if read.is_err() {
            read = self.0.store.get_scheduled_message(row_id).await;
        }
        let row = match read {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!(row_id, "terminal outcome could not read its row: {e}");
                return;
            }
        };
        let live = lock(&self.0.terminal.book).live.get(row_id).cloned();
        let immediate = live.is_some() || row.as_ref().is_some_and(is_immediate);
        // Read before the send is cancelled (that clears its `sendId`).
        let mut read = self.send_of(row_id).await;
        if read.is_err() {
            read = self.send_of(row_id).await;
        }
        let send = match read {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(row_id, "terminal outcome could not read its send: {e}");
                return;
            }
        };
        let kept = live.as_ref().map(|l| (l.scope.clone(), l.comments.clone()));
        let Some(send) = send.or(kept) else {
            // Cancelled already (boot settle, deleted session): nothing to say,
            // but a dead immediate row still goes.
            if immediate && row.is_some() && outcome != TerminalOutcome::Sent {
                if let Err(e) = self.0.store.delete_scheduled_message(row_id).await {
                    tracing::warn!(row = row_id, "[vst] immediate row delete failed: {e}");
                }
            }
            return;
        };
        let (session_id, message) = match (&row, &live) {
            (Some(r), _) => (r.session_id.clone(), r.message.clone()),
            (None, Some(l)) => (l.session_id.clone(), l.message.clone()),
            (None, None) => (String::new(), String::new()),
        };

        match outcome {
            TerminalOutcome::Sent => {
                if let Err(e) = self.finish_send(row_id, &session_id, None).await {
                    tracing::warn!(row_id, "comment finish failed: {e}");
                }
            }
            // A schedule row goes back to `scheduled` and keeps its comments.
            TerminalOutcome::Rearmed if !immediate => return,
            // A failed scheduled row keeps them too: Retry needs nothing.
            TerminalOutcome::Failed(_) if !immediate && row.is_some() => return,
            _ => {
                if let Err(e) = self.cancel_send(row_id).await {
                    tracing::warn!(row_id, "comment cancel failed: {e}");
                }
                if immediate && row.is_some() {
                    if let Err(e) = self.0.store.delete_scheduled_message(row_id).await {
                        tracing::warn!(row = row_id, "[vst] immediate row delete failed: {e}");
                    }
                }
            }
        }

        {
            let mut book = lock(&self.0.terminal.book);
            book.live.remove(row_id);
            book.mark_finished(row_id);
        }
        if immediate {
            let (scope, comments) = send;
            let delivery = self
                .delivery_of(
                    &scope,
                    row_id,
                    &session_id,
                    &message,
                    &comments,
                    delivery_state(outcome),
                    delivery_reason(outcome),
                    0,
                )
                .await;
            self.emit_delivery(delivery);
        }
    }

    // ── Bus subscriber ────────────────────────────────────────────────────────

    /// Map `SessionScheduledChanged` rows with `origin = 'immediate'` to
    /// `terminal-delivery:updated` (waiting <-> pasting), pushing only a real
    /// change. On `Lagged`, [`reconcile_immediate_rows`](Self::reconcile_immediate_rows)
    /// re-derives from the store.
    pub(crate) async fn run_terminal_events(&self) {
        let mut rx = self.0.broadcaster.subscribe();
        loop {
            match rx.recv().await {
                Ok(ServerEvent::SessionScheduledChanged {
                    session_id,
                    scheduled_sends,
                    ..
                }) => {
                    self.on_scheduled_changed(&session_id, &scheduled_sends)
                        .await
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    self.reconcile_immediate_rows().await
                }
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }

    /// One `session:scheduled-changed` (the loop's intake; public for tests).
    pub async fn on_scheduled_changed(&self, session_id: &str, sends: &[ScheduledMessageMeta]) {
        let live: Vec<(&ScheduledMessageMeta, DeliveryState)> = sends
            .iter()
            .filter(|m| m.origin.as_deref() == Some("immediate"))
            .map(|m| {
                let state = match m.phase {
                    Some(ScheduledPhase::Pasting) => DeliveryState::Pasting,
                    _ => DeliveryState::Waiting,
                };
                (m, state)
            })
            .collect();
        // A row that left the list stays tracked until its outcome: a cancel
        // deletes the row first, so the outcome has only `Live` to go by.
        for (meta, state) in live {
            {
                let book = lock(&self.0.terminal.book);
                if book.finished.contains(&meta.id)
                    || book.live.get(&meta.id).is_some_and(|l| l.state == state)
                {
                    continue;
                }
            }
            let Ok(Some(row)) = self.0.store.get_scheduled_message(&meta.id).await else {
                continue;
            };
            if row.status != "pending" {
                continue;
            }
            let Ok(Some((scope, comments))) = self.send_of(&row.id).await else {
                continue;
            };
            {
                let mut book = lock(&self.0.terminal.book);
                // Its outcome may have been reported while the row was read.
                if book.finished.contains(&row.id) {
                    continue;
                }
                book.live.insert(
                    row.id.clone(),
                    Live {
                        session_id: session_id.to_string(),
                        message: row.message.clone(),
                        state,
                        scope: scope.clone(),
                        comments: comments.clone(),
                    },
                );
            }
            let waits = self.waits_behind(session_id).await;
            let delivery = self
                .delivery_of(
                    &scope,
                    &row.id,
                    session_id,
                    &row.message,
                    &comments,
                    state,
                    None,
                    waits,
                )
                .await;
            // The outcome may have been reported meanwhile: a `waiting` sent
            // after it would stick. The lock is held across the (sync) emit so
            // none can land in between.
            let book = lock(&self.0.terminal.book);
            if !book.finished.contains(&row.id) {
                self.emit_delivery(delivery);
            }
            drop(book);
        }
    }

    /// Re-check, against the store, the immediate rows the bus could have told
    /// us about: a pending row whose session is gone (its `Gone` outcome was
    /// lost) gives its drafts back and is deleted.
    pub async fn reconcile_immediate_rows(&self) {
        let rows = match self.0.store.list_pending_immediate_rows().await {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("[vst] immediate row reconcile failed: {e}");
                return;
            }
        };
        for row in rows {
            if self.0.store.find_session(&row.session_id).await.is_some() {
                continue;
            }
            if let Err(e) = self.cancel_send(&row.id).await {
                tracing::warn!(row = %row.id, "comment cancel failed: {e}");
                continue;
            }
            let _ = self.0.store.delete_scheduled_message(&row.id).await;
            lock(&self.0.terminal.book).live.remove(&row.id);
            tracing::info!(row = %row.id, "[vst] stale immediate terminal row dropped");
        }
    }
}

#[cfg(test)]
mod finished_tests {
    use super::*;

    #[test]
    fn eviction_is_oldest_first_and_keeps_the_latest_ids() {
        let mut book = Book::default();
        for i in 0..=MAX_FINISHED {
            book.mark_finished(&format!("r{i}"));
        }
        assert_eq!(book.finished.len(), MAX_FINISHED);
        assert!(!book.finished.contains("r0"), "oldest evicted");
        assert!(book.finished.contains(&format!("r{MAX_FINISHED}")));
    }
}
