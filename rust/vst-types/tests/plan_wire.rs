//! Wire shape of the plan types (mirrored by `web-ui/src/api/types.ts`).
//!
//! The JSON fixtures in `tests/fixtures/wire/plan/` are the shared contract:
//! this test asserts the Rust types serialize to exactly those files and read
//! them back, and `web-ui/src/api/planWire.test.ts` (phase 2) reads the same
//! files. Regenerate with `VST_UPDATE_WIRE_FIXTURES=1 cargo test -p vst-types
//! --test plan_wire`.

use std::path::PathBuf;

use serde_json::{json, Value};
use vst_types::plan::{
    plan_projection, PlanEntryRecord, PlanEntryState, PlanPriority, SessionPlan,
};
use vst_types::{NormalizedEvent, NormalizedEventKind, SessionMeta};

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/wire/plan")
}

/// Assert `value` equals the committed fixture (or write it when updating).
fn check_fixture(name: &str, value: &Value) {
    let path = dir().join(name);
    if std::env::var_os("VST_UPDATE_WIRE_FIXTURES").is_some() {
        std::fs::create_dir_all(dir()).unwrap();
        let mut text = serde_json::to_string_pretty(value).unwrap();
        text.push('\n');
        std::fs::write(&path, text).unwrap();
    }
    let on_disk: Value = serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .unwrap();
    assert_eq!(&on_disk, value, "fixture {name} drifted");
}

fn entry() -> PlanEntryRecord {
    PlanEntryRecord {
        content: "Write the parser".into(),
        status: PlanEntryState::InProgress,
        priority: Some(PlanPriority::High),
    }
}

fn plan_event() -> NormalizedEvent {
    NormalizedEvent {
        id: "ev-plan-1".into(),
        session_id: "s1".into(),
        ts: "2026-12-03T10:00:00.000Z".into(),
        kind: NormalizedEventKind::Plan,
        turn_id: Some("t1".into()),
        text: Some("Plan updated · 1 of 2".into()),
        plan_entries: Some(vec![
            PlanEntryRecord {
                content: "Read the code".into(),
                status: PlanEntryState::Completed,
                priority: None,
            },
            entry(),
        ]),
        ..NormalizedEvent::default()
    }
}

fn meta_json(plan: Option<Value>) -> Value {
    let mut v = json!({
        "sessionId": "s1", "channel": "json", "cli": "claude", "turnState": "idle",
        "queueDepth": 0, "queuedTurnIds": [], "editingTurnIds": [], "queuedTurns": []
    });
    if let Some(p) = plan {
        v["plan"] = p;
    }
    v
}

#[test]
fn entry_wire_shape() {
    let v = serde_json::to_value(entry()).unwrap();
    assert_eq!(
        v,
        json!({"content": "Write the parser", "status": "in_progress", "priority": "high"})
    );
    check_fixture("entry.json", &v);
    let back: PlanEntryRecord = serde_json::from_value(v).unwrap();
    assert_eq!(back, entry());
}

#[test]
fn entry_without_priority_omits_it() {
    let e = PlanEntryRecord {
        content: "x".into(),
        status: PlanEntryState::Pending,
        priority: None,
    };
    assert_eq!(
        serde_json::to_value(&e).unwrap(),
        json!({"content": "x", "status": "pending"})
    );
}

#[test]
fn unknown_status_decodes_as_unknown() {
    let v = json!({"content": "x", "status": "blocked_on_review"});
    check_fixture("entry-unknown-status.json", &v);
    let e: PlanEntryRecord = serde_json::from_value(v).unwrap();
    assert_eq!(e.status, PlanEntryState::Unknown);
    assert_eq!(serde_json::to_value(&e).unwrap()["status"], "unknown");
}

#[test]
fn plan_event_row_wire_shape() {
    let v = serde_json::to_value(plan_event()).unwrap();
    assert_eq!(v["kind"], "plan");
    assert_eq!(v["planEntries"].as_array().unwrap().len(), 2);
    assert_eq!(v["planEntries"][1]["priority"], "high");
    check_fixture("plan-event.json", &v);
    let back: NormalizedEvent = serde_json::from_value(v).unwrap();
    assert_eq!(back, plan_event());
}

#[test]
fn old_rows_without_plan_entries_still_decode() {
    let mut v = serde_json::to_value(NormalizedEvent::default()).unwrap();
    v.as_object_mut().unwrap().remove("planEntries");
    let ev: NormalizedEvent = serde_json::from_value(v).unwrap();
    assert!(ev.plan_entries.is_none());
}

#[test]
fn session_meta_with_and_without_plan() {
    let plan = serde_json::to_value(plan_projection(&plan_event()).unwrap().unwrap()).unwrap();
    assert_eq!(plan["eventId"], "ev-plan-1");
    assert_eq!(plan["turnId"], "t1");
    let with = meta_json(Some(plan));
    let without = meta_json(None);

    let m: SessionMeta = serde_json::from_value(with.clone()).unwrap();
    assert_eq!(m.plan.as_ref().unwrap().entries.len(), 2);
    assert_eq!(serde_json::to_value(&m).unwrap(), with);
    check_fixture("session-meta-with-plan.json", &with);

    let m: SessionMeta = serde_json::from_value(without.clone()).unwrap();
    assert!(m.plan.is_none());
    assert!(serde_json::to_value(&m).unwrap().get("plan").is_none());
    check_fixture("session-meta-no-plan.json", &without);
}

#[test]
fn projection_follows_the_contract() {
    // Not a plan row.
    assert!(plan_projection(&NormalizedEvent::default()).is_none());
    // A subagent plan is never top-level.
    let mut sub = plan_event();
    sub.parent_tool_use_id = Some("toolu_1".into());
    assert!(plan_projection(&sub).is_none());
    // Empty entries = cleared.
    let mut cleared = plan_event();
    cleared.plan_entries = Some(vec![]);
    assert_eq!(plan_projection(&cleared), Some(None));
    cleared.plan_entries = None;
    assert_eq!(plan_projection(&cleared), Some(None));
    // A real plan.
    let p: SessionPlan = plan_projection(&plan_event()).unwrap().unwrap();
    assert_eq!(p.event_id, "ev-plan-1");
    assert_eq!(p.entries.len(), 2);
}

#[test]
fn session_plan_turns_since_plan_defaults_when_absent() {
    let p: SessionPlan =
        serde_json::from_str(r#"{"entries":[],"eventId":"e","ts":"2026-12-03T00:00:00Z"}"#)
            .unwrap();
    assert_eq!(p.turns_since_plan, 0);
    let mut p = p;
    p.turns_since_plan = 3;
    assert_eq!(serde_json::to_value(&p).unwrap()["turnsSincePlan"], 3);
}
