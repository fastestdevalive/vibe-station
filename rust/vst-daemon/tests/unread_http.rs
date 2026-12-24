//! In-process HTTP + WS journey for session viewed/unread tracking and reset carry-over.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_types::events::ServerEvent;
use vst_types::HomeId;

use common::journey::{make_project, make_session, JourneyEnv};

#[tokio::test]
async fn unread_viewed_journey() {
    let mut env = JourneyEnv::new();
    let proj_dir = env.home.join("proj");
    std::fs::create_dir_all(&proj_dir).unwrap();

    let mut proj = make_project("p1", &proj_dir, false);
    let mut sess = make_session("s1", HomeId::Project("p1".into()), None);
    sess.last_turn_ended_at = Some("2026-01-01T00:00:05.000Z".into());
    proj.direct_sessions.push(sess);
    env.store.add_project(proj).await.unwrap();

    // 1. POST viewed -> lastViewedAt + SessionViewed WS event.
    let (status, viewed) = env.post_json("/api/sessions/s1/viewed", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(viewed["ok"], true);
    let stamp = viewed["lastViewedAt"].as_str().unwrap().to_string();
    assert!(!stamp.is_empty());

    env.wait_event(|e| matches!(e, ServerEvent::SessionViewed { session_id, last_viewed_at } if session_id == "s1" && last_viewed_at == &stamp))
        .await;

    // 2. Monotonicity: future stamp is not overwritten by earlier server time.
    let future = "2099-01-01T00:00:00.000Z";
    env.store
        .update_session_viewed(&HomeId::Project("p1".into()), "s1", future)
        .await
        .unwrap();
    let (status, viewed2) = env.post_json("/api/sessions/s1/viewed", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(viewed2["lastViewedAt"], future);

    // 3. Reset carries lastViewedAt and clears lastTurnEndedAt.
    let (status, reset) = env
        .post_json("/api/sessions/s1/reset", json!({ "cli": "claude" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    let new_id = reset["newSessionId"].as_str().unwrap().to_string();
    let (_, new_sess) = env.store.find_session(&new_id).await.unwrap();
    assert_eq!(new_sess.last_viewed_at.as_deref(), Some(future));
    assert_eq!(new_sess.last_turn_ended_at, None);
}
