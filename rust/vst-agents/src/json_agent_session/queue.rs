//! `JsonAgentSession` turn-queue methods — enqueue, submit, abort_and_drain,
//! stop_active_turn, cancel_queued_turn, begin_edit_queued_turn,
//! resubmit_queued_turn, fork_turn, promote_queued_turn, kick_drain,
//! sync_idle_state.
//!
//! **Invariant:** turn ordering must survive cancel/promote/edit races — always
//! re-derive insert position from `ahead_ids`, never trust a cached index.

use vst_types::SentComments;
use vst_types::{Attachment, Mention, MentionKind, TurnState};

use super::{events::EmitUserEventOpts, JsonAgentSession, QueuedTurn, State};
use crate::{acp_transport::AcpTransport, util::new_uuid_v4};

/// Return value of `enqueue()`.
pub struct EnqueueResult {
    pub turn_id: String,
    pub queue_position: usize,
}

/// Everything an enqueue can carry (`enqueue` / `enqueue_with` / `enqueue_ext`
/// are thin wrappers that fill the defaults).
#[derive(Default)]
pub struct EnqueueSpec {
    pub message: String,
    pub attachments: Vec<Attachment>,
    pub mentions: Vec<Mention>,
    pub system_prompt: Option<String>,
    pub fork_from_chat_id: Option<String>,
    pub silent: bool,
    /// Comments riding this turn (steered or queued with its message).
    pub comments: Option<SentComments>,
    /// The sender's `clientMessageId` (echo only; dedupe lives in the route).
    pub client_message_id: Option<String>,
}

/// What `begin_edit_queued_turn` hands back: the held turn's content.
#[derive(Clone, Debug)]
pub struct BeginEdit {
    pub message: String,
    pub attachments: Vec<Attachment>,
    pub mentions: Vec<Mention>,
    /// The turn's original queue index.
    pub queue_index: usize,
    /// A copy of the turn's comments (they stay on the held turn; use
    /// `take_comments` to move them out).
    pub comments: Option<SentComments>,
}

/// Return value of `submit()`.
pub struct SubmitResult {
    pub turn_id: String,
    pub queue_position: usize,
    pub delivery: SubmitDelivery,
}

/// Everything a submit can carry (`submit` / `submit_with` fill the defaults).
#[derive(Default)]
pub struct SubmitSpec {
    pub message: String,
    pub attachments: Vec<Attachment>,
    pub mentions: Vec<Mention>,
    pub system_prompt: Option<String>,
    pub fork_from_chat_id: Option<String>,
    pub client_message_id: Option<String>,
    /// Comments of a send already begun.
    pub comments: Option<SentComments>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubmitDelivery {
    Queued,
    Steered,
}

/// Return value of `fork_turn()`.
pub enum ForkResult {
    Ok {
        turn_id: String,
        superseded_turn_ids: Vec<String>,
    },
    NotFound,
}

/// Upper bound on one steer RPC; past it the head stays queued.
const STEER_RPC_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// How long an instant steer waits for its send to be marked before answering.
const STEER_FINISH_WAIT: std::time::Duration = std::time::Duration::from_secs(2);
/// Attempts when the agent answers `PromptRequired` (prompt not yet written).
const STEER_PROMPT_REQUIRED_TRIES: u32 = 3;
const STEER_RETRY_BACKOFF: std::time::Duration = std::time::Duration::from_millis(100);

impl JsonAgentSession {
    /// Enqueue a human turn and kick the drain loop. Does NOT persist a `user`
    /// event here — the turn's transcript row is emitted at run time, when the
    /// drain loop pops it (Decision 1, `drain_loop`), so its `logSeq` ordering
    /// key always trails the output of any turn it queued behind.
    ///
    /// If `system_prompt` is provided, writes it to the session's system-prompt
    /// file before the turn runs (it is applied at run time, not here — A1).
    pub fn enqueue(
        &self,
        message: String,
        attachments: Vec<Attachment>,
        system_prompt: Option<String>,
        fork_from_chat_id: Option<String>,
    ) -> EnqueueResult {
        self.enqueue_with(
            message,
            attachments,
            vec![],
            system_prompt,
            fork_from_chat_id,
        )
    }

    /// `enqueue` carrying the turn's `@`-mention sidecar.
    pub fn enqueue_with(
        &self,
        message: String,
        attachments: Vec<Attachment>,
        mentions: Vec<Mention>,
        system_prompt: Option<String>,
        fork_from_chat_id: Option<String>,
    ) -> EnqueueResult {
        self.enqueue_ext(
            message,
            attachments,
            mentions,
            system_prompt,
            fork_from_chat_id,
            false,
        )
    }

