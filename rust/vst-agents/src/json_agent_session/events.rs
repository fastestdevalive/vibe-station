//! `JsonAgentSession` event-handling methods — handle_event,
//! handle_out_of_band_event, new_event, emit_user_event, update_turn_state.
//!
//! **Invariant:** `agentChatId` capture happens on `session_init` only
//! (write-once; native plugins are synced in `connection.rs` /
//! `model_race.rs::native_id_sync`);
//! a no-real-usage turn must not clobber `usage` — the `has_real_usage` gate
//! is a load-bearing check (per the TS doc comment on that function).

use vst_store::transcript::cap_tool_result_content;
use vst_types::{Mention, NormalizedEvent, NormalizedEventKind, Role, TurnState};

use super::{now_ms, JsonAgentSession};

impl JsonAgentSession {
    /// Handle an in-band stream event from the active ACP turn. Updates
    /// in-memory state and persists to the transcript.
    pub async fn handle_event(&self, ev: &mut NormalizedEvent) {
        // Plan rows have their own writer (dedupe, projection, no turn state).
        if ev.kind == NormalizedEventKind::Plan {
            self.ingest_plan(ev, true);
            return;
        }

        // Session-init: capture model and agentChatId (write-once for chatId).
        if ev.kind == NormalizedEventKind::SessionInit {
            if let Some(m) = &ev.model {
                let mut s = self.0.state.lock().unwrap();
                s.model = Some(m.clone());
            }
            // Capture agentChatId: first time, OR if this is a fork turn.
            let ev_chat_id = ev.agent_chat_id.clone();
            let should_capture = {
                let s = self.0.state.lock().unwrap();
                if let Some(ref eid) = ev_chat_id {
                    let different = s.session.agent_chat_id.as_deref() != Some(eid.as_str());
                    different
                        && (s.session.agent_chat_id.is_none()
                            || s.active_fork_from_chat_id.is_some())
                } else {
                    false
                }
            };
            if should_capture {
                if let Some(chat_id) = ev_chat_id {
                    {
                        let mut s = self.0.state.lock().unwrap();
                        s.session.agent_chat_id = Some(chat_id.clone());
                    }
                    self.persist_chat_id(chat_id).await;
                }
            }
        }

        // Update model from any event that carries it.
        if let Some(m) = &ev.model {
            let mut s = self.0.state.lock().unwrap();
            s.model = Some(m.clone());
        }

        let telemetry_usage = ev.usage.clone();
        if has_real_usage(ev.usage.as_ref()) {
            self.merge_usage_into_state(ev);
        }

        // commands_update: full-replace (never merge).
        if ev.kind == NormalizedEventKind::CommandsUpdate {
            let cmds = ev.commands.clone();
            let mut s = self.0.state.lock().unwrap();
            s.commands = cmds;
        }

        cap_tool_result_content(ev);
        let persisted = self.persist_event_checked(ev);
        if persisted {
            // Update usage only for turns that actually made a model call (hasRealUsage gate).
            if has_real_usage(telemetry_usage.as_ref()) {
                if self.0.plugin.codex_telemetry() {
                    if let Some(usage) = telemetry_usage.as_ref() {
                        // ACP total tokens are not proven to be context occupancy.
                        let used = None;
                        let mut state = self.0.state.lock().unwrap();
                        if state.codex_telemetry_enabled {
                            state.token_ledger.observe(usage, used);
                        }
                    }
                }
            }

            // Only protocol error/status events are considered; assistant and
            // user text can quote diagnostics without being diagnostic evidence.
            if self.0.plugin.codex_telemetry()
                && matches!(
                    ev.kind,
                    NormalizedEventKind::Error | NormalizedEventKind::Status
                )
            {
                let mut state = self.0.state.lock().unwrap();
                if state.codex_telemetry_enabled {
                    if let Some(text) = ev.text.as_deref() {
                        state.codex_diagnostic = crate::codex_telemetry::classify_diagnostic(text);
                    }
                }
            }

            if self.0.plugin.codex_telemetry() {
                let snapshot = {
                    let state = self.0.state.lock().unwrap();
                    state.codex_telemetry_enabled.then(|| {
                        let ledger = &state.token_ledger;
                        vst_store::transcript::CodexTelemetry {
                            input: ledger.input,
                            cached_read: ledger.cached_read,
                            cached_write: ledger.cached_write,
                            output: ledger.output,
                            context_window: ledger.context_window,
                            remaining: ledger.remaining,
                            burn: ledger.burn,
                            projected_turns: ledger.projected_turns,
                            hit_rate: ledger.hit_rate,
                            diagnostic: state.codex_diagnostic,
                        }
                    })
                };
                if let Some(snapshot) = snapshot {
                    self.with_store(
                        |store| {
                            if let Err(error) = store.set_codex_telemetry(&snapshot) {
                                tracing::warn!(%error, "telemetry write failed");
                            }
                        },
                        (),
                    );
                }
            }
        }
        self.0.stream.emit_message(ev);
        self.update_turn_state(ev.kind);
        self.note_activity(ev);
        self.note_artifacts(ev);
        self.emit_meta();
        self.0.tasks.observe(ev);
        self.plan_from_tool_call(ev, true);
    }

