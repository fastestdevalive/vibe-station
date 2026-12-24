//! Regression test: re-parenting rejects cycles via `supersededBy` across homes.

use std::sync::Arc;

use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_routes::session_parent::PatchSessionParentError;
use vst_routes::sessions::SessionRoutes;
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::{
    Channel, CliId, HomeId, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord,
    SessionType, VibeRecord,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

fn make_session(id: &str, home: HomeId) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home,
        is_main: false,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("vst-{id}"),
        use_tmux: false,
        channel: Some(Channel::Json),
        lifecycle: SessionLifecycle {
            state: LifecycleState::WaitingForHuman,
            reason: None,
            last_transition_at: "2026-01-01T00:00:00.000Z".into(),
        },
        transcript_ref: None,
        agent_chat_id: None,
        acp_session_id: None,
        model_override: None,
        pinned_at: None,
        initial_prompt: None,
        archived_at: None,
        handoff_summary: None,
        carry_over: None,
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        draft_prompt: None,
        draft_config: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: Some(CliId::Claude),
        last_turn_ended_at: None,
        last_viewed_at: None,
    }
}

#[tokio::test]
async fn reparent_rejects_cycle_via_superseded_by_across_homes() {
    let dir = tempdir().unwrap();
    let _g = vst_agents::home::with_home(dir.path().to_path_buf());
    std::fs::create_dir_all(dir.path().join(".vibe-station")).unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();

    let r = SessionRoutes {
        store: store.clone(),
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: vst_proc::test_support::isolated_tmux(),
        daemon_port: 0,
        json_unsupported: Arc::new(|_| None),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: Default::default(),
        handoff_timeout: std::time::Duration::from_secs(120),
        reset_cancels: Default::default(),
        terminal_delivery: vst_routes::terminal_delivery::build_terminal_delivery(
            store.clone(),
            Broadcaster::new(16),
            Arc::new(vst_proc::test_support::isolated_tmux()),
            None,
        ),
        accounts: None,
    };

    let p_path = dir.path().join("proj1");
    let v_path = dir.path().join("vibe1");
    std::fs::create_dir_all(&p_path).unwrap();
    std::fs::create_dir_all(&v_path).unwrap();

    let mut v_old = make_session("v-old", HomeId::Vibe("v1".into()));
    v_old.archived_at = Some("2026-01-02T00:00:00.000Z".into());
    v_old.superseded_by = Some("v-new".into());
    let v_new = make_session("v-new", HomeId::Vibe("v1".into()));

    let mut p_child = make_session("p-child", HomeId::Project("p1".into()));
    p_child.parent_session_id = Some("v-old".into());

    store
        .add_project(ProjectRecord {
            id: "p1".into(),
            absolute_path: p_path.to_str().unwrap().into(),
            prefix: "p1".into(),
            is_git: false,
            default_branch: Some("main".into()),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
            worktrees: vec![],
            direct_sessions: vec![p_child],
            direct_session_seq: Some(0),
            next_worktree_num: Some(0),
            lsp_enabled: None,
            open_files: vec![],
        })
        .await
        .unwrap();
    store
        .add_vibe(VibeRecord {
            id: "v1".into(),
            name: "v1".into(),
            icon: "bot".into(),
            folder: v_path.to_str().unwrap().into(),
            default_mode_id: None,
            default_cli: CliId::Claude,
            default_model: None,
            pinned_at: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            last_activity_at: None,
            chats: vec![v_old, v_new],
        })
        .await
        .unwrap();

    // Setting v-new.parent = p-child closes a cycle: p-child -> v-old -(supersededBy)-> v-new.
    let err = r
        .patch_session_parent("v-new", Some("p-child".into()))
        .await
        .unwrap_err();
    assert!(matches!(err, PatchSessionParentError::BadRequest(ref m) if m == "parent_cycle"));
}