    /// `enqueue_with` plus a `silent` flag: the turn's `user` row is persisted
    /// silent (hidden from the chat as a human bubble) but the agent still
    /// receives the message.
    pub fn enqueue_ext(
        &self,
        message: String,
        attachments: Vec<Attachment>,
        mentions: Vec<Mention>,
        system_prompt: Option<String>,
        fork_from_chat_id: Option<String>,
        silent: bool,
    ) -> EnqueueResult {
        self.enqueue_full(EnqueueSpec {
            message,
            attachments,
            mentions,
            system_prompt,
            fork_from_chat_id,
            silent,
            ..Default::default()
        })
    }

    /// The general enqueue: every option of [`EnqueueSpec`].
    pub fn enqueue_full(&self, spec: EnqueueSpec) -> EnqueueResult {
        let EnqueueSpec {
            message,
            attachments,
            mentions,
            system_prompt,
            fork_from_chat_id,
            silent,
            mut comments,
            client_message_id,
        } = spec;
        // Optionally write the system prompt file now (idempotent for later turns).
        if let Some(sp) = system_prompt {
            let _ = std::fs::create_dir_all(&self.0.data_dir);
            let _ = std::fs::write(&self.0.system_prompt_file, sp);
        }

        let turn_id = new_uuid_v4();
        let queue_position = {
            let s = self.0.state.lock().unwrap();
            s.queue.len() + if s.running { 1 } else { 0 }
        };

        // Re-check INSIDE the push lock (the check above can lose to a
        // `release()` that latches and drains between it and the push, which
        // would strand the comments in a queue nothing drains: `release()` latches
        // before it takes `state`, so a push that wins `state` after it sees the
        // latch). Same pattern as `kick_drain`.
        let mut stranded = None;
        let dispatch_now;
        {
            let mut s = self.0.state.lock().unwrap();
            // Nothing running and nothing ahead: the drain kicked below pops this turn at once.
            dispatch_now = !s.running && s.queue.is_empty();
            if self.is_released() {
                stranded = comments.take().map(|c| c.send_id);
            }
            s.dev_held = false; // a real send replaces the dev-held state
            let order = s.enqueue_counter;
            s.enqueue_counter += 1;
            s.last_busy_at = std::time::Instant::now();
            s.queue.push_back(QueuedTurn {
                turn_id: turn_id.clone(),
                enqueue_order: order,
                raw_message: message,
                attachments,
                fork_from_chat_id,
                mentions,
                silent,
                comments,
                client_message_id,
            });
            // Only flip to Queued when nothing is running. While a turn is
            // actively streaming (`s.running`), `queue_position` is always
            // >= 1 (the active turn counts as position 1), so clobbering
            // `turn_state` here would wrongly mask the running turn's real
            // state (Thinking/Responding/Tool) as "paused/Queued". In that
            // case `queue_depth` (s.queue.len(), sent via SessionMeta)
            // already communicates how many are queued; leave turn_state
            // untouched. Mirrors sync_idle_state_inner's `if s.running`.
            if !s.running && queue_position > 0 {
                s.turn_state = TurnState::Queued;
            }
        }
        self.cancel_sends(stranded);
        if dispatch_now {
            // No meta for a turn that is dispatched immediately. Emitting here listed it in
            // `queued_turn_ids` (idle, position 0) until the drain popped it, and the web UI drew a
            // "Queued" row above the composer for those few ms. The drain's own meta (`run_one_turn`
            // sets `Thinking` with the turn popped) is the next one; emit only if no drain took it.
            self.kick_drain();
            if !self.0.state.lock().unwrap().running {
                self.emit_meta();
            }
        } else {
            self.emit_meta();
            self.kick_drain();
        }
        EnqueueResult {
            turn_id,
            queue_position,
        }
    }

    /// The turn running right now, if any.
    pub fn active_turn_id(&self) -> Option<String> {
        let s = self.0.state.lock().unwrap();
        s.active_turn.as_ref().map(|t| t.turn_id.clone())
    }

    /// Where `turn_id` sits right now, in `queue_position` terms (turns ahead of
    /// it: the running turn counts as one). `0` once it is running, steered,
    /// finished, held for editing or unknown.
    pub fn queue_position_of(&self, turn_id: &str) -> usize {
        let s = self.0.state.lock().unwrap();
        s.queue
            .iter()
            .position(|t| t.turn_id == turn_id)
            .map_or(0, |i| i + usize::from(s.running))
    }

    /// Steer-eligibility shared by `submit()`, queue-head steering and the
    /// `can_steer` meta flag: a turn is running, not cancelled, past its first
    /// turn, its prompt is IN FLIGHT (`prompt_dispatched` — before that a steer
    /// gets `PromptRequired` or lands ahead of the turn's own prompt), and the
    /// connection is alive, advertises steering, and the plugin trusts it.
    pub(super) fn can_steer_now(&self, s: &State) -> bool {
        s.running
            && s.active_turn
                .as_ref()
                .map_or(false, |t| t.prompt_dispatched && !t.cancel.is_cancelled())
            && s.first_turn_done
            && s.connection
                .as_ref()
                .map_or(false, |c| c.is_alive() && c.supports_steering())
            && self.0.plugin.supports_mid_turn_steering()
            && !self.0.permissions.has_pending()
    }

