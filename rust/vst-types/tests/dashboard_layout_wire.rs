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
            "directAgentsOpen": true,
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
        direct_agents_open: false,
        revision: 4,
        updated_at: Some("2026-01-01T00:00:00.000Z".into()),
        client_id: Some("c1".into()),
    };
    let v = serde_json::to_value(&doc).unwrap();
    assert_eq!(v["expandedWorktrees"], json!(["wt-1", "wt-2"]));
    assert_eq!(v["directAgentsOpen"], false);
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
    assert!(missing_flag.direct_agents_open);

    let garbled = serde_json::from_str::<StoredLayout>("not-json").unwrap_or_default();
    assert_eq!(garbled, StoredLayout::default());
    assert!(garbled.expanded_worktrees.is_empty());
    assert!(garbled.direct_agents_open);
}

#[test]
fn put_body_roundtrips_optional_fields() {
    let body: PutDashboardLayoutBody = serde_json::from_value(json!({
        "clientId": "c1",
        "expandWorktrees": ["wt-1"],
        "directAgentsOpen": false
    }))
    .unwrap();
    assert_eq!(body.client_id, "c1");
    assert_eq!(body.expand_worktrees, Some(vec!["wt-1".into()]));
    assert_eq!(body.collapse_worktrees, None);
    assert_eq!(body.direct_agents_open, Some(false));
}

#[test]
fn changed_event_shape() {
    let ev = ServerEvent::DashboardLayoutChanged {
        expanded_worktrees: vec!["wt-1".into()],
        direct_agents_open: false,
        revision: 2,
        updated_at: "2026-01-01T00:00:00.000Z".into(),
        client_id: None,
    };
    let v = serde_json::to_value(&ev).unwrap();
    assert_eq!(v["type"], "dashboard-layout:changed");
    assert_eq!(v["expandedWorktrees"], json!(["wt-1"]));
    assert_eq!(v["directAgentsOpen"], false);
    assert_eq!(v["revision"], 2);
    assert_eq!(v["updatedAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(v["clientId"], Value::Null);
}

use serde_json::Value;
