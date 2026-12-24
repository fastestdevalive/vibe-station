//! Store tests for `layouts` compare-and-set and create-if-absent.

use tempfile::tempdir;
use vst_store::layouts::{LayoutCasOutcome, LayoutRow};
use vst_store::StoreHandle;

#[tokio::test]
async fn layout_cas_create_if_absent_and_update() {
    let dir = tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();

    let res = store
        .compare_and_set_layout(
            "project",
            "p1",
            "",
            0,
            r#"{"version":1,"tabs":[]}"#,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
    assert_eq!(
        res,
        LayoutCasOutcome::Written(LayoutRow {
            base_kind: "project".into(),
            base_id: "p1".into(),
            dir: String::new(),
            rev: 1,
            json: r#"{"version":1,"tabs":[]}"#.into(),
            updated_at: Some("2026-01-01T00:00:00Z".into()),
        })
    );

    let conflict = store
        .compare_and_set_layout(
            "project",
            "p1",
            "",
            0,
            r#"{"version":1,"tabs":["local"]}"#,
            "2026-01-01T00:00:01Z",
        )
        .await
        .unwrap();
    assert_eq!(conflict, LayoutCasOutcome::Conflict { current_rev: 1 });

    let updated = store
        .compare_and_set_layout(
            "project",
            "p1",
            "",
            1,
            r#"{"version":1,"tabs":["s1"]}"#,
            "2026-01-01T00:00:02Z",
        )
        .await
        .unwrap();
    assert_eq!(
        updated,
        LayoutCasOutcome::Written(LayoutRow {
            base_kind: "project".into(),
            base_id: "p1".into(),
            dir: String::new(),
            rev: 2,
            json: r#"{"version":1,"tabs":["s1"]}"#.into(),
            updated_at: Some("2026-01-01T00:00:02Z".into()),
        })
    );

    let stale = store
        .compare_and_set_layout(
            "project",
            "p1",
            "",
            1,
            r#"{"version":1,"tabs":["stale"]}"#,
            "2026-01-01T00:00:03Z",
        )
        .await
        .unwrap();
    assert_eq!(stale, LayoutCasOutcome::Conflict { current_rev: 2 });

    let missing = store
        .compare_and_set_layout(
            "worktree",
            "w1",
            "apps/web",
            3,
            r#"{"version":1}"#,
            "2026-01-01T00:00:04Z",
        )
        .await
        .unwrap();
    assert_eq!(missing, LayoutCasOutcome::Conflict { current_rev: 0 });
}