    /// Submit a user turn, steering it mid-turn when possible. Steers iff
    /// `can_steer_now` AND the queue is empty and there are no attachments.
    ///
    /// **Invariant:** a queued turn is steered at the first moment it can be
    /// (`steer_queued_head`, fired when the running turn's prompt is
    /// dispatched), else it runs when the turn ends (`drain_loop`).
    pub async fn submit(
        &self,
        message: String,
        attachments: Vec<Attachment>,
        system_prompt: Option<String>,
        fork_from_chat_id: Option<String>,
    ) -> SubmitResult {
        self.submit_with(
            message,
            attachments,
            vec![],
            system_prompt,
            fork_from_chat_id,
        )
        .await
    }

    pub async fn submit_with(
        &self,
        message: String,
        attachments: Vec<Attachment>,
        mentions: Vec<Mention>,
        system_prompt: Option<String>,
        fork_from_chat_id: Option<String>,
    ) -> SubmitResult {
        self.submit_full(SubmitSpec {
            message,
            attachments,
            mentions,
            system_prompt,
            fork_from_chat_id,
            client_message_id: None,
            comments: None,
        })
        .await
    }

    /// Attempt the instant-steer path shared by [`submit_full`](Self::submit_full)
    /// and [`submit_send_now`](Self::submit_send_now). Returns `Some` only when
    /// the message was actually injected into the running turn.
    async fn try_steer(
        &self,
        message: &str,
        attachments: &[Attachment],
        mentions: &[Mention],
        client_message_id: &Option<String>,
        comments: Option<&SentComments>,
    ) -> Option<SubmitResult> {
        let can_attempt_steer = {
            let s = self.0.state.lock().unwrap();
            self.can_steer_now(&s)
                && s.queue.is_empty()
                && attachments.is_empty()
                && !mentions_block_steer(mentions)
        };
        if !can_attempt_steer {
            return None;
        }
        // Read the connection handle without holding the lock across .await.
        let (conn, cmds) = {
            let s = self.0.state.lock().unwrap();
            (s.connection.clone(), s.commands.clone().unwrap_or_default())
        };
        // `message` is wire-form (skill grammar): resolve it like the drain
        // does. A resolved skill invocation needs the full turn pipeline, so
        // fall through to the queue; otherwise steer the plain text. The
        // echoed/stored text below stays wire-form.
        let merged = crate::skill_resolution::get_merged_skill_catalog(&cmds);
        let resolved = crate::skill_resolution::resolve_skill_invocations(message, &merged);
        let conn = conn.filter(|_| resolved.skill_invocations.is_empty())?;
        use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
        let text = match comments {
            Some(comments) => self.append_comment_block(resolved.message, comments).await,
            None => resolved.message,
        };
        let blocks = vec![ContentBlock::Text(TextContent::new(text))];
        use crate::acp_transport::SteerOutcome;
        // Same bound and expiry as the queued head: past it, queue instead.
        let outcome = tokio::time::timeout(STEER_RPC_TIMEOUT, conn.steer(blocks))
            .await
            .unwrap_or(SteerOutcome::Unsupported);
        if matches!(outcome, SteerOutcome::Injected) {
            let turn_id = new_uuid_v4();
            let persisted = self.emit_user_event(
                &turn_id,
                message,
                &[],
                EmitUserEventOpts {
                    mentions: mentions.to_vec(),
                    client_message_id: client_message_id.clone(),
                    comments: comments.cloned(),
                    ..Default::default()
                },
            );
            // Its own task, waited for only briefly: the agent already has the
            // text, so a timed (scheduled) delivery must not fail on the mark.
            let (me, comments, id) = (self.clone(), comments.cloned(), turn_id.clone());
            let settle =
                tokio::spawn(
                    async move { me.settle_steered(comments.as_ref(), &id, persisted).await },
                );
            let _ = tokio::time::timeout(STEER_FINISH_WAIT, settle).await;
            return Some(SubmitResult {
                turn_id,
                queue_position: 0,
                delivery: SubmitDelivery::Steered,
            });
        }
        None
    }

    /// The general submit: every option of [`SubmitSpec`].
    pub async fn submit_full(&self, spec: SubmitSpec) -> SubmitResult {
        let SubmitSpec {
            message,
            attachments,
            mentions,
            system_prompt,
            fork_from_chat_id,
            client_message_id,
            comments,
        } = spec;
        if let Some(steered) = self
            .try_steer(
                &message,
                &attachments,
                &mentions,
                &client_message_id,
                comments.as_ref(),
            )
            .await
        {
            return steered;
        }

        let result = self.enqueue_full(EnqueueSpec {
            message,
            attachments,
            mentions,
            system_prompt,
            fork_from_chat_id,
            client_message_id,
            comments,
            ..Default::default()
        });
        SubmitResult {
            turn_id: result.turn_id,
            queue_position: result.queue_position,
            delivery: SubmitDelivery::Queued,
        }
    }

