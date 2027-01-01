//! `spawn_records`: who spawned which agent, kept after the agent is gone.

use vst_store::StoreHandle;
use vst_types::{
    CliId, HomeId, LifecycleState, ProjectRecord, SessionNameSource, SessionRecord, SessionType,
    VibeRecord, WorktreeRecord,
};

fn session(
    id: &str,
    home: HomeId,
    worktree_id: Option<&str>,
    parent: Option<&str>,
) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: worktree_id.map(Into::into),
        home,
        is_main: false,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: Some("bot".into()),
        account_id: None,
        name: Some("first name".into()),
        name_source: Some(SessionNameSource::Auto),
        tmux_name: format!("{id}-pane"),
        use_tmux: false,
        channel: None,
        lifecycle: vst_types::SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: "2024-01-01T00:00:00.000Z".into(),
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
        draft_prompt: None,
        draft_config: None,
        parent_session_id: parent.map(Into::into),
        superseded_by: None,
        pr: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
        dir: String::new(),
        cli: Some(CliId::Claude),
        last_turn_ended_at: None,
        last_viewed_at: None,
    }
}

fn worktree(sessions: Vec<SessionRecord>) -> WorktreeRecord {
    WorktreeRecord {
        id: "p1-1".into(),
        name: Some("feature".into()),
        name_source: None,
        branch: "feat/x".into(),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "abc".into(),
        created_at: "2024-01-01T00:00:00.000Z".into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: None,
        agent_seq: None,
        lsp_enabled: None,
        sessions,
        open_files: vec![],
    }
}

fn project(direct: Vec<SessionRecord>, worktrees: Vec<WorktreeRecord>) -> ProjectRecord {
    ProjectRecord {
        id: "p1".into(),
        absolute_path: "/fake/p1".into(),
        prefix: "p1".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2024-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: direct,
        direct_session_seq: None,
        next_worktree_num: Some(2),
        worktrees,
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    }
}

fn p1() -> HomeId {
    HomeId::Project("p1".into())
}

fn open() -> (tempfile::TempDir, StoreHandle) {
    let dir = tempfile::tempdir().unwrap();
    let store = StoreHandle::open(dir.path().join("db.sqlite")).unwrap();
    (dir, store)
}

#[tokio::test]
async fn record_outlives_saves_detach_rename_reset_and_delete() {
    let (_d, store) = open();
    let parent = session("parent", p1(), None, None);
    let child = session("child", p1(), None, Some("parent"));
    store
        .add_project(project(vec![parent, child.clone()], vec![]))
        .await
        .unwrap();
    store.record_spawn(&child, None, false).await.unwrap();

    // Detach, rename and supersede, each a full project save.
    store
        .mutate_project("p1", |p| {
            let c = &mut p.direct_sessions[1];
            c.parent_session_id = None;
            c.name = Some("renamed".into());
            c.superseded_by = Some("child-2".into());
            Ok(p.clone())
        })
        .await
        .unwrap();
    let live = store.list_spawns("parent").await.unwrap();
    assert_eq!(live.len(), 1);
    assert_eq!(live[0].spawned_by, "parent");
    assert_eq!(live[0].ended_at, None);

    store
        .mutate_project("p1", |p| {
            p.direct_sessions.retain(|s| s.id != "child");
            Ok(p.clone())
        })
        .await
        .unwrap();
    let ended = store.list_spawns("parent").await.unwrap();
    assert_eq!(ended[0].name.as_deref(), Some("renamed"));
    assert_eq!(ended[0].mode_icon.as_deref(), Some("bot"));
    assert_eq!(ended[0].superseded_by.as_deref(), Some("child-2"));
    assert_eq!(ended[0].spawned_at, live[0].spawned_at);
    assert!(ended[0].ended_at.is_some());
}

#[tokio::test]
async fn successor_of_the_spawner_still_lists_its_agents() {
    let (_d, store) = open();
    let mut old = session("old", p1(), None, None);
    old.superseded_by = Some("new".into());
    let child = session("child", p1(), None, Some("old"));
    store
        .add_project(project(vec![old, child.clone()], vec![]))
        .await
        .unwrap();
    store.record_spawn(&child, None, false).await.unwrap();

    assert_eq!(store.list_spawns("new").await.unwrap().len(), 1);
    assert!(store.list_spawns("unknown").await.unwrap().is_empty());
}

#[tokio::test]
async fn worktree_removal_and_project_delete_end_records() {
    let (_d, store) = open();
    let in_wt = session("p1-1-a-1", p1(), Some("p1-1"), Some("parent"));
    let direct = session("direct", p1(), None, Some("parent"));
    let wt = worktree(vec![in_wt.clone()]);
    store
        .add_project(project(vec![direct.clone()], vec![wt.clone()]))
        .await
        .unwrap();
    store.record_spawn(&in_wt, Some(&wt), true).await.unwrap();
    store.record_spawn(&direct, None, false).await.unwrap();

    store
        .mutate_project("p1", |p| {
            p.worktrees.clear();
            Ok(p.clone())
        })
        .await
        .unwrap();
    let after = store.list_spawns("parent").await.unwrap();
    let gone = after.iter().find(|r| r.session_id == "p1-1-a-1").unwrap();
    assert!(gone.ended_at.is_some() && gone.created_new_worktree);
    assert_eq!(gone.branch.as_deref(), Some("feat/x"));
    assert_eq!(gone.worktree_name.as_deref(), Some("feature"));
    let kept = after.iter().find(|r| r.session_id == "direct").unwrap();
    assert_eq!(kept.ended_at, None);

    store.delete_project("p1").await.unwrap();
    let after = store.list_spawns("parent").await.unwrap();
    assert!(after.iter().all(|r| r.ended_at.is_some()));
}

#[tokio::test]
async fn vibe_delete_ends_records() {
    let (_d, store) = open();
    let child = session("chat-2", HomeId::Vibe("v1".into()), None, Some("chat-1"));
    store
        .add_vibe(VibeRecord {
            id: "v1".into(),
            name: "vibe".into(),
            icon: "star".into(),
            folder: "/fake/v1".into(),
            default_cli: CliId::Claude,
            default_mode_id: None,
            default_model: None,
            pinned_at: None,
            created_at: "2024-01-01T00:00:00.000Z".into(),
            last_activity_at: None,
            chats: vec![child.clone()],
        })
        .await
        .unwrap();
    store.record_spawn(&child, None, false).await.unwrap();

    store.delete_vibe("v1").await.unwrap();
    let after = store.list_spawns("chat-1").await.unwrap();
    assert_eq!(after[0].vibe_id.as_deref(), Some("v1"));
    assert!(after[0].ended_at.is_some());
}

#[tokio::test]
async fn no_parent_or_not_an_agent_writes_nothing() {
    let (_d, store) = open();
    let orphan = session("orphan", p1(), None, None);
    let mut term = session("term", p1(), None, Some("parent"));
    term.r#type = SessionType::Terminal;
    store.record_spawn(&orphan, None, false).await.unwrap();
    store.record_spawn(&term, None, false).await.unwrap();
    let rows: i64 = tokio::task::spawn_blocking(move || {
        store
            .raw_conn()
            .query_row("SELECT COUNT(*) FROM spawn_records", [], |r| r.get(0))
            .unwrap()
    })
    .await
    .unwrap();
    assert_eq!(rows, 0);
}
