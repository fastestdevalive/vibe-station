//! Plan wire types — ONE data model for every harness's todo/plan feed.
//!
//! `NormalizedEventKind::Plan` rows carry `plan_entries`; `SessionMeta.plan`
//! is the derived projection of the newest top-level plan row
//! ([`plan_projection`] is the single predicate shared by the live session,
//! `last_meta` and `build_meta_from_transcript`). Plan text is never logged.

use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;

use crate::domain::{NormalizedEvent, NormalizedEventKind};

/// Per-entry status. Unrecognised wire values decode as `Unknown`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanEntryState {
    Pending,
    InProgress,
    Completed,
    Cancelled,
    #[serde(other)]
    Unknown,
}

/// Per-entry priority.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanPriority {
    High,
    Medium,
    Low,
}

/// One plan entry.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntryRecord {
    pub content: String,
    pub status: PlanEntryState,
    #[serde(default)]
    pub priority: Option<PlanPriority>,
}

/// `SessionMeta.plan`. Derived from the newest TOP-LEVEL plan row after the
/// newest live `session_break`; `None` when there is no plan or it was cleared.
#[skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPlan {
    pub entries: Vec<PlanEntryRecord>,
    pub event_id: String,
    pub turn_id: Option<String>,
    pub ts: String,
    /// Top-level user turns (distinct turn ids; silent and nested rows never
    /// count) persisted after this plan row. Server-owned: 0 on a fresh plan,
    /// advanced when a user turn is persisted, so every device agrees and a
    /// client holding only part of a long chat need not count. Absent on an
    /// old daemon's wire (decodes 0; the client then counts its own window).
    #[serde(default)]
    pub turns_since_plan: u32,
}

/// True when `ev` is a row that can start a counted user turn for
/// `turns_since_plan` (top-level, non-silent `user`); callers dedupe by turn id.
pub fn plan_turn_counts(ev: &NormalizedEvent) -> bool {
    ev.kind == NormalizedEventKind::User
        && ev.parent_tool_use_id.is_none()
        && ev.silent != Some(true)
}

/// Most entries kept per plan.
pub const MAX_PLAN_ENTRIES: usize = 200;
/// Longest entry text, in characters.
pub const MAX_PLAN_ENTRY_CHARS: usize = 2_000;

/// THE ONE projection predicate (live, `last_meta`, `build_meta_from_transcript`
/// all call it). `None` = not a top-level plan row; `Some(None)` = cleared
/// (entries empty); `Some(Some(p))` = the plan. Top-level means
/// `kind == Plan && parent_tool_use_id.is_none()`.
pub fn plan_projection(ev: &NormalizedEvent) -> Option<Option<SessionPlan>> {
    if ev.kind != NormalizedEventKind::Plan || ev.parent_tool_use_id.is_some() {
        return None;
    }
    let entries = ev.plan_entries.clone().unwrap_or_default();
    if entries.is_empty() {
        return Some(None);
    }
    Some(Some(SessionPlan {
        entries,
        event_id: ev.id.clone(),
        turn_id: ev.turn_id.clone(),
        ts: ev.ts.clone(),
        turns_since_plan: 0,
    }))
}
