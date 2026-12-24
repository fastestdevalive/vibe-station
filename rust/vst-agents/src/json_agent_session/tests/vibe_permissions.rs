//! Unit test for Vibe-level permission resolution on Rich Chat launch.

use super::*;

#[tokio::test]
async fn vibe_on_ask_json_chat_launches_with_ask() {
    let dir = tempfile::tempdir().unwrap();
    let _home = crate::home::with_home(dir.path().to_path_buf());
    let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let (tx, _rx) = tokio::sync::broadcast::channel(16);

    let vibe = vst_types::VibeRecord {
        id: "v1".into(),
        name: "Vibe 1".into(),
        icon: "sparkles".into(),
        folder: dir.path().to_string_lossy().into_owned(),
        default_cli: vst_types::CliId::Claude,
        default_mode_id: None,
        default_model: None,
        pinned_at: None,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        last_activity_at: None,
        chats: vec![],
    };
    store_handle.add_vibe(vibe.clone()).await.unwrap();
    store_handle
        .set_worktree_permission_choice("vibe:v1", vst_types::PermissionChoice::Ask)
        .await
        .unwrap();

    let session_rec = SessionRecord {
        id: "s-vibe".into(),
        worktree_id: None,
        home: vst_types::HomeId::Vibe("v1".into()),
        is_main: false,
        sort_order: 0.0,
        r#type: vst_types::SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: "__direct__-s-vibe".into(),
        use_tmux: false,
        channel: Some(vst_types::Channel::Json),
        lifecycle: vst_types::SessionLifecycle {
            state: vst_types::LifecycleState::NotStarted,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".into(),
        },
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        draft_prompt: None,
        draft_config: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: Some(vst_types::CliId::Claude),
        last_turn_ended_at: None,
        last_viewed_at: None,
    };

    let sess = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Vibe(vibe),
        worktree: None,
        session: session_rec,
        plugin: Arc::from(crate::registry::resolve_plugin(vst_types::CliId::Claude)),
        cli: NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        daemon_port: 0,
        broadcaster: vst_types::Broadcaster(tx),
        store_handle,
    });

    assert_eq!(
        sess.desired_launch_level().await.unwrap(),
        vst_types::PermissionLevel::Ask
    );
}
