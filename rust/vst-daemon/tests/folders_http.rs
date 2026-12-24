//! In-process HTTP + WS journey for project folders: listing, pin, hide, reorder, and purge.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_store::layouts::LayoutRow;
use vst_types::events::ServerEvent;
use vst_types::rest::ordered_lists::PINNED_ALL;

use common::journey::{make_project, make_worktree, JourneyEnv};

#[tokio::test]
async fn folders_journey() {
    let mut env = JourneyEnv::new();
    let repo = env.home.join("repo");
    std::fs::create_dir_all(repo.join("vendor/sub/nested")).unwrap();
    std::fs::write(
        repo.join("vendor/sub/.git"),
        "gitdir: ../../.git/modules/sub\n",
    )
    .unwrap();
    std::fs::create_dir_all(repo.join("apps/web")).unwrap();

    let mut proj = make_project("p1", &repo, true);
    let wt1 = make_worktree("wt-1", &repo.join("wt-1"), "b1");
    let wt2 = make_worktree("wt-2", &repo.join("wt-2"), "b2");
    proj.worktrees = vec![wt1, wt2];
    env.store.add_project(proj).await.unwrap();

    // 1. Create agent session in vendor/sub/nested -> listed as submodule with sessionCount 1.
    let (status, s1) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "dir": "vendor/sub/nested",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success(), "create s1 failed: {status} {s1}");
    let s1_id = s1["id"].as_str().unwrap().to_string();

    let (status, listed) = env.get_json("/api/projects/p1/folders").await;
    assert_eq!(status, StatusCode::OK);
    let arr = listed.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["dir"], "vendor/sub/nested");
    assert_eq!(arr[0]["submodule"], true);
    assert_eq!(arr[0]["sessionCount"], 1);

    // 2. Pin folder -> in pinned-all + FolderChanged.
    let (status, pinned) = env
        .patch_json(
            "/api/folders/pin",
            json!({
                "baseKind": "project",
                "baseId": "p1",
                "dir": "vendor/sub/nested",
                "value": true,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(pinned["pinnedAt"].is_string());
    assert_eq!(
        env.store.get_ordered_list(PINNED_ALL).await.item_ids,
        vec!["folder:project:p1:vendor/sub/nested".to_string()]
    );
    env.wait_event(
        |e| matches!(e, ServerEvent::FolderChanged { folder } if folder.dir == "vendor/sub/nested"),
    )
    .await;

    // 3. Hide folder -> unpinned, hiddenAt set, pinned-all empty.
    let (status, hidden) = env
        .patch_json(
            "/api/folders/hide",
            json!({
                "baseKind": "project",
                "baseId": "p1",
                "dir": "vendor/sub/nested",
                "value": true,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(hidden["hiddenAt"].is_string());
    assert!(hidden["pinnedAt"].is_null());
    assert!(env
        .store
        .get_ordered_list(PINNED_ALL)
        .await
        .item_ids
        .is_empty());

    // 4. Creating a session in the hidden dir clears hiddenAt and emits FolderChanged.
    env.drain_events();
    let (status, s2) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "dir": "vendor/sub/nested",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success(), "create s2 failed: {status} {s2}");
    let s2_id = s2["id"].as_str().unwrap().to_string();
    env.wait_event(|e| matches!(e, ServerEvent::FolderChanged { folder } if folder.dir == "vendor/sub/nested" && folder.hidden_at.is_none()))
        .await;

    // 5. Reorder siblings ok, non-siblings -> 400 order_not_siblings.
    env.store
        .set_folder_pinned("project", "p1", "apps", Some("2026-01-01T00:00:00Z".into()))
        .await
        .unwrap();
    let (status, _) = env
        .put_json(
            "/api/projects/p1/base-order",
            json!({ "keys": ["w:wt-2", "d:apps", "w:wt-1"] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Folders of any depth sit in the root list with worktrees.
    let (status, _) = env
        .put_json(
            "/api/projects/p1/base-order",
            json!({ "keys": ["w:wt-1", "d:vendor/sub/nested"] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, err) = env
        .put_json(
            "/api/projects/p1/base-order",
            json!({ "keys": ["w:wt-1", format!("s:{s1_id}")] }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"], "order_not_siblings");

    // 6. Seed layout on vendor/sub/nested, delete both sessions -> folder + layout purged.
    env.store
        .upsert_layout(LayoutRow {
            base_kind: "project".into(),
            base_id: "p1".into(),
            dir: "vendor/sub/nested".into(),
            rev: 1,
            json: "{}".into(),
            updated_at: None,
        })
        .await
        .unwrap();

    let (status, _) = env.delete_json(&format!("/api/sessions/{s1_id}")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = env.delete_json(&format!("/api/sessions/{s2_id}")).await;
    assert_eq!(status, StatusCode::OK);

    assert!(env
        .store
        .get_folder("project", "p1", "vendor/sub/nested")
        .await
        .unwrap()
        .is_none());
    assert!(env
        .store
        .get_layout("project", "p1", "vendor/sub/nested")
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn folder_gone_from_disk_can_be_unpinned_and_hidden() {
    let env = JourneyEnv::new();
    let repo = env.home.join("repo");
    std::fs::create_dir_all(repo.join("docs")).unwrap();
    env.store
        .add_project(make_project("p1", &repo, true))
        .await
        .unwrap();

    let flag = |value: bool, dir: &str| json!({ "baseKind": "project", "baseId": "p1", "dir": dir, "value": value });
    let (status, pinned) = env.patch_json("/api/folders/pin", flag(true, "docs")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pinned["missing"], false);

    std::fs::remove_dir_all(repo.join("docs")).unwrap();
    let (_, listed) = env.get_json("/api/projects/p1/folders").await;
    assert_eq!(listed[0]["missing"], true);

    let (_, err) = env.patch_json("/api/folders/pin", flag(true, "docs")).await;
    assert_eq!(err["error"], "dir_not_found");
    let (status, _) = env
        .patch_json("/api/folders/hide", flag(true, "docs"))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = env
        .patch_json("/api/folders/hide", flag(false, "docs"))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, listed) = env.get_json("/api/projects/p1/folders").await;
    assert_eq!(listed.as_array().unwrap().len(), 0);

    env.store
        .set_folder_pinned("project", "p1", "docs", Some("2026-01-01T00:00:00Z".into()))
        .await
        .unwrap();
    let (status, _) = env
        .patch_json("/api/folders/pin", flag(false, "docs"))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, listed) = env.get_json("/api/projects/p1/folders").await;
    assert_eq!(listed.as_array().unwrap().len(), 0);

    let (_, err) = env
        .patch_json("/api/folders/pin", flag(false, "never-there"))
        .await;
    assert_eq!(err["error"], "dir_not_found");
    let (_, err) = env
        .patch_json("/api/folders/hide", flag(true, "../x"))
        .await;
    assert_eq!(err["error"], "dir_outside_checkout");
}
