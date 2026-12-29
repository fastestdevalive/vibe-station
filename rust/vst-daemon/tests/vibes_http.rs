//! In-process HTTP + WS journey for Vibes: CRUD, chat creation, memory redaction,
//! counts, home_conflict, delete-preview, and delete cascade.

mod common;

use std::path::Path;

use axum::http::{Method, StatusCode};
use serde_json::json;
use vst_store::layouts::LayoutRow;
use vst_types::events::ServerEvent;
use vst_types::rest::ordered_lists::PINNED_ALL;

use common::journey::{make_project, make_session, JourneyEnv};
use vst_types::HomeId;

#[tokio::test]
async fn vibes_journey() {
    let mut env = JourneyEnv::new();

    // 1. Create vibe -> folder exists + VibeCreated.
    let (status, created) = env
        .post_json(
            "/api/vibes",
            json!({
                "name": "Research Scout",
                "icon": "telescope",
                "defaultCli": "claude",
            }),
        )
        .await;
    assert!(
        status.is_success(),
        "create vibe failed: {status} {created}"
    );
    let vibe_id = created["id"].as_str().unwrap().to_string();
    let folder = created["folder"].as_str().unwrap().to_string();
    assert!(Path::new(&folder).exists());
    env.wait_event(|e| matches!(e, ServerEvent::VibeUpserted { vibe } if vibe.id == vibe_id))
        .await;

    // 2. Create vibe chat -> vibeId set, projectId null, channel json, named "Chat 1".
    let (status, chat) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "vibe",
                "vibeId": vibe_id,
                "type": "agent",
                "cli": "claude",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert!(status.is_success(), "create chat failed: {status} {chat}");
    let chat_id = chat["id"].as_str().unwrap().to_string();
    assert_eq!(chat["vibeId"], vibe_id);
    assert!(chat["projectId"].is_null());
    assert_eq!(chat["channel"], "json");
    assert_eq!(chat["name"], "Chat 1");

    // Cancel a reset on a Vibe chat: found, with nothing in flight.
    let (status, cancel) = env
        .post_json(&format!("/api/sessions/{chat_id}/reset/cancel"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "cancel reset: {cancel}");
    assert_eq!(cancel["ok"], true);

    // 3. Memory with secret -> [REDACTED]; topic + user file -> counts skip daemon files.
    let (status, mem) = env
        .post_json(
            &format!("/api/vibes/{vibe_id}/memory"),
            json!({ "text": "Remember API key sk-ant-1234567890abcdef" }),
        )
        .await;
    assert!(status.is_success(), "add memory failed: {status} {mem}");
    let mem_text = mem["text"].as_str().unwrap();
    assert!(!mem_text.contains("1234567890abcdef"));
    assert!(mem_text.contains("[REDACTED]"));

    let (status, _) = env
        .put_json(
            &format!("/api/vibes/{vibe_id}/topics/arch"),
            json!({ "text": "# Arch\nnotes" }),
        )
        .await;
    assert!(status.is_success());
    std::fs::write(Path::new(&folder).join("readme.txt"), "hi").unwrap();

    let (status, fetched) = env.get_json(&format!("/api/vibes/{vibe_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched["memoryCount"], 2);
    assert_eq!(fetched["folderFileCount"], 1);
    assert_eq!(fetched["chatCount"], 1);

    // The working folder is served read-only under /api, and nothing outside it.
    let (status, tree) = env.get_json(&format!("/api/vibes/{vibe_id}/tree")).await;
    assert_eq!(status, StatusCode::OK, "tree: {tree}");
    assert!(tree.to_string().contains("readme.txt"), "{tree}");
    let (status, bytes) = env
        .request(
            Method::GET,
            &format!("/api/vibes/{vibe_id}/files/readme.txt"),
            None,
        )
        .await;
    assert_eq!((status, bytes.as_slice()), (StatusCode::OK, &b"hi"[..]));
    let (status, err) = env
        .get_json(&format!("/api/vibes/{vibe_id}/files/..%2F..%2Foutside.txt"))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{err}");
    let (status, link) = env
        .post_json(
            &format!("/api/vibes/{vibe_id}/resolve-link"),
            json!({ "path": "readme.txt" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "resolve-link: {link}");

    // 4. home_conflict & unknown vibeId -> 404.
    let (status, err) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "vibe",
                "vibeId": vibe_id,
                "projectId": "p1",
                "type": "agent",
                "cli": "claude",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"], "home_conflict");

    let (status, _) = env
        .post_json(
            "/api/sessions",
            json!({
                "target": "vibe",
                "vibeId": "vibe-does-not-exist",
                "type": "agent",
                "cli": "claude",
                "channel": "json",
                "skipAutoTurn": true,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 5. Delete preview reports chatCount.
    let (status, preview) = env
        .get_json(&format!("/api/vibes/{vibe_id}/delete-preview"))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(preview["chatCount"], 1);

    // 6. Child project session parented to chat, pins, ordered list, layout -> delete cascades.
    let proj_dir = env.home.join("proj");
    std::fs::create_dir_all(&proj_dir).unwrap();
    let mut proj = make_project("p1", &proj_dir, false);
    let mut child = make_session("child-1", HomeId::Project("p1".into()), None);
    child.parent_session_id = Some(chat_id.clone());
    proj.direct_sessions.push(child);
    env.store.add_project(proj).await.unwrap();

    env.store
        .set_ordered_list(PINNED_ALL, vec![format!("vibe:{vibe_id}")])
        .await;
    env.store
        .set_ordered_list("vibes", vec![vibe_id.clone(), "other".into()])
        .await;
    env.store
        .upsert_layout(LayoutRow {
            base_kind: "vibe".into(),
            base_id: vibe_id.clone(),
            dir: String::new(),
            rev: 1,
            json: json!({"version": 1}).to_string(),
            updated_at: None,
        })
        .await
        .unwrap();

    env.drain_events();
    let (status, _) = env.delete_json(&format!("/api/vibes/{vibe_id}")).await;
    assert_eq!(status, StatusCode::OK);

    assert!(!Path::new(&folder).exists());
    assert!(env
        .store
        .get_ordered_list(PINNED_ALL)
        .await
        .item_ids
        .is_empty());
    assert_eq!(
        env.store.get_ordered_list("vibes").await.item_ids,
        vec!["other".to_string()]
    );
    assert!(env
        .store
        .get_layout("vibe", &vibe_id, "")
        .await
        .unwrap()
        .is_none());
    let p1 = env.store.get_project("p1").await.unwrap();
    assert!(p1.direct_sessions[0].parent_session_id.is_none());

    env.wait_event(|e| matches!(e, ServerEvent::VibeDeleted { vibe_id: id } if id == &vibe_id))
        .await;
    env.wait_event(
        |e| matches!(e, ServerEvent::SessionDeleted { session_id } if session_id == &chat_id),
    )
    .await;
}
