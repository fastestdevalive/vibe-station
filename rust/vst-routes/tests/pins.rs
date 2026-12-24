//! Regression test: every pin key kind survives cap pruning and bare IDs stay valid.

use vst_routes::ordered_lists::{pin_to_top_list, pinned_snapshot_all, MAX_ORDERED_LIST_ITEMS};
use vst_store::folders::FolderRow;
use vst_types::{
    Channel, CliId, HomeId, LifecycleState, ProjectRecord, SessionLifecycle, SessionRecord,
    SessionType, VibeRecord, WorktreeRecord,
};

fn make_project(id: &str) -> ProjectRecord {
    ProjectRecord {
        id: id.into(),
        absolute_path: format!("/tmp/{id}"),
        prefix: id.into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
        worktrees: vec![],
        direct_sessions: vec![],
        direct_session_seq: Some(0),
        next_worktree_num: Some(0),
        lsp_enabled: None,
        open_files: vec![],
    }
}

fn make_worktree(id: &str) -> WorktreeRecord {
    WorktreeRecord {
        id: id.into(),
        name: None,
        name_source: None,
        branch: "feat".into(),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "000000".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden_at: None,
        pinned_at: None,
        sort_order: 1.0,
        terminal_seq: Some(0),
        agent_seq: Some(0),
        lsp_enabled: None,
        sessions: vec![],
        open_files: vec![],
    }
}

fn make_session(id: &str, home: HomeId, worktree_id: Option<&str>) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: worktree_id.map(str::to_string),
        home,
        is_main: false,
        sort_order: 1.0,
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

#[test]
fn every_pin_kind_survives_cap_pruning_and_bare_ids_stay_valid() {
    let mut p = make_project("p1");
    p.pinned_at = Some("2026-01-01T00:00:01.000Z".into());

    let mut w = make_worktree("wt-1");
    w.pinned_at = Some("2026-01-01T00:00:02.000Z".into());

    let mut wt_sess = make_session("s-wt", HomeId::Project("p1".into()), Some("wt-1"));
    wt_sess.pinned_at = Some("2026-01-01T00:00:03.000Z".into());
    w.sessions.push(wt_sess);
    p.worktrees.push(w);

    let mut direct_sess = make_session("s-direct", HomeId::Project("p1".into()), None);
    direct_sess.pinned_at = Some("2026-01-01T00:00:04.000Z".into());
    p.direct_sessions.push(direct_sess);

    let mut vibe = VibeRecord {
        id: "v1".into(),
        name: "Scout".into(),
        icon: "bot".into(),
        folder: "/tmp/vibes/v1".into(),
        default_mode_id: None,
        default_cli: CliId::Claude,
        default_model: None,
        pinned_at: Some("2026-01-01T00:00:05.000Z".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        last_activity_at: None,
        chats: vec![],
    };
    let mut vibe_chat = make_session("s-vibe", HomeId::Vibe("v1".into()), None);
    vibe_chat.pinned_at = Some("2026-01-01T00:00:06.000Z".into());
    vibe.chats.push(vibe_chat);

    let folder = FolderRow {
        base_kind: "worktree".into(),
        base_id: "wt-1".into(),
        dir: "apps/web".into(),
        hidden_at: None,
        pinned_at: Some("2026-01-01T00:00:07.000Z".into()),
        sort_order: None,
    };

    let snap = pinned_snapshot_all(&[p], &[vibe], &[folder]);

    let expected_live = [
        "project:p1",
        "wt-1",
        "s-wt",
        "s-direct",
        "vibe:v1",
        "s-vibe",
        "folder:worktree:wt-1:apps/web",
    ];
    for key in expected_live {
        assert!(snap.live.contains(key), "missing from live: {key}");
        assert!(
            snap.pinned.contains(&key.to_string()),
            "missing from pinned: {key}"
        );
    }

    let mut stored = expected_live
        .iter()
        .map(|s| (*s).to_string())
        .collect::<Vec<_>>();
    for i in 0..MAX_ORDERED_LIST_ITEMS {
        stored.push(format!("dead-{i}"));
    }
    let pruned = pin_to_top_list(&stored, &snap, "s-wt").unwrap();
    assert_eq!(pruned.len(), 7);
    for key in expected_live {
        assert!(pruned.contains(&key.to_string()), "pruned away: {key}");
    }
}
