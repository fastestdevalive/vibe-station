//! opencode `todowrite` -> plan entries. The ONE file that knows the vendor
//! shape (`input.todos[{content, status, priority?}]`); parsing is tolerant
//! and pure. Plan text is never logged.

use vst_types::plan::{PlanEntryRecord, PlanEntryState, PlanPriority};
use vst_types::ToolStatus;

use crate::tool_call_tracker::MergedToolCall;

const TOOL_NAME: &str = "todowrite";

/// Entries of a finished `todowrite` call, or `None` for any other call, a
/// call that has not completed, or an input without a `todos` array.
#[must_use]
pub fn plan_from_todowrite(call: &MergedToolCall) -> Option<Vec<PlanEntryRecord>> {
    if call.name.as_deref() != Some(TOOL_NAME) || call.status != Some(ToolStatus::Completed) {
        return None;
    }
    let todos = call.input.as_ref()?.get("todos")?.as_array()?;
    let entries = todos
        .iter()
        .filter_map(|t| {
            let content = t.get("content")?.as_str()?;
            Some(PlanEntryRecord {
                content: content.to_string(),
                status: parse_state(t.get("status").and_then(|s| s.as_str())),
                priority: match t.get("priority").and_then(|p| p.as_str()) {
                    Some("high") => Some(PlanPriority::High),
                    Some("medium") => Some(PlanPriority::Medium),
                    Some("low") => Some(PlanPriority::Low),
                    _ => None,
                },
            })
        })
        .collect();
    Some(entries)
}

fn parse_state(s: Option<&str>) -> PlanEntryState {
    match s {
        Some("pending") => PlanEntryState::Pending,
        Some("in_progress") => PlanEntryState::InProgress,
        Some("completed") => PlanEntryState::Completed,
        Some("cancelled") => PlanEntryState::Cancelled,
        _ => PlanEntryState::Unknown,
    }
}