    /// "Enter is send now": steer when eligible, otherwise interrupt the active
    /// turn and run this new turn immediately. The front-of-queue push and the
    /// captured active-turn id happen under one `state` lock, so no drain can
    /// pop an older queued turn between the push and the stop.
    pub async fn submit_send_now(&self, spec: SubmitSpec) -> SubmitResult {
        let SubmitSpec {
            message,
            attachments,
            mentions,
            system_prompt,
            fork_from_chat_id,
            client_message_id,
            mut comments,
        } = spec;
        if let Some(steered) = self
            .try_steer(
                &message,
                &attachments,
                &mentions,
                &client_message_id,
                comments.as_ref(),
            )
            .await
        {
            return steered;
        }

        if let Some(sp) = system_prompt {
            let _ = std::fs::create_dir_all(&self.0.data_dir);
            let _ = std::fs::write(&self.0.system_prompt_file, sp);
        }

        let turn_id = new_uuid_v4();
        let mut stranded = None;
        let (queue_position, active_turn_to_stop, dispatch_now) = {
            let mut s = self.0.state.lock().unwrap();
            // As in `enqueue_full`: a released session never drains this turn.
            if self.is_released() {
                stranded = comments.take().map(|c| c.send_id);
            }
            s.dev_held = false;
            // Nothing running and nothing ahead: the drain kicked below pops
            // this turn at once, so it must not be broadcast as queued.
            let dispatch_now = !s.running && s.queue.is_empty();
            let order = s.enqueue_counter;
            s.enqueue_counter += 1;
            s.last_busy_at = std::time::Instant::now();
            s.queue.push_front(QueuedTurn {
                turn_id: turn_id.clone(),
                enqueue_order: order,
                raw_message: message,
                attachments,
                fork_from_chat_id,
                mentions,
                silent: false,
                comments,
                client_message_id,
            });
            // With a turn active this is next in line (position 1); otherwise
            // the drain started below picks it up immediately (position 0).
            let queue_position = usize::from(s.running);
            let active_turn_to_stop = s.active_turn.as_ref().map(|t| t.turn_id.clone());
            (queue_position, active_turn_to_stop, dispatch_now)
        };
        self.cancel_sends(stranded);
        if dispatch_now && active_turn_to_stop.is_none() {
            // No meta for a turn that is dispatched immediately (same contract
            // as `enqueue_full`): emitting here would list it in
            // `queued_turn_ids` (idle, position 0) until the drain popped it,
            // drawing a transient "Queued" row. Emit only if no drain took it.
            self.kick_drain();
            if !self.0.state.lock().unwrap().running {
                self.emit_meta();
            }
        } else {
            self.emit_meta();
            if let Some(target) = active_turn_to_stop {
                self.stop_active_turn(Some(&target));
            }
            self.kick_drain();
        }
        SubmitResult {
            turn_id,
            queue_position,
            delivery: SubmitDelivery::Queued,
        }
    }

