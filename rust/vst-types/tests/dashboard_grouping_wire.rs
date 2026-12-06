//! Wire shape of the dashboard-grouping types (mirrored by `web-ui/src/api/types.ts`).

use serde_json::json;
use vst_types::dashboard_grouping::{
    DashboardGrouping, DashboardGroupingDoc, PutDashboardGroupingBody,
};
use vst_types::events::ServerEvent;

#[test]
fn absent_doc_serializes_nulls() {
    let v = serde_json::to_value(DashboardGroupingDoc::default()).unwrap();
    assert_eq!(
        v,
        json!({"grouping": "worktrees", "revision": 0, "updatedAt": null, "clientId": null})
    );
}

#[test]
fn doc_roundtrips_camel_case() {
    let doc = DashboardGroupingDoc {
        grouping: DashboardGrouping::Worktrees,
        revision: 3,
        updated_at: Some("2026-01-01T00:00:00.000Z".into()),
        client_id: Some("c1".into()),
    };
    let v = serde_json::to_value(&doc).unwrap();
    assert_eq!(v["grouping"], "worktrees");
    assert_eq!(v["updatedAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(
        serde_json::from_value::<DashboardGroupingDoc>(v).unwrap(),
        doc
    );
}

#[test]
fn put_body_keeps_unknown_grouping_as_string() {
    let b: PutDashboardGroupingBody =
        serde_json::from_value(json!({"grouping": "weird", "clientId": "c"})).unwrap();
    assert_eq!(b.grouping, "weird");
    assert_eq!(DashboardGrouping::parse("weird"), None);
    assert_eq!(
        DashboardGrouping::parse("agents"),
        Some(DashboardGrouping::Agents)
    );
}

#[test]
fn changed_event_shape() {
    let ev = ServerEvent::DashboardGroupingChanged {
        grouping: DashboardGrouping::Worktrees,
        revision: 2,
        updated_at: "2026-01-01T00:00:00.000Z".into(),
        client_id: None,
    };
    let v = serde_json::to_value(&ev).unwrap();
    assert_eq!(v["type"], "dashboard-grouping:changed");
    assert_eq!(v["grouping"], "worktrees");
    assert_eq!(v["revision"], 2);
    assert_eq!(v["updatedAt"], "2026-01-01T00:00:00.000Z");
}
