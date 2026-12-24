//! In-process HTTP + WS journey for base layouts: GET, PUT CAS, conflict, and owner delete purge.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_types::events::ServerEvent;
use vst_types::rest::layouts::BaseKind;

use common::journey::{make_project, JourneyEnv};

#[tokio::test]
async fn layouts_journey() {
    let mut env = JourneyEnv::new();
    let proj_dir = env.home.join("proj");
    std::fs::create_dir_all(proj_dir.join("apps/web")).unwrap();
    env.store
        .add_project(make_project("p1", &proj_dir, false))
        .await
        .unwrap();

    // Create a session in apps/web so the folder exists as an active owner.
    let (status, sess) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "dir": "apps/web",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success());
    let session_id = sess["id"].as_str().unwrap().to_string();
    env.drain_events();

    let uri = "/api/bases/layout?baseKind=project&baseId=p1&dir=apps/web";

    // 1. GET absent -> rev 0, json null.
    let (status, initial) = env.get_json(uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(initial["rev"], 0);
    assert!(initial["json"].is_null());

    // 2. PUT rev 0 -> rev 1 + BaseLayout event.
    let (status, created) = env
        .put_json(
            uri,
            json!({
                "rev": 0,
                "clientId": "tab-a",
                "json": { "version": 1, "mode": "tabs" },
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created["rev"], 1);
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::BaseLayout {
                base_kind: BaseKind::Project,
                base_id,
                dir,
                rev: 1,
                client_id,
            } if base_id == "p1" && dir == "apps/web" && client_id == "tab-a"
        )
    })
    .await;

    // 3. Stale PUT rev 0 -> 409 rev_conflict, no broadcast.
    env.drain_events();
    let (status, err) = env
        .put_json(
            uri,
            json!({
                "rev": 0,
                "clientId": "tab-b",
                "json": { "version": 1, "mode": "canvas" },
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["error"], "rev_conflict");
    env.assert_no_event(|e| matches!(e, ServerEvent::BaseLayout { .. }));

    // 4. PUT rev 1 -> rev 2.
    let (status, updated) = env
        .put_json(
            uri,
            json!({
                "rev": 1,
                "clientId": "tab-b",
                "json": { "version": 1, "mode": "canvas" },
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["rev"], 2);

    // 5. Delete last session in apps/web -> folder + layout purged.
    let (status, _) = env
        .delete_json(&format!("/api/sessions/{session_id}"))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(env
        .store
        .get_layout("project", "p1", "apps/web")
        .await
        .unwrap()
        .is_none());
}
