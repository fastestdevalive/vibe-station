//! Every Rich Chat of a Vibe has its own agent process: after the folder is
//! deleted and recreated, each of them must be replaced, not only the first.

use std::path::Path;
use std::sync::Arc;

use super::account_env_acp::{spec, AccountPlugin};
use super::*;
use crate::acp_transport::AcpTransport;

fn chat(id: &str, folder: &Path, store_handle: vst_store::StoreHandle) -> JsonAgentSession {
    let (tx, _rx) = tokio::sync::broadcast::channel(16);
    let vibe = vst_types::VibeRecord {
        id: "v1".into(),
        name: "Vibe 1".into(),
        icon: "sparkles".into(),
        folder: folder.display().to_string(),
        default_cli: vst_types::CliId::Claude,
        default_mode_id: None,
        default_model: None,
        pinned_at: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        last_activity_at: None,
        chats: vec![],
    };
    let record: SessionRecord = serde_json::from_value(serde_json::json!({
        "id": id,
        "vibeId": "v1",
        "isMain": false,
        "sortOrder": 0.0,
        "type": "agent",
        "tmuxName": id,
        "useTmux": false,
        "channel": "json",
        "lifecycle": {
            "state": "not_started",
            "lastTransitionAt": "2026-01-01T00:00:00.000Z",
        },
    }))
    .expect("invariant: a minimal session record deserialises");
    JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Vibe(vibe),
        worktree: None,
        session: record,
        plugin: Arc::new(AccountPlugin),
        daemon_port: 0,
        cli: NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: vst_types::Broadcaster(tx),
    })
}

#[tokio::test]
async fn recreated_vibe_folder_replaces_the_process_of_every_chat() {
    let dir = tempfile::tempdir().unwrap();
    let _home = crate::home::with_home(dir.path().to_path_buf());
    let folder = dir.path().join("vibes/scout");
    std::fs::create_dir_all(&folder).unwrap();
    let store = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let out = dir.path().join("env.json");
    let first = chat("s-first", &folder, store.clone());
    let second = chat("s-second", &folder, store);

    let first_old = first
        .get_or_create_connection(spec(&out), None)
        .await
        .unwrap();
    let second_old = second
        .get_or_create_connection(spec(&out), None)
        .await
        .unwrap();
    first
        .get_or_create_connection(spec(&out), None)
        .await
        .unwrap();
    assert!(
        first_old.is_alive(),
        "an unchanged folder keeps the process"
    );

    std::fs::remove_dir_all(&folder).unwrap();
    // The first chat recreates the folder; the second only finds it there.
    let first_new = first
        .get_or_create_connection(spec(&out), None)
        .await
        .unwrap();
    let second_new = second
        .get_or_create_connection(spec(&out), None)
        .await
        .unwrap();

    assert!(!first_old.is_alive());
    assert!(!second_old.is_alive());
    first_new.dispose().await;
    second_new.dispose().await;
}
