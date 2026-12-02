//! opencode `todowrite` -> plan entries, against the captured 2.1.2 fixture.

use std::path::PathBuf;

use serde_json::{json, Value};
use vst_agents::opencode_plan::plan_from_todowrite;
use vst_agents::tool_call_tracker::MergedToolCall;
use vst_types::plan::{PlanEntryState, PlanPriority};
use vst_types::ToolStatus;

fn call(name: &str, status: ToolStatus, input: Value) -> MergedToolCall {
    MergedToolCall {
        tool_id: "t1".into(),
        name: Some(name.into()),
        kind: None,
        status: Some(status),
        input: Some(input),
        locations: vec![],
        diffs: vec![],
        result_text: None,
    }
}

/// Fold the fixture's `tool_call_update`s per tool id the way the tracker does
/// (a non-empty `rawInput` wins, the last status wins).
fn fixture_calls() -> Vec<MergedToolCall> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/plan/opencode-2.1.2-experimental-todo.jsonl");
    let mut order: Vec<String> = vec![];
    let mut calls: std::collections::HashMap<String, MergedToolCall> = Default::default();
    for line in std::fs::read_to_string(p).unwrap().lines() {
        let v: Value = serde_json::from_str(line).unwrap();
        if v["dir"] != "in" || v["method"] != "session/update" {
            continue;
        }
        let u = &v["update"];
        let kind = u["sessionUpdate"].as_str().unwrap_or("");
        if kind != "tool_call" && kind != "tool_call_update" {
            continue;
        }
        let id = u["toolCallId"].as_str().unwrap().to_string();
        if !calls.contains_key(&id) {
            order.push(id.clone());
            calls.insert(
                id.clone(),
                MergedToolCall {
                    tool_id: id.clone(),
                    name: None,
                    kind: None,
                    status: None,
                    input: None,
                    locations: vec![],
                    diffs: vec![],
                    result_text: None,
                },
            );
        }
        let c = calls.get_mut(&id).unwrap();
        if let Some(n) = u["name"].as_str() {
            c.name = Some(n.to_string());
        }
        if let Some(s) = u["status"].as_str() {
            c.status = serde_json::from_value(json!(s)).ok();
        }
        if let Some(i) = u
            .get("rawInput")
            .filter(|i| i.as_object().is_some_and(|o| !o.is_empty()))
        {
            c.input = Some(i.clone());
        }
    }
    order
        .into_iter()
        .map(|id| calls.remove(&id).unwrap())
        .collect()
}

#[test]
fn fixture_todowrite_calls_yield_both_plans() {
    let calls = fixture_calls();
    let plans: Vec<_> = calls.iter().filter_map(plan_from_todowrite).collect();
    assert_eq!(plans.len(), 2, "two completed todowrite calls");
    assert_eq!(plans[0].len(), 3);
    assert_eq!(plans[0][0].content, "Choose language");
    assert_eq!(plans[0][0].status, PlanEntryState::InProgress);
    assert_eq!(plans[0][1].status, PlanEntryState::Pending);
    assert_eq!(plans[1][0].status, PlanEntryState::Completed);
    assert_eq!(plans[1][1].status, PlanEntryState::InProgress);
}

#[test]
fn ignores_other_tools_and_unfinished_calls() {
    let input = json!({"todos": [{"content": "a", "status": "pending"}]});
    assert!(plan_from_todowrite(&call("bash", ToolStatus::Completed, input.clone())).is_none());
    assert!(
        plan_from_todowrite(&call("todowrite", ToolStatus::InProgress, input.clone())).is_none()
    );
    assert!(plan_from_todowrite(&call("todowrite", ToolStatus::Failed, input)).is_none());
    assert!(plan_from_todowrite(&call("todowrite", ToolStatus::Completed, json!({}))).is_none());
}

#[test]
fn tolerant_statuses_priority_and_empty_clear() {
    let c = call(
        "todowrite",
        ToolStatus::Completed,
        json!({"todos": [
            {"content": "a", "status": "cancelled", "priority": "high"},
            {"content": "b", "status": "weird", "priority": "urgent"},
            {"status": "pending"}
        ]}),
    );
    let e = plan_from_todowrite(&c).unwrap();
    assert_eq!(e.len(), 2, "entry without content is skipped");
    assert_eq!(e[0].status, PlanEntryState::Cancelled);
    assert_eq!(e[0].priority, Some(PlanPriority::High));
    assert_eq!(e[1].status, PlanEntryState::Unknown);
    assert_eq!(e[1].priority, None);

    let cleared = call("todowrite", ToolStatus::Completed, json!({"todos": []}));
    assert_eq!(plan_from_todowrite(&cleared), Some(vec![]));
}

#[test]
fn plugin_exposes_it() {
    use vst_agents::AgentPlugin;
    let c = call(
        "todowrite",
        ToolStatus::Completed,
        json!({"todos": [{"content": "a", "status": "pending"}]}),
    );
    assert_eq!(
        vst_agents::opencode::create_opencode_plugin()
            .plan_from_tool(&c)
            .map(|v| v.len()),
        Some(1)
    );
    assert!(vst_agents::claude::create_claude_plugin()
        .plan_from_tool(&c)
        .is_none());
}
