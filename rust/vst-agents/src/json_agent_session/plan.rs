//! Plan capture for a Rich Chat session — the ONE writer of `State.plan` and of
//! `plan` transcript rows (one writer so the live meta and the stored
//! transcript can never disagree).
//!
//! A `plan` row is persisted only when the entries differ from the last
//! persisted top-level plan (claude re-sends identical snapshots). A plan that
//! carries a `parent_tool_use_id` (a subagent's) is persisted, deduped per
//! parent, but never becomes `SessionMeta.plan`. A plan NEVER touches the
//! lifecycle axis: the out-of-band path only extends an already open working
//! window / burst, it never opens one and writes no "resumed work" marker.
//!
//! Compare + persist + set all happen under `PlanCapture::gate`, so two
//! concurrent ingests cannot both pass the dedupe. Lock order: `gate`, then
//! the store lock or the `state` lock (each taken briefly, never together).
//! Plan text is never logged (ids and counts only).

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Duration;

use tokio::time::Instant;
use vst_types::{plan_projection, NormalizedEvent, NormalizedEventKind, PlanEntryRecord, Role};

use super::{
    now_ms, JsonAgentSession, BACKGROUND_HEARTBEAT_CAP_MS, BACKGROUND_QUIET_MS,
    OUT_OF_BAND_BURST_GAP_MS,
};
use crate::normalize::plan_summary_text;
use crate::tool_call_tracker::ToolCallTracker;

/// Most subagent parents whose last plan is remembered for dedupe.
const MAX_SUBAGENT_MEMO: usize = 64;

/// Per-parent last plan of subagents, bounded FIFO.
#[derive(Default)]
struct SubagentMemo {
    order: VecDeque<String>,
    last: HashMap<String, Vec<PlanEntryRecord>>,
}

impl SubagentMemo {
    fn unchanged(&self, parent: &str, entries: &[PlanEntryRecord]) -> bool {
        match self.last.get(parent) {
            Some(prev) => prev.as_slice() == entries,
            None => entries.is_empty(),
        }
    }

    fn remember(&mut self, parent: &str, entries: Vec<PlanEntryRecord>) {
        if self.last.insert(parent.to_string(), entries).is_none() {
            self.order.push_back(parent.to_string());
            while self.order.len() > MAX_SUBAGENT_MEMO {
                if let Some(old) = self.order.pop_front() {
                    self.last.remove(&old);
                }
            }
        }
    }

    fn clear(&mut self) {
        self.order.clear();
        self.last.clear();
    }
}

/// Plan capture state of one session (lives on `Inner`).
#[derive(Default)]
pub(crate) struct PlanCapture {
    /// Serialises compare + persist + set of every plan write.
    gate: Mutex<()>,
    subagents: Mutex<SubagentMemo>,
    /// Own tool-call merge state (separate from the artifacts tracker, which
    /// bails without a sink) for harnesses whose todo feed is a tool.
    tracker: Mutex<ToolCallTracker>,
}

impl JsonAgentSession {
    /// Ingest one plan event. `in_band` = it arrived inside an active turn;
    /// otherwise it is out-of-band (heartbeat-only, see module docs).
    pub(super) fn ingest_plan(&self, ev: &mut NormalizedEvent, in_band: bool) {
        if self.is_released() {
            return;
        }
        let _gate = self.0.plan.gate.lock().unwrap();
        let entries = ev.plan_entries.clone().unwrap_or_default();

        // Dedupe against the last persisted plan of the same scope.
        match ev.parent_tool_use_id.as_deref() {
            None => {
                let s = self.0.state.lock().unwrap();
                let unchanged = match &s.plan {
                    Some(cur) => cur.entries == entries,
                    None => entries.is_empty(),
                };
                if unchanged {
                    return;
                }
            }
            Some(parent) => {
                if self
                    .0
                    .plan
                    .subagents
                    .lock()
                    .unwrap()
                    .unchanged(parent, &entries)
                {
                    return;
                }
            }
        }

        if !in_band {
            ev.turn_id = self.plan_out_of_band_turn_id();
        }

        if !self.persist_event_checked(ev) {
            return;
        }
        if let Some(parent) = ev.parent_tool_use_id.clone() {
            self.0
                .plan
                .subagents
                .lock()
                .unwrap()
                .remember(&parent, entries);
            self.0.stream.emit_message(ev);
        } else {
            if let Some(projected) = plan_projection(ev) {
                let mut s = self.0.state.lock().unwrap();
                s.plan = projected;
                s.plan_last_user_turn = None;
            }
            self.0.stream.emit_message(ev);
            self.emit_meta();
        }
        if in_band {
            self.note_activity(ev);
        }
    }

