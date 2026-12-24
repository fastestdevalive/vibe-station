//! In-process HTTP + WS journey for cross-home session re-parenting, delink, and parent delete cleanup.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_types::events::ServerEvent;
use vst_types::HomeId;

use common::journey::{make_project, make_session, make_vibe, make_worktree, JourneyEnv};

#[tokio::test]
async fn reparent_journey() {
    let mut env = JourneyEnv::new();
    let p1_path = env.home.join("proj1");
    let p2_path = env.home.join("proj2");
    let v1_path = env.home.join("vibe1");
    std::fs::create_dir_all(&p1_path).unwrap();
    std::fs::create_dir_all(&p2_path).unwrap();
    std::fs::create_dir_all(&v1_path).unwrap();

    let mut p1 = make_project("p1", &p1_path, false);
    p1.direct_sessions
        .push(make_session("s-proj", HomeId::Project("p1".into()), None));
    env.store.add_project(p1).await.unwrap();

    let mut p2 = make_project("p2", &p2_path, false);
    let mut wt2 = make_worktree("wt2", &p2_path, "feat");
    let wt_child = make_session("s-wt-child", HomeId::Project("p2".into()), Some("wt2"));
    wt2.sessions.push(wt_child);
    p2.worktrees.push(wt2);
    env.store.add_project(p2).await.unwrap();

    let v1 = make_vibe(
        "v1",
        &v1_path,
        vec![make_session("s-vibe", HomeId::Vibe("v1".into()), None)],
    );
    env.store.add_vibe(v1).await.unwrap();

    // 1. Reparent worktree child -> vibe chat across homes -> stored + SessionUpdated.
    let (status, res) = env
        .patch_json(
            "/api/sessions/s-wt-child/parent",
            json!({ "parentSessionId": "s-vibe" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(res["ok"], true);
    assert_eq!(res["session"]["parentSessionId"], "s-vibe");
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionUpdated {
                session_id,
                parent_session_id: Some(Some(pid)),
                ..
            } if session_id == "s-wt-child" && pid == "s-vibe"
        )
    })
    .await;

    // 2. Patch null -> delinked + SessionUpdated.
    let (status, cleared) = env
        .patch_json(
            "/api/sessions/s-wt-child/parent",
            json!({ "parentSessionId": null }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(cleared["session"]["parentSessionId"].is_null());
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionUpdated {
                session_id,
                parent_session_id: Some(None),
                ..
            } if session_id == "s-wt-child"
        )
    })
    .await;

    // 3. Attach both s-wt-child and s-vibe to s-proj, then delete s-proj -> both cleared + events.
    let (status, _) = env
        .patch_json(
            "/api/sessions/s-wt-child/parent",
            json!({ "parentSessionId": "s-proj" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = env
        .patch_json(
            "/api/sessions/s-vibe/parent",
            json!({ "parentSessionId": "s-proj" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    env.drain_events();
    let (status, _) = env.delete_json("/api/sessions/s-proj").await;
    assert_eq!(status, StatusCode::OK);

    let (_, s_wt) = env.store.find_session("s-wt-child").await.unwrap();
    assert_eq!(s_wt.parent_session_id, None);
    let (_, s_vibe) = env.store.find_session("s-vibe").await.unwrap();
    assert_eq!(s_vibe.parent_session_id, None);

    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionUpdated {
                session_id,
                parent_session_id: Some(None),
                ..
            } if session_id == "s-wt-child"
        )
    })
    .await;
    env.wait_event(|e| {
        matches!(
            e,
            ServerEvent::SessionUpdated {
                session_id,
                parent_session_id: Some(None),
                ..
            } if session_id == "s-vibe"
        )
    })
    .await;
}