    /// Steer queued turns into the running turn, head first, as soon as its
    /// prompt is dispatched (and again whenever a new head becomes eligible,
    /// via `ActiveTurn::steer_wake`). Runs on the drain task (inside
    /// `run_one_turn`'s `select!`), so `drain_loop` cannot pop concurrently.
    /// The head stays IN the queue during the RPC and is removed by id only
    /// after `Injected`. Stops at the first ineligible/failed head (FIFO).
    ///
    /// The steer outcome is ALWAYS awaited (bounded by `STEER_RPC_TIMEOUT`),
    /// even if the turn is cancelled meanwhile: the agent receives the message
    /// as soon as the request is written, so abandoning the RPC and re-running
    /// the head would deliver it twice. While the RPC is in flight the head is
    /// `steering_turn_id`: cancel/edit of it report not-found, and an
    /// `abort_and_drain` that clears the queue still gets its user row emitted
    /// after `Injected`, so the transcript matches what the agent got.
    ///
    /// `PromptRequired` is retried (`STEER_PROMPT_REQUIRED_TRIES`, backoff
    /// `STEER_RETRY_BACKOFF`) because the dispatch callback fires before
    /// `session/prompt` is necessarily written. If all fail the head stays
    /// queued and runs at turn end.
    ///
    /// Head-only exclusions: attachments (steer carries text blocks only),
    /// fork turns (need a fresh harness session) and heads whose text resolves
    /// a skill invocation (the head is resolved first, and only a head with no
    /// resolved invocation is steered, as plain text).
    pub(super) async fn steer_queued_head(&self, cancel: &tokio_util::sync::CancellationToken) {
        use crate::acp_transport::SteerOutcome;
        use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
        let mut prompt_required_tries = 0u32;
        loop {
            if self.is_released() {
                return;
            }
            let (head, conn, catalog) = {
                let mut s = self.0.state.lock().unwrap();
                let head = s.queue.front().cloned();
                match head {
                    Some(h)
                        if self.can_steer_now(&s)
                            && h.attachments.is_empty()
                            && h.fork_from_chat_id.is_none()
                            && !mentions_block_steer(&h.mentions) =>
                    {
                        let cmds = s.commands.clone().unwrap_or_default();
                        let conn = s.connection.clone();
                        // Mark BEFORE releasing the lock so cancel/edit can
                        // never slip between eligibility and the RPC.
                        s.steering_turn_id = Some(h.turn_id.clone());
                        (h, conn, cmds)
                    }
                    _ => return,
                }
            };
            let Some(conn) = conn else {
                self.end_steer_attempt(&head);
                return;
            };
            let merged = crate::skill_resolution::get_merged_skill_catalog(&catalog);
            let resolved =
                crate::skill_resolution::resolve_skill_invocations(&head.raw_message, &merged);
            if !resolved.skill_invocations.is_empty() {
                self.end_steer_attempt(&head);
                return;
            }

            // `head.raw_message` is wire-form (skill grammar). Steering bypasses
            // the drain, so convert to plain agent-facing text here, exactly
            // once. No invocation resolved, so `resolved.message` is just the
            // unescaped text (unresolved tokens degrade to `/name args`,
            // matching what a normal turn delivers). Stored/echoed text stays
            // wire-form.
            let text = match &head.comments {
                Some(comments) => self.append_comment_block(resolved.message, comments).await,
                None => resolved.message,
            };
            let blocks = vec![ContentBlock::Text(TextContent::new(text))];
            let outcome = tokio::time::timeout(STEER_RPC_TIMEOUT, conn.steer(blocks))
                .await
                .unwrap_or(SteerOutcome::Unsupported);

            match outcome {
                SteerOutcome::Injected => {
                    // Take the head out by id. It may be gone already (the
                    // queue was cleared by `abort_and_drain` mid-RPC): the
                    // agent still got the text, so emit its row regardless.
                    {
                        let mut s = self.0.state.lock().unwrap();
                        s.steering_turn_id = None;
                        if let Some(i) = s.queue.iter().position(|t| t.turn_id == head.turn_id) {
                            s.queue.remove(i);
                        }
                        Self::sync_idle_state_inner(&mut s);
                    }
                    // Sent before anything else: the agent may answer at once.
                    let persisted = self.emit_turn_row(&head);
                    self.settle_steered(head.comments.as_ref(), &head.turn_id, persisted)
                        .await;
                    self.emit_meta();
                    prompt_required_tries = 0;
                }
                SteerOutcome::PromptRequired => {
                    self.end_steer_attempt(&head);
                    prompt_required_tries += 1;
                    if prompt_required_tries >= STEER_PROMPT_REQUIRED_TRIES {
                        return;
                    }
                    tokio::select! {
                        biased;
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(STEER_RETRY_BACKOFF) => {}
                    }
                }
                SteerOutcome::Unsupported => {
                    self.end_steer_attempt(&head);
                    return;
                }
            }
        }
    }

    /// A steer that did not inject: the head is still queued and keeps its
    /// send. If the queue was cleared meanwhile, the turn is dropped for good,
    /// so its comments go back to drafts.
    fn end_steer_attempt(&self, head: &QueuedTurn) {
        let gone = {
            let mut s = self.0.state.lock().unwrap();
            s.steering_turn_id = None;
            !s.queue.iter().any(|t| t.turn_id == head.turn_id)
        };
        if gone {
            self.cancel_sends(head.comments.as_ref().map(|c| c.send_id.clone()));
        }
    }

    /// Abort the active turn AND clear the queue + holds (Decision 13/A5).
    /// Sets the FIX-G latch so the notice slot does not fire immediately.
    ///
    /// The comments of anything it clears go back to drafts (cancel is
    /// idempotent, so a turn `release()`'s sweep already handled is a no-op).
    pub fn abort_and_drain(&self) {
        let (cancel, dropped) = {
            let mut s = self.0.state.lock().unwrap();
            // A turn being steered right now is settled by its steer's outcome.
            let dropped: Vec<String> = s
                .queue
                .iter()
                .filter(|t| s.steering_turn_id.as_deref() != Some(t.turn_id.as_str()))
                .chain(s.holds.values().map(|h| &h.turn))
                .filter_map(|t| t.comments.as_ref().map(|c| c.send_id.clone()))
                .collect();
            s.dev_held = false;
            s.queue.clear();
            s.holds.clear();
            // Kill live PIDs BEFORE aborting — must freeze the process tree
            // while ancestry is intact (a killed parent reparents to init).
            for pid in s.live_pids.iter().copied().collect::<Vec<_>>() {
                super::pids::kill_process_tree(std::iter::once(pid));
            }
            s.live_pids.clear();
            s.aborted_since_last_drain = true; // FIX-G
            let c = s.active_turn.take().map(|t| t.cancel);
            s.turn_state = TurnState::Idle;
            (c, dropped)
        };
        if let Some(c) = cancel {
            c.cancel();
        }
        self.cancel_sends(dropped);
        self.emit_meta();
    }