    /// Merge a usage-bearing event into `state.usage`, preserving the
    /// context-window/cost snapshot across the end-of-turn merge. Shared by
    /// `handle_event` (in-band) and `ingest_out_of_band_update` (out-of-band).
    /// Mutates `ev.usage` so the merged value is what gets persisted/broadcast.
    pub(super) fn merge_usage_into_state(&self, ev: &mut NormalizedEvent) {
        let mut usage = ev.usage.clone();
        let mut s = self.0.state.lock().unwrap();
        if let (Some(new), Some(old)) = (usage.as_mut(), s.usage.as_ref()) {
            if new.context_window.is_none() && old.context_window.is_some() {
                if old.total_tokens > 0 {
                    // A real mid-turn window snapshot exists. The
                    // end-of-turn `totalTokens` is accumulated across ALL
                    // API calls in the turn (inflated: 500k on a 50k
                    // context reads "250%"). Keep the window fill from
                    // the snapshot and copy only the input/output/cache
                    // breakdown.
                    new.total_tokens = old.total_tokens;
                    new.context_window = old.context_window;
                    new.cost_usd = new.cost_usd.or(old.cost_usd);
                }
                // old.total_tokens == 0 (compaction/zero snapshot): don't
                // pair the end-of-turn total with a window it wasn't
                // measured against — skip window inheritance entirely.
            } else {
                // No window conflict — safely inherit window/cost from the
                // stored snapshot.
                new.context_window = new.context_window.or(old.context_window);
                new.cost_usd = new.cost_usd.or(old.cost_usd);
            }
        }
        s.usage = usage.clone();
        // The merged usage (with context_window/cost preserved) must be
        // what gets persisted and broadcast — otherwise the restart
        // paths (build_meta_from_transcript, TranscriptStore::last_meta)
        // rebuild from the unmerged event and lose window/cost.
        ev.usage = usage;
    }

    /// Handle an out-of-band (subagent task-notification) event. Does NOT call
    /// `update_turn_state`; the lifecycle axis is driven by
    /// `note_background_activity` (background.rs), never `turn_state`.
    ///
    /// Content kinds (Text/Thinking/ToolUse/ToolResult/Status) land
    /// here; usage and commands updates are classified in
    /// `ingest_out_of_band_update` (Decision 3) and never reach this method.
    ///
    /// **Deadlock trap:** `new_event` locks `self.0.state`, so the burst-id
    /// decision (`is_new_burst` + the turn id) is computed under the existing
    /// lock block, the lock is dropped, and ONLY THEN is the burst-start
    /// status event built and persisted.
    pub fn handle_out_of_band_event(&self, mut ev: NormalizedEvent) {
        if self.is_released() {
            return;
        }

        // Mint a burst-stable turnId. A burst is a sequence of notifications
        // within OUT_OF_BAND_BURST_GAP_MS of each other. A real turn starting
        // clears the id (in run_one_turn).
        let now = now_ms();
        let (is_new_burst, turn_id) = {
            let mut s = self.0.state.lock().unwrap();
            let new_burst = s.out_of_band_turn_id.is_none()
                || now.saturating_sub(s.out_of_band_last_at_ms) > super::OUT_OF_BAND_BURST_GAP_MS;
            if new_burst {
                s.out_of_band_turn_id = Some(format!("notif-{}", crate::util::new_uuid_v4()));
            }
            s.out_of_band_last_at_ms = now;
            s.last_busy_at = std::time::Instant::now();
            (new_burst, s.out_of_band_turn_id.clone())
        };

        // First event of a new burst: persist + emit a visible Status marker so
        // the autonomous block is identifiable in Rich Chat. Built AFTER the
        // lock block above (new_event takes the state lock).
        if is_new_burst {
            let mut status_ev = NormalizedEvent::default();
            status_ev.turn_id = turn_id.clone();
            status_ev.text = Some("Agent resumed work on its own".to_string());
            let mut status_ev = self.new_event(NormalizedEventKind::Status, &mut status_ev);
            self.persist_event(&mut status_ev);
            self.0.stream.emit_message(&status_ev);
        }

        ev.turn_id = turn_id;
        cap_tool_result_content(&mut ev);
        self.persist_event(&mut ev);
        self.0.stream.emit_message(&ev);
        self.note_background_activity(&ev);
        self.0.tasks.observe_out_of_band(&ev);
        self.note_artifacts(&ev);
        self.plan_from_tool_call(&ev, false);
    }

