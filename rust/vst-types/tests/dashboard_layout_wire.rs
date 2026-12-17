//! Wire shape of the dashboard-layout types (mirrored by `web-ui/src/api/types.ts`).

use serde_json::json;
use vst_types::dashboard_layout::{DashboardLayoutDoc, PutDashboardLayoutBody, StoredLayout};
use vst_types::events::ServerEvent;

#[test]
fn absent_doc_serializes_defaults() {
    let v = serde_json::to_value(DashboardLayoutDoc::default()).unwrap();
    assert_eq!(
        v,
        json!({
            "expandedWorktrees": [],
            "hiddenDirectAgentProjects": [],
            "hideDirectAgentsOnHome": false,
            "revision": 0,
            "updatedAt": null,
            "clientId": null
        })
    );
}

#[test]
fn doc_roundtrips_camel_case() {
    let doc = DashboardLayoutDoc {
        expanded_worktrees: vec!["wt-1".into(), "wt-2".into()],
        hidden_direct_agent_projects: vec!["p-1".into()],
        hide_direct_agents_on_home: true,
        revision: 4,
        updated_at: Some("2026-01-01T00:00:00.000Z".into()),
        client_id: Some("c1".into()),
    };
    let v = serde_json::to_value(&doc).unwrap();
    assert_eq!(v["expandedWorktrees"], json!(["wt-1", "wt-2"]));
    assert_eq!(v["hiddenDirectAgentProjects"], json!(["p-1"]));
    assert_eq!(v["hideDirectAgentsOnHome"], true);
    assert!(v.get("directAgentsOpen").is_none());
    assert_eq!(v["updatedAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(v["clientId"], "c1");
    assert_eq!(
        serde_json::from_value::<DashboardLayoutDoc>(v).unwrap(),
        doc
    );
}

#[test]
fn stored_layout_tolerates_missing_and_garbled_fields() {
    let missing_flag: StoredLayout =
        serde_json::from_value(json!({"expandedWorktrees": ["wt-1"]})).unwrap();
    assert_eq!(missing_flag.expanded_worktrees, vec!["wt-1"]);
    assert!(missing_flag.hidden_direct_agent_projects.is_empty());
    assert!(!missing_flag.hide_direct_agents_on_home);

    // A row written before `hideDirectAgentsOnHome` existed reads as Home checked.
    let pre_home: StoredLayout = serde_json::from_value(
        json!({"expandedWorktrees": [], "hiddenDirectAgentProjects": ["p-1"]}),
    )
    .unwrap();
    assert_eq!(pre_home.hidden_direct_agent_projects, vec!["p-1"]);
    assert!(!pre_home.hide_direct_agents_on_home);

    // A doc from an older daemon (no field) still deserializes.
    let old_doc: DashboardLayoutDoc = serde_json::from_value(json!({
        "expandedWorktrees": [],
        "hiddenDirectAgentProjects": [],
        "revision": 1,
        "updatedAt": null,
        "clientId": null
    }))
    .unwrap();
    assert!(!old_doc.hide_direct_agents_on_home);

    // A row written before the field was replaced still reads.
    let legacy: StoredLayout =
        serde_json::from_value(json!({"expandedWorktrees": ["wt-1"], "directAgentsOpen": false}))
            .unwrap();
    assert_eq!(legacy, missing_flag);

    let garbled = serde_json::from_str::<StoredLayout>("not-json").unwrap_or_default();
    assert_eq!(garbled, StoredLayout::default());
    assert!(garbled.expanded_worktrees.is_empty());
    assert!(garbled.hidden_direct_agent_projects.is_empty());
}

#[test]
fn put_body_roundtrips_optional_fields() {
    let body: PutDashboardLayoutBody = serde_json::from_value(json!({
        "clientId": "c1",
        "expandWorktrees": ["wt-1"],
        "hideDirectAgentProjects": ["p-1"]
    }))
    .unwrap();
    assert_eq!(body.client_id, "c1");
    assert_eq!(body.expand_worktrees, Some(vec!["wt-1".into()]));
    assert_eq!(body.collapse_worktrees, None);
    assert_eq!(body.hide_direct_agent_projects, Some(vec!["p-1".into()]));
    assert_eq!(body.show_direct_agent_projects, None);
    assert_eq!(body.hide_direct_agents_on_home, None);

    let home: PutDashboardLayoutBody =
        serde_json::from_value(json!({"clientId": "c1", "hideDirectAgentsOnHome": true})).unwrap();
    assert_eq!(home.hide_direct_agents_on_home, Some(true));
}

#[test]
fn changed_event_shape() {
    let ev = ServerEvent::DashboardLayoutChanged {
        expanded_worktrees: vec!["wt-1".into()],
        hidden_direct_agent_projects: vec!["p-1".into()],
        hide_direct_agents_on_home: true,
        revision: 2,
        updated_at: "2026-01-01T00:00:00.000Z".into(),
        client_id: None,
    };
    let v = serde_json::to_value(&ev).unwrap();
    assert_eq!(v["type"], "dashboard-layout:changed");
    assert_eq!(v["expandedWorktrees"], json!(["wt-1"]));
    assert_eq!(v["hiddenDirectAgentProjects"], json!(["p-1"]));
    assert_eq!(v["hideDirectAgentsOnHome"], true);
    assert!(v.get("directAgentsOpen").is_none());
    assert_eq!(v["revision"], 2);
    assert_eq!(v["updatedAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(v["clientId"], Value::Null);
}

use serde_json::Value;