    /// Stop the active turn only, keeping queued turns (Decision 8).
    /// If `expected` is Some, aborts only if the active turn matches that turn id.
    /// Returns true when there was an active turn to abort.
    ///
    /// Note: `aborted_since_last_drain` (which defers notice slots until user interaction)
    /// is set only when an active turn is actually cancelled, preventing a stale stop from
    /// inadvertently holding back subsequent notice slots.
    pub fn stop_active_turn(&self, expected: Option<&str>) -> bool {
        let mut s = self.0.state.lock().unwrap();
        if s.dev_held {
            // Dev-held (seeded `working`, no real turn): Stop just drops the held overlay.
            s.dev_held = false;
            // The stored `working` was seeded, never owned by a turn: settle it through the same
            // decider a real Stop ends in (`reconcile_lifecycle_locked` -> `waiting_for_human`),
            // announcing the owed turn end like a finished turn. No second lifecycle writer.
            s.turn_end_unannounced = true;
            drop(s);
            self.emit_meta();
            self.spawn_reconcile();
            return true;
        }
        if expected.is_none() {
            self.0.permissions.cancel_all();
        }
        if !s.running {
            return false;
        }
        let Some(active) = &s.active_turn else {
            return false;
        };
        if let Some(expected_id) = expected {
            if active.turn_id != expected_id {
                return false;
            }
            self.0.permissions.cancel_all();
        }
        let cancel = active.cancel.clone();

        // If there's an ACP connection: cancel only the in-flight prompt,
        // never kill the process group (Decision 3).
        let has_connection = s.connection.as_ref().map_or(false, |c| c.is_alive());
        if !has_connection {
            // Legacy per-turn spawn: kill the whole descendant tree.
            for pid in s.live_pids.iter().copied().collect::<Vec<_>>() {
                super::pids::kill_process_tree(std::iter::once(pid));
            }
        } else if let Some(conn) = &s.connection {
            conn.cancel_active_prompt();
        }
        s.aborted_since_last_drain = true; // FIX-G
        cancel.cancel();
        true
    }

    /// Cancel ONE not-yet-started turn by id (queued OR held). Emits the
    /// `cancelled: true` user event for that turn — post-fix it is the ONLY
    /// persisted row for this turnId (there is no enqueue-time row to supersede;
    /// see Decision 7).
    pub fn cancel_queued_turn(&self, turn_id: &str) -> bool {
        // Capture the turn before removal so we can re-emit.
        let removed = {
            let mut s = self.0.state.lock().unwrap();
            if s.steering_turn_id.as_deref() == Some(turn_id) {
                return false; // being delivered to the agent right now
            }
            let in_queue = s.queue.iter().position(|t| t.turn_id == turn_id);
            let from_queue = if let Some(idx) = in_queue {
                Some(s.queue.remove(idx).unwrap())
            } else {
                None
            };
            let from_hold = s.holds.remove(turn_id).map(|h| h.turn);
            from_queue.or(from_hold)
        };

        if let Some(turn) = removed {
            self.emit_user_event(
                turn_id,
                &turn.raw_message,
                &turn.attachments,
                EmitUserEventOpts {
                    cancelled: true,
                    mentions: turn.mentions.clone(),
                    client_message_id: turn.client_message_id.clone(),
                    ..Default::default()
                },
            );
            self.cancel_sends(turn.comments.map(|c| c.send_id));
            {
                let mut s = self.0.state.lock().unwrap();
                Self::sync_idle_state_inner(&mut s);
            }
            self.emit_meta();
            self.wake_steer();
            true
        } else {
            false
        }
    }

    /// Persist a `cancelled` event for every turn currently queued or held,
    /// WITHOUT touching `s.queue`/`s.holds` — `abort_and_drain` (called right
    /// after this, from `release()`) does the actual clearing. Must run BEFORE
    /// the `released` latch goes up, or `persist_event` silently no-ops every
    /// emit here (mod.rs) and the text is lost with no error.
    ///
    /// Their comments go back to drafts (this sweep can run twice).
    pub fn cancel_all_pending_turns(&self) {
        let (dropped, steering): (Vec<QueuedTurn>, Option<String>) = {
            let s = self.0.state.lock().unwrap();
            let turns = s
                .queue
                .iter()
                .cloned()
                .chain(s.holds.values().map(|h| h.turn.clone()))
                .collect();
            (turns, s.steering_turn_id.clone())
        };
        for t in &dropped {
            self.emit_user_event(
                &t.turn_id,
                &t.raw_message,
                &t.attachments,
                EmitUserEventOpts {
                    cancelled: true,
                    mentions: t.mentions.clone(),
                    client_message_id: t.client_message_id.clone(),
                    ..Default::default()
                },
            );
        }
        // As in `abort_and_drain`: a turn being steered is settled by its outcome.
        self.cancel_sends(
            dropped
                .into_iter()
                .filter(|t| steering.as_deref() != Some(t.turn_id.as_str()))
                .filter_map(|t| t.comments.map(|c| c.send_id)),
        );
    }

