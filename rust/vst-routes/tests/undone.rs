//! Regression test: automated sends (scheduled messages, subagent notify)
//! never resume a `Done` session.

use std::sync::Arc;

use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_lifecycle::subagent_notify::{resolve_parent, NotifyDeps, PillPayload, SessionLookup};
use vst_routes::sessions::{ChatRouteError, SessionRoutes};
use vst_store::StoreHandle;
use vst_types::events::Broadcaster;
use vst_types::rest::sessions::CreateScheduledMessageBody;
use vst_types::{
    Channel, CliId, HomeId, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord,
    SessionType,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

struct StubNotifyDeps {
    child: SessionLookup,
    parent: SessionLookup,
}

impl NotifyDeps for StubNotifyDeps {
    fn lookup(&self, id: &str) -> Option<SessionLookup> {
        if id == "child" {
            Some(self.child.clone())
        } else if id == "parent" {
            Some(self.parent.clone())
        } else {
            None
        }
    }
    fn populate_notice_slot(&self, _: &str, _: &str, _: &str) -> bool {
        true
    }
    fn emit_pill(
        &self,
        _: &str,
        _: PillPayload,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        Box::pin(async {})
    }
    fn prune_notice_slot_child(&self, _: &str, _: &str) {}
}

#[tokio::test]
async fn scheduled_and_subagent_notify_do_not_resume_done() {
    let dir = tempdir().unwrap();
    let _guard = vst_agents::home::with_home(dir.path().to_path_buf());
    std::fs::create_dir_all(dir.path().join(".vibe-station")).unwrap();
    let store = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();

    let proj_dir = dir.path().join("proj");
    std::fs::create_dir_all(&proj_dir).unwrap();

    let s = SessionRecord {
        id: "s-sched-done".into(),
        worktree_id: None,
        home: HomeId::Project("p1".into()),
        is_main: false,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: "vst-s-sched-done".into(),
        use_tmux: false,
        channel: Some(Channel::Tmux),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Done,
            reason: Some("completed".into()),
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
        cli: Some(CliId::Claude),
        last_turn_ended_at: None,
        last_viewed_at: None,
    };

    store
        .add_project(ProjectRecord {
            id: "p1".into(),
            absolute_path: proj_dir.display().to_string(),
            prefix: "p1".into(),
            is_git: false,
            default_branch: Some("main".into()),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            hidden: None,
            direct_sessions: vec![s],
            direct_session_seq: Some(1),
            worktrees: vec![],
            next_worktree_num: Some(0),
            lsp_enabled: None,
            open_files: vec![],
            icon: None,
            icon_placeholder: None,
            pinned_at: None,
        })
        .await
        .unwrap();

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

    let err = r
        .schedule_create(
            "s-sched-done",
            CreateScheduledMessageBody {
                message: "wake up".into(),
                fire_at: "2099-01-01T00:00:00Z".into(),
                attachment_ids: vec![],
                review_comment_ids: vec![],
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, ChatRouteError::Done(_)));
    let (_, stored) = store.find_session("s-sched-done").await.unwrap();
    assert_eq!(stored.lifecycle.state, LifecycleState::Done);

    let deps = StubNotifyDeps {
        child: SessionLookup {
            id: "child".into(),
            channel: Channel::Json,
            parent_session_id: Some("parent".into()),
            name: Some("child".into()),
            archived_at: None,
            superseded_by: None,
            lifecycle_state: Some(LifecycleState::WaitingForHuman),
        },
        parent: SessionLookup {
            id: "parent".into(),
            channel: Channel::Json,
            parent_session_id: None,
            name: Some("parent".into()),
            archived_at: None,
            superseded_by: None,
            lifecycle_state: Some(LifecycleState::Done),
        },
    };
    assert_eq!(resolve_parent("child", &deps), None);
}
