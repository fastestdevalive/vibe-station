//! In-process HTTP + WS journey for modeless sessions and in-place mode patching.

mod common;

use axum::http::StatusCode;
use serde_json::json;
use vst_types::events::ServerEvent;
use vst_types::CliId;

use common::journey::{make_project, sample_mode, JourneyEnv};

#[tokio::test]
async fn modeless_and_mode_patch_journey() {
    let mut env = JourneyEnv::new();
    env.write_modes(&[
        sample_mode("m-claude-1", CliId::Claude, Some("opus"), "be concise"),
        sample_mode("m-codex", CliId::Codex, Some("o3"), "codex mode"),
    ]);
    let proj_dir = env.home.join("proj-1");
    std::fs::create_dir_all(&proj_dir).unwrap();
    env.store
        .add_project(make_project("p1", &proj_dir, true))
        .await
        .unwrap();

    // 1. Create modeless session with cli + model -> modeId null, cli + model stored.
    let (status, created) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "model": "sonnet",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success(), "create failed: {status} {created}");
    let session_id = created["id"].as_str().unwrap().to_string();
    assert!(created["modeId"].is_null());
    assert_eq!(created["cli"], "claude");

    let ev = env
        .wait_event(|e| matches!(e, ServerEvent::SessionCreated { session_id: id, .. } if id == &session_id))
        .await;
    if let ServerEvent::SessionCreated { snapshot, .. } = ev {
        let snap = snapshot.unwrap();
        assert_eq!(snap.mode_id, None);
        assert_eq!(snap.cli, Some(CliId::Claude));
    }

    let proj = env.store.get_project("p1").await.unwrap();
    let rec = proj
        .direct_sessions
        .iter()
        .find(|s| s.id == session_id)
        .unwrap();
    assert_eq!(rec.cli, Some(CliId::Claude));
    assert_eq!(rec.model_override.as_deref(), Some("sonnet"));

    // 2. Mode + cli mismatch -> 400 mode_cli_mismatch.
    let (status, err) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "direct",
                "projectId": "p1",
                "type": "agent",
                "modeId": "m-claude-1",
                "cli": "codex",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"], "mode_cli_mismatch");

    // 3. Patch mode in place -> appliesOnNextSpawn + SessionUpdated.
    let (status, patched) = env
        .patch_json(
            &format!("/api/sessions/{session_id}/mode"),
            json!({ "modeId": "m-claude-1" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(patched["ok"], true);
    assert_eq!(patched["appliesOnNextSpawn"], true);
    assert_eq!(patched["session"]["modeId"], "m-claude-1");
    env.wait_event(|e| matches!(e, ServerEvent::SessionUpdated { session_id: id, mode_id: Some(Some(m)), .. } if id == &session_id && m == "m-claude-1"))
        .await;

    // 4. Patch mode with mismatched CLI -> 400 mode_cli_mismatch.
    let (status, err) = env
        .patch_json(
            &format!("/api/sessions/{session_id}/mode"),
            json!({ "modeId": "m-codex" }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"], "mode_cli_mismatch");

    // 5. Clear mode in place -> modeId becomes null + SessionUpdated.
    let (status, cleared) = env
        .patch_json(
            &format!("/api/sessions/{session_id}/mode"),
            json!({ "modeId": null }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["ok"], true);
    assert_eq!(cleared["appliesOnNextSpawn"], true);
    assert!(cleared["session"]["modeId"].is_null());
    env.wait_event(|e| matches!(e, ServerEvent::SessionUpdated { session_id: id, mode_id: Some(None), .. } if id == &session_id))
        .await;
}