    /// Withdraw a queued turn into the editing hold. Returns the draft content
    /// or `None` if the turn is not in the queue. Idempotent for already-held
    /// turns (returns the held content, no double-hold).
    pub fn begin_edit_queued_turn(&self, turn_id: &str) -> Option<BeginEdit> {
        let mut s = self.0.state.lock().unwrap();
        if s.steering_turn_id.as_deref() == Some(turn_id) {
            return None; // being delivered to the agent right now
        }
        // Already held — idempotent re-acquire.
        if let Some(held) = s.holds.get(turn_id) {
            return Some(BeginEdit {
                message: held.turn.raw_message.clone(),
                attachments: held.turn.attachments.clone(),
                mentions: held.turn.mentions.clone(),
                queue_index: held.ahead_ids.len(),
                comments: held.turn.comments.clone(),
            });
        }
        let idx = s.queue.iter().position(|t| t.turn_id == turn_id)?;
        let ahead_ids: Vec<String> = s
            .queue
            .iter()
            .take(idx)
            .map(|t| t.turn_id.clone())
            .collect();
        let turn = s.queue.remove(idx).unwrap();
        let out = BeginEdit {
            message: turn.raw_message.clone(),
            attachments: turn.attachments.clone(),
            mentions: turn.mentions.clone(),
            queue_index: idx,
            comments: turn.comments.clone(),
        };
        s.holds
            .insert(turn_id.to_string(), super::HeldTurn { turn, ahead_ids });
        Self::sync_idle_state_inner(&mut s);
        drop(s);
        self.emit_meta();
        Some(out)
    }

    /// Re-enqueue a held turn after editing. Re-derives insert position from
    /// `ahead_ids` (robust to cancels/promotes that happened during the edit).
    /// Comments the turn carries are kept.
    pub fn resubmit_queued_turn(
        &self,
        turn_id: &str,
        message: String,
        attachments: Vec<Attachment>,
        mentions: Vec<Mention>,
        edited: bool,
    ) -> bool {
        self.resubmit_queued_turn_with(turn_id, message, attachments, mentions, edited, true)
    }

    /// [`resubmit_queued_turn`](Self::resubmit_queued_turn) choosing what happens
    /// to the turn's comments: `keep_comments == false` drops them from the turn
    /// and cancels the send.
    pub fn resubmit_queued_turn_with(
        &self,
        turn_id: &str,
        message: String,
        attachments: Vec<Attachment>,
        mentions: Vec<Mention>,
        edited: bool,
        keep_comments: bool,
    ) -> bool {
        let mut s = self.0.state.lock().unwrap();
        if s.steering_turn_id.as_deref() == Some(turn_id) {
            return false;
        }
        let Some(held) = s.holds.remove(turn_id) else {
            return false;
        };
        let mut turn = held.turn;

        if edited {
            turn.raw_message = message.clone();
            turn.attachments = attachments.clone();
            turn.mentions = mentions;
        }
        let dropped = if keep_comments {
            None
        } else {
            turn.comments.take()
        };

        let insert_at = Self::insert_position_after_ahead_ids(&s.queue, &held.ahead_ids);
        s.queue.insert(insert_at, turn);
        Self::sync_idle_state_inner(&mut s);
        drop(s);

        self.cancel_sends(dropped.map(|c| c.send_id));
        self.emit_meta();
        self.wake_steer();
        self.kick_drain();
        true
    }

    /// Re-run queue-head steering on the active turn (no-op unless its prompt
    /// is in flight): a cancel/resubmit may have exposed a new eligible head.
    fn wake_steer(&self) {
        let wake = {
            let s = self.0.state.lock().unwrap();
            s.active_turn
                .as_ref()
                .filter(|t| t.prompt_dispatched)
                .map(|t| t.steer_wake.clone())
        };
        if let Some(w) = wake {
            w.notify_one();
        }
    }

    /// Edit an already-ANSWERED turn → fork (R3.1/R3.4/R3.5). Truncates the
    /// branch at turn N's first logSeq (rows onwards → superseded), then
    /// enqueues a new turn with `fork_from_chat_id = agentChatId`.
    pub fn fork_turn(
        &self,
        from_turn_id: &str,
        message: String,
        attachments: Vec<Attachment>,
    ) -> ForkResult {
        self.fork_turn_with_comments(from_turn_id, message, attachments, None)
    }

