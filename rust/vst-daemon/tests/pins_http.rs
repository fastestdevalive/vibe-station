//! In-process HTTP + WS journey for pinning projects/vibes/worktrees and descendant unpin on delete.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_types::events::ServerEvent;
use vst_types::rest::ordered_lists::PINNED_ALL;
use vst_types::HomeId;

use common::journey::{make_project, make_session, make_worktree, JourneyEnv};

#[tokio::test]
async fn pins_journey() {
    let mut env = JourneyEnv::new();
    let proj_dir = env.home.join("proj");
    let wt_dir = env.home.join("proj-wt1");
    std::fs::create_dir_all(proj_dir.join("apps/web")).unwrap();
    std::fs::create_dir_all(wt_dir.join("apps/web")).unwrap();

    let mut proj = make_project("p1", &proj_dir, true);
    let mut wt1 = make_worktree("wt-1", &wt_dir, "feat");
    wt1.sessions.push(make_session(
        "s-wt",
        HomeId::Project("p1".into()),
        Some("wt-1"),
    ));
    proj.worktrees.push(wt1);
    env.store.add_project(proj).await.unwrap();

    // 1. Pin project -> pinned-all=[project:p1] + OrderedListUpdated.
    let (status, pin1) = env
        .patch_json("/api/projects/p1/pin", json!({ "pinned": true }))
        .await;
    assert_eq!(status, StatusCode::OK);
    let ts1 = pin1["pinnedAt"].as_str().unwrap().to_string();
    assert_eq!(
        env.store.get_ordered_list(PINNED_ALL).await.item_ids,
        vec!["project:p1".to_string()]
    );
    env.wait_event(
        |e| matches!(e, ServerEvent::OrderedListUpdated { scope_key, .. } if scope_key == PINNED_ALL),
    )
    .await;

    // 2. Re-pin is idempotent and emits no duplicate event.
    env.drain_events();
    let (status, pin2) = env
        .patch_json("/api/projects/p1/pin", json!({ "pinned": true }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pin2["pinnedAt"], ts1);
    env.assert_no_event(|_| true);

    // 3. Create and pin vibe -> prepended to pinned-all.
    let (status, vibe) = env
        .post_json(
            "/api/vibes",
            json!({ "name": "Scout", "defaultCli": "claude" }),
        )
        .await;
    assert!(status.is_success());
    let vibe_id = vibe["id"].as_str().unwrap().to_string();

    let (status, _) = env
        .patch_json(
            &format!("/api/vibes/{vibe_id}/pin"),
            json!({ "pinned": true }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        env.store.get_ordered_list(PINNED_ALL).await.item_ids,
        vec![format!("vibe:{vibe_id}"), "project:p1".to_string()]
    );

    // 4. Pin a worktree and one of its agents: two separate entries, newest first.
    for path in ["/api/worktrees/wt-1/pin", "/api/sessions/s-wt/pin"] {
        let (status, _) = env.patch_json(path, json!({ "pinned": true })).await;
        assert_eq!(status, StatusCode::OK);
    }
    assert_eq!(
        env.store.get_ordered_list(PINNED_ALL).await.item_ids,
        vec![
            "s-wt".to_string(),
            "wt-1".to_string(),
            format!("vibe:{vibe_id}"),
            "project:p1".to_string()
        ]
    );

    // 5. Add a worktree folder, then delete the worktree -> all of its entries are unpinned.
    env.store
        .set_ordered_list(
            PINNED_ALL,
            vec![
                "wt-1".into(),
                "s-wt".into(),
                "folder:worktree:wt-1:apps/web".into(),
                format!("vibe:{vibe_id}"),
                "project:p1".into(),
            ],
        )
        .await;

    env.drain_events();
    let (status, _) = env.delete_json("/api/worktrees/wt-1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        env.store.get_ordered_list(PINNED_ALL).await.item_ids,
        vec![format!("vibe:{vibe_id}"), "project:p1".to_string()]
    );
    env.wait_event(
        |e| matches!(e, ServerEvent::OrderedListUpdated { scope_key, .. } if scope_key == PINNED_ALL),
    )
    .await;
}
