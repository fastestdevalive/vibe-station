//! In-process HTTP + WS journey for session `dir` scoping, inheritance, and resume re-checks.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_types::events::ServerEvent;
use vst_types::{LifecycleState, SessionLifecycle};

use common::journey::{make_project, JourneyEnv};

#[tokio::test]
async fn session_dir_journey() {
    let mut env = JourneyEnv::new();
    let repo = env.home.join("repo");
    std::fs::create_dir_all(repo.join("apps/web/src")).unwrap();
    std::fs::create_dir_all(repo.join("docs")).unwrap();
    std::fs::write(repo.join("apps/web/src/main.ts"), "const needle = 1;\n").unwrap();
    std::fs::write(repo.join("docs/readme.md"), "needle in docs\n").unwrap();

    env.store
        .add_project(make_project("p1", &repo, true))
        .await
        .unwrap();

    // 1. Create parent session in apps/web -> SessionCreated.dir + stored dir.
    let (status, parent) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "dir": "./apps/web/",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success(), "create failed: {status} {parent}");
    let parent_id = parent["id"].as_str().unwrap().to_string();
    assert_eq!(parent["dir"], "apps/web");

    let ev = env
        .wait_event(
            |e| matches!(e, ServerEvent::SessionCreated { session_id: id, .. } if id == &parent_id),
        )
        .await;
    if let ServerEvent::SessionCreated { snapshot, .. } = ev {
        assert_eq!(snapshot.unwrap().dir, "apps/web");
    }

    let stored = env.store.get_project("p1").await.unwrap();
    assert_eq!(
        stored
            .direct_sessions
            .iter()
            .find(|s| s.id == parent_id)
            .unwrap()
            .dir,
        "apps/web"
    );

    // 2. Subagent without dir inherits parent's dir.
    let (status, child) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "sourceAgentId": parent_id,
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success(), "child create failed: {status} {child}");
    assert_eq!(child["dir"], "apps/web");

    // 3. Project-scoped file list supports ?dir=apps/web.
    let (status, files) = env
        .get_json("/api/projects/p1/file-list?dir=apps/web")
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(files["files"], json!(["src/main.ts"]));

    // 4. Remove subdir -> resume fails with dir_not_found, state unchanged.
    env.store
        .update_session_lifecycle(
            &vst_types::HomeId::Project("p1".into()),
            &parent_id,
            SessionLifecycle {
                state: LifecycleState::Done,
                reason: None,
                last_transition_at: "2026-01-01T00:00:01.000Z".into(),
            },
        )
        .await
        .unwrap();
    std::fs::remove_dir_all(repo.join("apps/web")).unwrap();
    let (status, err) = env
        .post_json(&format!("/api/sessions/{parent_id}/resume"), json!({}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"], "dir_not_found");

    let after = env.store.get_project("p1").await.unwrap();
    let rec = after
        .direct_sessions
        .iter()
        .find(|s| s.id == parent_id)
        .unwrap();
    assert_eq!(rec.lifecycle.state, LifecycleState::Done);
}