    /// [`fork_turn`](Self::fork_turn) with comments of its own send. Never
    /// steered.
    pub fn fork_turn_with_comments(
        &self,
        from_turn_id: &str,
        message: String,
        attachments: Vec<Attachment>,
        comments: Option<SentComments>,
    ) -> ForkResult {
        // One lease so both reads share a single open.
        let lease = self.lease_store().ok();
        let fork_seq = self.with_store(|st| st.first_seq_of_turn(from_turn_id), None);
        let Some(fork_seq) = fork_seq else {
            return ForkResult::NotFound;
        };
        let superseded_turn_ids =
            self.with_store(|st| st.mark_superseded_from(fork_seq), Vec::new());
        drop(lease);
        // Comments carried by a superseded turn no longer have one to show.
        self.comments_turn_ended();
        self.rebuild_meta_from_transcript();
        // State.plan was read by nothing above and is untouched by the rebuild,
        // so `clear_plan` sees the pre-fork plan: it appends an empty row only
        // when one was set (no prior plan => no row).
        self.clear_plan();

        let agent_chat_id = self.0.state.lock().unwrap().session.agent_chat_id.clone();
        let result = self.enqueue_full(EnqueueSpec {
            message,
            attachments,
            fork_from_chat_id: agent_chat_id,
            comments,
            ..Default::default()
        });
        ForkResult::Ok {
            turn_id: result.turn_id,
            superseded_turn_ids,
        }
    }

    /// Splice a queued turn to the front and abort the active turn so it runs
    /// next immediately ("Send now" / promote).
    pub fn promote_queued_turn(&self, turn_id: &str) -> bool {
        let active_turn_to_stop = {
            let mut s = self.0.state.lock().unwrap();
            let Some(idx) = s.queue.iter().position(|t| t.turn_id == turn_id) else {
                return false;
            };
            if idx > 0 {
                let turn = s.queue.remove(idx).unwrap();
                s.queue.push_front(turn);
                // hold the lock here only for the reorder; drop before emit_meta
            }
            s.active_turn.as_ref().map(|t| t.turn_id.clone())
        };
        self.emit_meta();
        if let Some(target) = active_turn_to_stop {
            self.stop_active_turn(Some(&target));
        }
        self.kick_drain();
        true
    }

    /// Fire the drain loop if not already running and there is work to do.
    pub fn kick_drain(&self) {
        if self.is_released() {
            return;
        }
        let should_start = {
            let mut s = self.0.state.lock().unwrap();
            // Re-check `is_released()` INSIDE the `state` lock, not just the
            // fast-path check above: `release()` latches `released` (under the
            // `store` lock) strictly before it ever takes `state`
            // (`Inner::store`/`Inner::released` doc comment), so a caller that
            // wins `state` here after the latch is guaranteed to observe it.
            // Without this recheck, a `kick_drain` that raced past the
            // fast-path check just before `release()` latched could still win
            // `state`, set `running = true`, and spawn a `drain_loop` on an
            // already-released session — whose turn could then run to
            // completion (spawning a real CLI process) after `release()` has
            // already returned and torn the session down.
            if s.running || self.is_released() {
                return;
            }
            let has_work = !s.queue.is_empty() || s.notice_slot.is_some() || s.promoted_notice;
            if !has_work {
                return;
            }
            // Atomically mark running=true BEFORE spawning (no race between check
            // and spawn where a second caller could also spawn).
            s.running = true;
            // A real drain owns the lifecycle now: close any out-of-band
            // window so its quiet timer can never write over the drain. (Task
            // grace is irrelevant while `running`: reconcile no-ops.)
            s.bg_working = false;
            s.bg_gen += 1;
            // Signal not-idle while still holding the `state` lock, so a draining
            // loop's final idle signal (which checks `running` under the same lock)
            // can never overwrite this with a stale "idle". `send_replace`, not
            // `send`: `watch::Sender::send` is a no-op when no receiver is
            // subscribed (the common case — nobody calls `settled()` until later),
            // which left the value stuck at "idle" and made `settled()` return
            // immediately.
            self.0.drain_tx.send_replace(false);
            true
        };
        if should_start {
            let this = self.clone();
            tokio::spawn(async move {
                this.drain_loop().await;
            });
        }
    }

    /// Recompute the global turn-state from the queue when no turn is running.
    #[allow(dead_code)]
    pub(super) fn sync_idle_state(s: &mut State) {
        Self::sync_idle_state_inner(s);
    }

    fn sync_idle_state_inner(s: &mut State) {
        if s.running {
            return;
        }
        s.turn_state = if s.queue.is_empty() {
            TurnState::Idle
        } else {
            TurnState::Queued
        };
    }

    /// Re-derive the insertion index AFTER the last entry in `ahead_ids` that
    /// is still present in `queue` (or 0 if none remain).
    pub fn insert_position_after_ahead_ids(
        queue: &std::collections::VecDeque<QueuedTurn>,
        ahead_ids: &[String],
    ) -> usize {
        let mut last_pos = 0usize;
        for (i, t) in queue.iter().enumerate() {
            if ahead_ids.contains(&t.turn_id) {
                last_pos = i + 1;
            }
        }
        last_pos.min(queue.len())
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// File mentions add no `[Mentions:]` block, so only non-file (incl. unknown)
/// mentions prevent a steer.
fn mentions_block_steer(mentions: &[Mention]) -> bool {
    mentions.iter().any(|m| m.kind != MentionKind::File)
}
