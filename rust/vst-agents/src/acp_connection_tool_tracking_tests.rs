//! Unit tests for open-tool tracking and turn-sink release; child module of
//! `acp_connection` (`use super::*`).

use super::*;
use agent_client_protocol::schema::v1::{
    ToolCall, ToolCallId, ToolCallUpdate, ToolCallUpdateFields,
};
use std::collections::HashSet;

fn call(id: &str, status: ToolCallStatus) -> SessionUpdate {
    SessionUpdate::ToolCall(ToolCall::new(ToolCallId::new(id), "t").status(status))
}
fn upd(id: &str, status: Option<ToolCallStatus>) -> SessionUpdate {
    let mut f = ToolCallUpdateFields::new();
    f.status = status;
    SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(ToolCallId::new(id), f))
}

#[test]
fn insert_then_complete_removes() {
    let mut s = HashSet::new();
    apply_tool_update(&mut s, &call("a", ToolCallStatus::InProgress));
    assert!(s.contains("a"));
    apply_tool_update(&mut s, &upd("a", Some(ToolCallStatus::Completed)));
    assert!(s.is_empty());
}

#[test]
fn completed_at_birth_not_inserted() {
    let mut s = HashSet::new();
    apply_tool_update(&mut s, &call("a", ToolCallStatus::Completed));
    apply_tool_update(&mut s, &call("b", ToolCallStatus::Failed));
    assert!(s.is_empty());
}

#[test]
fn content_only_update_does_not_reopen() {
    let mut s = HashSet::new();
    apply_tool_update(&mut s, &call("a", ToolCallStatus::Pending));
    apply_tool_update(&mut s, &upd("a", Some(ToolCallStatus::Completed)));
    apply_tool_update(&mut s, &upd("a", None));
    assert!(s.is_empty());
    // ...and a status-less update never opens an unknown tool either.
    apply_tool_update(&mut s, &upd("z", None));
    assert!(s.is_empty());
}

#[test]
fn duplicate_call_is_idempotent_and_unknown_removal_harmless() {
    let mut s = HashSet::new();
    apply_tool_update(&mut s, &call("a", ToolCallStatus::Pending));
    apply_tool_update(&mut s, &call("a", ToolCallStatus::Pending));
    assert_eq!(s.len(), 1);
    apply_tool_update(&mut s, &upd("nope", Some(ToolCallStatus::Completed)));
    assert_eq!(s.len(), 1);
}

#[test]
fn failed_removes_and_progress_reopens() {
    let mut s = HashSet::new();
    apply_tool_update(&mut s, &upd("a", Some(ToolCallStatus::InProgress)));
    assert!(s.contains("a"));
    apply_tool_update(&mut s, &upd("a", Some(ToolCallStatus::Failed)));
    assert!(s.is_empty());
}

#[test]
fn completed_call_for_open_id_removes_it() {
    let mut s = HashSet::new();
    apply_tool_update(&mut s, &call("a", ToolCallStatus::InProgress));
    apply_tool_update(&mut s, &call("a", ToolCallStatus::Completed));
    assert!(s.is_empty());
}

#[test]
fn stale_turn_release_keeps_newer_turns_open_tools() {
    let shared = Shared::new(None);
    let (old_tx, _old_rx) = mpsc::unbounded_channel::<SessionUpdate>();
    let (new_tx, _new_rx) = mpsc::unbounded_channel::<SessionUpdate>();
    // Newer turn owns the sink and has a tool open.
    *shared.active_update.lock().unwrap() = Some(new_tx.clone());
    shared.open_tools.lock().unwrap().insert("t".to_string());
    // The stale predecessor finishes late: must not touch either.
    release_turn_sink(&shared, &old_tx);
    assert!(shared.active_update.lock().unwrap().is_some());
    assert!(shared.open_tools.lock().unwrap().contains("t"));
    // The owner's own release clears both.
    release_turn_sink(&shared, &new_tx);
    assert!(shared.active_update.lock().unwrap().is_none());
    assert!(shared.open_tools.lock().unwrap().is_empty());
}