    /// Create a new `NormalizedEvent` stamped with the session's id, cli, and
    /// current timestamp.
    pub(super) fn new_event(
        &self,
        kind: NormalizedEventKind,
        ev: &mut NormalizedEvent,
    ) -> NormalizedEvent {
        let session_id = self.0.state.lock().unwrap().session.id.clone();
        ev.id = crate::util::new_uuid_v4();
        ev.session_id = session_id;
        ev.ts = crate::util::now_iso_8601();
        ev.kind = kind;
        ev.provider = self.0.cli;
        ev.clone()
    }

    /// Synthesize + persist the daemon-owned `user` event for a new turn.
    /// Returns whether the row reached the transcript (`false` once the session
    /// is released or its store is closed).
    pub(super) fn emit_user_event(
        &self,
        turn_id: &str,
        message: &str,
        attachments: &[vst_types::Attachment],
        opts: EmitUserEventOpts,
    ) -> bool {
        let mut ev = NormalizedEvent::default();
        ev.turn_id = Some(turn_id.to_string());
        ev.role = Some(Role::User);
        ev.text = Some(message.to_string());
        if !attachments.is_empty() {
            ev.attachments = Some(attachments.to_vec());
        }
        if !opts.mentions.is_empty() {
            ev.mentions = Some(opts.mentions.clone());
        }
        if opts.edited {
            ev.edited = Some(true);
        }
        if opts.cancelled {
            ev.cancelled = Some(true);
        }
        if opts.silent {
            ev.silent = Some(true);
        }
        ev.client_message_id = opts.client_message_id;
        // Never set on a cancelled row: the comments went back to the panel.
        if !opts.cancelled {
            ev.review = opts.review;
        }
        let mut ev = self.new_event(NormalizedEventKind::User, &mut ev);
        let persisted = self.persist_event_checked(&mut ev);
        self.0.stream.emit_message(&ev);
        if persisted && vst_types::plan_turn_counts(&ev) {
            self.note_plan_user_turn(&ev);
        }
        persisted
    }

    /// Transition `turn_state` based on the kind of an in-band event.
    pub(super) fn update_turn_state(&self, kind: NormalizedEventKind) {
        let ts = match kind {
            NormalizedEventKind::Thinking => TurnState::Thinking,
            NormalizedEventKind::Text => TurnState::Responding,
            NormalizedEventKind::ToolUse => TurnState::Tool,
            NormalizedEventKind::Result => TurnState::Idle,
            NormalizedEventKind::Error => TurnState::Error,
            _ => return, // session_init / tool_result / usage / user / status — no transition
        };
        let mut s = self.0.state.lock().unwrap();
        s.turn_state = ts;
    }
}

/// Options for `emit_user_event`.
#[derive(Default)]
pub(super) struct EmitUserEventOpts {
    pub edited: bool,
    pub cancelled: bool,
    pub silent: bool,
    pub mentions: Vec<Mention>,
    /// The comments this turn carries (snapshot persisted on the row).
    pub review: Option<vst_types::review::ReviewRecord>,
    /// Echo of the sender's `clientMessageId`.
    pub client_message_id: Option<String>,
}

/// True when a usage record reflects a real model call (not a slash-command
/// that returned totalTokens: 0). A mid-turn context-window snapshot with
/// `used == 0` still carries the window/cost the status bar needs, so it
/// passes the gate too. Load-bearing — porting the TS's own
/// `hasRealUsage` doc-commented helper exactly.
pub(super) fn has_real_usage(usage: Option<&vst_types::UsageInfo>) -> bool {
    usage.map_or(false, |u| u.total_tokens > 0 || u.context_window.is_some())
}