    /// A top-level user turn was persisted: advance `SessionPlan.turns_since_plan`
    /// (server-owned decay input) once per distinct turn id (a steer reuses the id)
    /// and broadcast meta, on change only. Same gate as plan writes.
    pub(super) fn note_plan_user_turn(&self, ev: &NormalizedEvent) {
        let _gate = self.0.plan.gate.lock().unwrap();
        let key = ev.turn_id.clone().unwrap_or_else(|| ev.id.clone());
        {
            let mut guard = self.0.state.lock().unwrap();
            let s = &mut *guard;
            let Some(plan) = s.plan.as_mut() else {
                return;
            };
            if s.plan_last_user_turn.as_deref() == Some(key.as_str()) {
                return;
            }
            plan.turns_since_plan = plan.turns_since_plan.saturating_add(1);
            s.plan_last_user_turn = Some(key);
        }
        self.emit_meta();
    }

    /// Heartbeat-only handling of an out-of-band plan: refresh an OPEN burst
    /// (returning its turn id so the row sits in it) and extend an OPEN working
    /// window within the heartbeat cap. Never opens either.
    fn plan_out_of_band_turn_id(&self) -> Option<String> {
        let now_wall = now_ms();
        let now = Instant::now();
        let quiet = Duration::from_millis(BACKGROUND_QUIET_MS);
        let cap = Duration::from_millis(BACKGROUND_HEARTBEAT_CAP_MS);
        let mut s = self.0.state.lock().unwrap();
        let open_burst = s.out_of_band_turn_id.is_some()
            && now_wall.saturating_sub(s.out_of_band_last_at_ms) <= OUT_OF_BAND_BURST_GAP_MS;
        let turn_id = if open_burst {
            s.out_of_band_last_at_ms = now_wall;
            s.last_busy_at = std::time::Instant::now();
            s.out_of_band_turn_id.clone()
        } else {
            None
        };
        if s.bg_working
            && s.bg_last_content
                .is_some_and(|t| now.saturating_duration_since(t) < cap)
        {
            s.bg_deadline = Some(now + quiet);
        }
        turn_id
    }

    /// Clear the plan (fork, channel toggle). Appends an empty top-level `plan`
    /// row (no turn id) only when a plan is currently set; always resets the
    /// subagent memo.
    pub fn clear_plan(&self) {
        if self.is_released() {
            return;
        }
        let _gate = self.0.plan.gate.lock().unwrap();
        self.0.plan.subagents.lock().unwrap().clear();
        if self.0.state.lock().unwrap().plan.is_none() {
            return;
        }
        let mut ev = NormalizedEvent::default();
        ev.plan_entries = Some(Vec::new());
        let mut ev = self.new_event(NormalizedEventKind::Plan, &mut ev);
        let persisted = self.persist_event_checked(&mut ev);
        self.0.state.lock().unwrap().plan = None;
        if persisted {
            self.0.stream.emit_message(&ev);
        }
        self.emit_meta();
    }

    /// The history was cut or restored: take the plan of the remaining rows and
    /// forget what was deduped against.
    pub(super) fn reset_plan(&self, plan: Option<vst_types::SessionPlan>) {
        let _gate = self.0.plan.gate.lock().unwrap();
        self.0.plan.subagents.lock().unwrap().clear();
        let mut s = self.0.state.lock().unwrap();
        s.plan = plan;
        s.plan_last_user_turn = None;
    }

    /// Feed a tool event to the plan tracker; when a call finishes and the
    /// plugin reads it as a plan (`plan_from_tool`), ingest that plan.
    pub(super) fn plan_from_tool_call(&self, ev: &NormalizedEvent, in_band: bool) {
        if ev.role == Some(Role::User)
            || !matches!(
                ev.kind,
                NormalizedEventKind::ToolUse | NormalizedEventKind::ToolResult
            )
        {
            return;
        }
        let finished = self.0.plan.tracker.lock().unwrap().on_event(ev);
        let Some(call) = finished else {
            return;
        };
        let Some(mut entries) = self.0.plugin.plan_from_tool(&call) else {
            return;
        };
        entries.truncate(vst_types::MAX_PLAN_ENTRIES);
        let mut plan_ev = NormalizedEvent::default();
        plan_ev.text = plan_summary_text(&entries);
        plan_ev.plan_entries = Some(entries);
        plan_ev.turn_id = ev.turn_id.clone();
        plan_ev.parent_tool_use_id = ev.parent_tool_use_id.clone();
        let mut plan_ev = self.new_event(NormalizedEventKind::Plan, &mut plan_ev);
        self.ingest_plan(&mut plan_ev, in_band);
    }
}
