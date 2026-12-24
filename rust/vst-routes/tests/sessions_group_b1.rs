//! Behavior contract for `sessions.ts` Group B1 (dispatch #2).
//!
//! Ports the Group B1 slice of `daemon/src/routes/sessions.ts` (lines
//! 1072-~1770): `DELETE /sessions/:id`, `PATCH /sessions/:id/draft`,
//! `POST /sessions/:id/start` (draft promotion), and
//! `PATCH /sessions/:id/pin|rename|reorder|delink`.
//!
//! The two highest-risk invariants are exercised here:
//! 1. `DELETE` main-session promotion re-derives "is main / has eligible
//!    sibling" INSIDE the store's locked `mutate_project` callback.
//! 2. `POST /start` builds its response from fully-persisted state before the
//!    fire-and-forget spawn.
//!
//! NOT exercised (require a live git repo, `#[ignore]`d): the
//! `isWorktreeNew` arm of `POST /start` (calls `git worktree add`), and the
//! actual tmux/pty spawn jobs (spawn is fired with `skipAutoTurn: true` +
//! json channel so it short-circuits in tests).

use std::sync::Arc;

use tempfile::tempdir;
use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_routes::sessions::{
    find_session_context, find_worktree_context, DeleteError, DeleteResult, DraftError,
    MutateError, SessionContext, SessionRoutes, StartError,
};
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::sessions::{
    DelinkResult, PatchDraftBody, PinResult, RenameSessionResult, ReorderSessionResult,
    StartDraftBody, StartDraftResult,
};
use vst_types::{
    Channel, DraftConfig, DraftEntryPoint, LifecycleState, PrState, PrStatus, ProjectRecord,
    SessionLifecycle, SessionNameSource, SessionRecord, SessionType, WorktreeChoice,
    WorktreeRecord,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

fn store() -> (tempfile::TempDir, StoreHandle) {
    let dir = tempdir().unwrap();
    let s = StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    (dir, s)
}

fn make_session(id: &str, project_id: &str) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: vst_types::HomeId::Project(project_id.into()),
        is_main: false,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: Some("m".into()),
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("vst-{id}"),
        use_tmux: true,
        channel: Some(Channel::Tmux),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Working,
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
        cli: None,
        last_turn_ended_at: None,
        last_viewed_at: None,
    }
}

fn make_worktree(id: &str) -> WorktreeRecord {
    WorktreeRecord {
        name_source: None,
        id: id.into(),
        name: None,
        branch: format!("branch-{id}"),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "0".repeat(40),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: Some(1),
        agent_seq: Some(1),
        lsp_enabled: None,
        sessions: vec![],
        open_files: vec![],
    }
}

fn make_project(id: &str) -> ProjectRecord {
    ProjectRecord {
        id: id.into(),
        absolute_path: format!("/repos/{id}"),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![],
        direct_session_seq: Some(1),
        worktrees: vec![],
        next_worktree_num: Some(1),
        lsp_enabled: None,
        open_files: vec![],
        icon: None,
        icon_placeholder: None,
        pinned_at: None,
    }
}

fn routes(store: StoreHandle) -> SessionRoutes {
    SessionRoutes {
        store: store.clone(),
        broadcaster: Broadcaster::new(16),
        json_registry: Arc::new(JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: vst_proc::test_support::isolated_tmux(),
        daemon_port: 3999,
        json_unsupported: Arc::new(|_| None),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: Default::default(),
        handoff_timeout: std::time::Duration::from_secs(120),
        reset_cancels: Default::default(),
        // Inert: these tests never schedule onto a Terminal agent.
        terminal_delivery: vst_routes::terminal_delivery::build_terminal_delivery(
            store,
            Broadcaster::new(16),
            std::sync::Arc::new(vst_proc::test_support::isolated_tmux()),
            None,
        ),
        accounts: None,
    }
}

async fn add_project(store: &StoreHandle, p: ProjectRecord) {
    store.add_project(p).await.unwrap();
}

fn drafting_session(id: &str, project_id: &str, worktree_id: Option<&str>) -> SessionRecord {
    let mut s = make_session(id, project_id);
    s.worktree_id = worktree_id.map(str::to_string);
    s.lifecycle.state = LifecycleState::Drafting;
    s.channel = Some(Channel::Json);
    s.use_tmux = false;
    s.draft_prompt = Some("initial".into());
    s
}

fn draft_config(entry: DraftEntryPoint, mode_id: &str) -> DraftConfig {
    DraftConfig {
        entry_point: entry,
        vibe_id: None,
        account_id: None,
        mode_id: Some(mode_id.to_string()),
        cli: None,
        dir: None,
        model: None,
        channel: Some(Channel::Json),
        channel_explicit: None,
        worktree_choice: None,
        existing_worktree_id: None,
        branch: None,
        base_branch: None,
        use_tmux: None,
        use_worktree: None,
        permission_choice: None,
        space_id: None,
    }
}

// ---------------------------------------------------------------------------
// DELETE /sessions/:id
// ---------------------------------------------------------------------------

#[tokio::test]
async fn delete_global_draft_removes_row() {
    let (_d, store) = store();
    store
        .add_global_draft(&vst_store::global_drafts::GlobalDraftRow {
            id: "gd1".into(),
            draft_prompt: Some("hi".into()),
            draft_config: None,
            name: None,
            name_source: None,
            sort_order: Some(1.0),
            created_at: "2026-01-01T00:00:00.000Z".into(),
        })
        .await
        .unwrap();

    let r = routes(store.clone());
    let res = r.delete_session("gd1").await.unwrap();
    assert_eq!(
        res,
        DeleteResult {
            promoted_session_id: None
        }
    );
    assert!(store.get_global_draft("gd1").await.is_none());
}

#[tokio::test]
async fn delete_direct_session_removes_from_direct_sessions() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s-dir", "p1"));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let res = r.delete_session("s-dir").await.unwrap();
    assert_eq!(res.promoted_session_id, None);
    let project = store.get_project("p1").await.unwrap();
    assert!(project.direct_sessions.is_empty());
}

#[tokio::test]
async fn delete_worktree_non_main_session_no_promotion() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    let mut main = make_session("s-main", "p1");
    main.is_main = true;
    main.sort_order = 1.0;
    let mut other = make_session("s-other", "p1");
    other.worktree_id = Some("w1".into());
    other.sort_order = 2.0;
    w.sessions.push(main);
    w.sessions.push(other);
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let res = r.delete_session("s-other").await.unwrap();
    assert_eq!(res.promoted_session_id, None);
    let project = store.get_project("p1").await.unwrap();
    let sessions = &project.worktrees[0].sessions;
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "s-main");
    assert!(sessions[0].is_main);
}

#[tokio::test]
async fn delete_worktree_main_promotes_eligible_sibling_and_carries_pr() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    let mut main = make_session("s-main", "p1");
    main.is_main = true;
    main.sort_order = 1.0;
    main.pr = Some(PrStatus {
        state: PrState::Open,
        number: Some(42),
        url: Some("https://example.com/pr/42".into()),
        checked_at: "2026-01-01T00:00:00.000Z".into(),
        error: None,
        error_kind: None,
        pr_branch: Some("branch-w1".into()),
        stale_since: None,
        provider: None,
    });
    let mut other = make_session("s-other", "p1");
    other.worktree_id = Some("w1".into());
    other.sort_order = 2.0;
    w.sessions.push(main);
    w.sessions.push(other);
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let res = r.delete_session("s-main").await.unwrap();
    assert_eq!(res.promoted_session_id.as_deref(), Some("s-other"));

    let project = store.get_project("p1").await.unwrap();
    let sessions = &project.worktrees[0].sessions;
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "s-other");
    assert!(sessions[0].is_main);
    // Old main's PR is carried onto the promoted session.
    assert_eq!(sessions[0].pr.as_ref().unwrap().number, Some(42));
}

#[tokio::test]
async fn delete_worktree_main_sole_session_400() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    let mut main = make_session("s-main", "p1");
    main.is_main = true;
    w.sessions.push(main);
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let err = r.delete_session("s-main").await.unwrap_err();
    assert!(matches!(err, DeleteError::NoEligibleSibling(_)));
}

#[tokio::test]
async fn delete_worktree_main_with_only_terminal_sibling_400() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    let mut main = make_session("s-main", "p1");
    main.is_main = true;
    main.sort_order = 1.0;
    let mut term = make_session("s-term", "p1");
    term.r#type = SessionType::Terminal;
    term.sort_order = 2.0;
    w.sessions.push(main);
    w.sessions.push(term);
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let err = r.delete_session("s-main").await.unwrap_err();
    assert!(matches!(err, DeleteError::NoEligibleSibling(_)));
}

#[tokio::test]
async fn delete_worktree_main_with_only_drafting_sibling_400() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    let mut main = make_session("s-main", "p1");
    main.is_main = true;
    main.sort_order = 1.0;
    let mut draft = drafting_session("s-draft", "p1", Some("w1"));
    draft.sort_order = 2.0;
    w.sessions.push(main);
    w.sessions.push(draft);
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let err = r.delete_session("s-main").await.unwrap_err();
    assert!(matches!(err, DeleteError::NoEligibleSibling(_)));
}

#[tokio::test]
async fn delete_missing_session_404() {
    let (_d, store) = store();
    let r = routes(store.clone());
    let err = r.delete_session("nope").await.unwrap_err();
    assert!(matches!(err, DeleteError::NotFound(_)));
}

// ---------------------------------------------------------------------------
// PATCH /sessions/:id/draft
// ---------------------------------------------------------------------------

#[tokio::test]
async fn patch_draft_global_updates_and_renames() {
    let (_d, store) = store();
    store
        .add_global_draft(&vst_store::global_drafts::GlobalDraftRow {
            id: "gd1".into(),
            draft_prompt: Some("old".into()),
            draft_config: None,
            name: None,
            name_source: None,
            sort_order: Some(1.0),
            created_at: "2026-01-01T00:00:00.000Z".into(),
        })
        .await
        .unwrap();

    let r = routes(store.clone());
    let body = PatchDraftBody {
        draft_prompt: Some("build a todo app".into()),
        draft_config: Some(serde_json::json!({"entryPoint": "global"})),
    };
    let res = r.patch_session_draft("gd1", &body).await.unwrap();
    assert!(res.ok);
    assert!(res.name.is_some());

    let row = store.get_global_draft("gd1").await.unwrap();
    assert_eq!(row.draft_prompt.as_deref(), Some("build a todo app"));
    assert!(row.draft_config.is_some());
    assert_eq!(row.name_source.as_deref(), Some("auto"));
}

#[tokio::test]
async fn patch_draft_global_no_rename_when_user_named() {
    let (_d, store) = store();
    store
        .add_global_draft(&vst_store::global_drafts::GlobalDraftRow {
            id: "gd1".into(),
            draft_prompt: Some("old".into()),
            draft_config: None,
            name: Some("Keep Me".into()),
            name_source: Some("user".into()),
            sort_order: Some(1.0),
            created_at: "2026-01-01T00:00:00.000Z".into(),
        })
        .await
        .unwrap();

    let r = routes(store.clone());
    let body = PatchDraftBody {
        draft_prompt: Some("build a todo app".into()),
        draft_config: None,
    };
    let res = r.patch_session_draft("gd1", &body).await.unwrap();
    assert!(res.ok);
    assert_eq!(res.name, None);
    let row = store.get_global_draft("gd1").await.unwrap();
    assert_eq!(row.name.as_deref(), Some("Keep Me"));
}

#[tokio::test]
async fn patch_draft_worktree_updates_session() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    w.sessions
        .push(drafting_session("s-draft", "p1", Some("w1")));
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let body = PatchDraftBody {
        draft_prompt: Some("a brand new prompt".into()),
        draft_config: Some(serde_json::json!({"entryPoint": "tab"})),
    };
    let res = r.patch_session_draft("s-draft", &body).await.unwrap();
    assert!(res.ok);
    assert!(res.name.is_some());

    let project = store.get_project("p1").await.unwrap();
    let s = &project.worktrees[0].sessions[0];
    assert_eq!(s.draft_prompt.as_deref(), Some("a brand new prompt"));
    assert!(s.draft_config.is_some());
    assert_eq!(s.name_source, Some(SessionNameSource::Auto));
}

#[tokio::test]
async fn patch_draft_direct_updates_direct_session() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let body = PatchDraftBody {
        draft_prompt: Some("direct prompt".into()),
        draft_config: None,
    };
    r.patch_session_draft("s-draft", &body).await.unwrap();

    let project = store.get_project("p1").await.unwrap();
    assert_eq!(
        project.direct_sessions[0].draft_prompt.as_deref(),
        Some("direct prompt")
    );
}

#[tokio::test]
async fn patch_draft_not_drafting_403() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s-running", "p1"));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let body = PatchDraftBody {
        draft_prompt: Some("x".into()),
        draft_config: None,
    };
    let err = r.patch_session_draft("s-running", &body).await.unwrap_err();
    assert!(matches!(err, DraftError::NotDrafting(_)));
}

#[tokio::test]
async fn patch_draft_missing_404() {
    let (_d, store) = store();
    let r = routes(store.clone());
    let body = PatchDraftBody {
        draft_prompt: Some("x".into()),
        draft_config: None,
    };
    let err = r.patch_session_draft("nope", &body).await.unwrap_err();
    assert!(matches!(err, DraftError::NotFound(_)));
}

// ---------------------------------------------------------------------------
// POST /sessions/:id/start
// ---------------------------------------------------------------------------

#[tokio::test]
async fn start_global_draft_400() {
    let (_d, store) = store();
    store
        .add_global_draft(&vst_store::global_drafts::GlobalDraftRow {
            id: "gd1".into(),
            draft_prompt: Some("hi".into()),
            draft_config: None,
            name: None,
            name_source: None,
            sort_order: Some(1.0),
            created_at: "2026-01-01T00:00:00.000Z".into(),
        })
        .await
        .unwrap();

    let r = routes(store.clone());
    let body = StartDraftBody {
        draft_prompt: "hi".into(),
        draft_config: draft_config(DraftEntryPoint::Global, "m"),
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let err = r.start_session("gd1", &body).await.unwrap_err();
    assert!(matches!(err, StartError::Validation(_)));
}

#[tokio::test]
async fn start_not_drafting_403() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s-running", "p1"));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let body = StartDraftBody {
        draft_prompt: "x".into(),
        draft_config: draft_config(DraftEntryPoint::Direct, "m"),
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let err = r.start_session("s-running", &body).await.unwrap_err();
    assert!(matches!(err, StartError::NotDrafting(_)));
}

#[tokio::test]
async fn start_empty_prompt_400() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let body = StartDraftBody {
        draft_prompt: "   ".into(),
        draft_config: draft_config(DraftEntryPoint::Direct, "m"),
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let err = r.start_session("s-draft", &body).await.unwrap_err();
    assert!(matches!(err, StartError::Validation(_)));
}

#[tokio::test]
async fn start_missing_mode_id_400() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut cfg = draft_config(DraftEntryPoint::Direct, "m");
    cfg.mode_id = None;
    let body = StartDraftBody {
        draft_prompt: "x".into(),
        draft_config: cfg,
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let err = r.start_session("s-draft", &body).await.unwrap_err();
    assert!(matches!(err, StartError::Validation(_)));
}

#[tokio::test]
async fn start_direct_entry_promotes_to_direct() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let body = StartDraftBody {
        draft_prompt: "do the thing".into(),
        draft_config: draft_config(DraftEntryPoint::Direct, "my-mode"),
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let res = r.start_session("s-draft", &body).await.unwrap();
    assert_eq!(
        res,
        StartDraftResult {
            ok: true,
            worktree_id: None,
            worktree: None,
            account_id: None,
        }
    );

    let project = store.get_project("p1").await.unwrap();
    let s = &project.direct_sessions[0];
    assert_eq!(s.lifecycle.state, LifecycleState::NotStarted);
    assert_eq!(s.mode_id.as_deref(), Some("my-mode"));
    assert_eq!(s.worktree_id, None);
    assert!(s.initial_prompt.as_deref() == Some("do the thing"));
    assert_eq!(s.draft_prompt, None);
    assert_eq!(s.draft_config, None);
}

#[tokio::test]
async fn start_direct_entry_broadcasts_session_updated_with_channel() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut rx = r.broadcaster.subscribe();
    let body = StartDraftBody {
        draft_prompt: "do the thing".into(),
        draft_config: draft_config(DraftEntryPoint::Direct, "my-mode"),
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    r.start_session("s-draft", &body).await.unwrap();

    // No existing worktree here, so the plain `session:updated` broadcast
    // must still carry the session's channel (backported from main's TS fix
    // — DraftComposer needs `channel` on every session:updated, not only the
    // worktree-attached ones).
    let mut saw_session_updated_with_channel = false;
    while let Ok(ev) = rx.try_recv() {
        if let ServerEvent::SessionUpdated {
            session_id,
            worktree_id,
            channel,
            ..
        } = ev
        {
            assert_eq!(session_id, "s-draft");
            assert_eq!(worktree_id, None);
            assert_eq!(channel, Some(Channel::Json));
            saw_session_updated_with_channel = true;
        }
    }
    assert!(
        saw_session_updated_with_channel,
        "expected a session:updated broadcast carrying the channel"
    );
}

#[tokio::test]
async fn start_tab_entry_promotes_into_worktree() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    w.sessions.push(drafting_session("s-tab", "p1", Some("w1")));
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut rx = r.broadcaster.subscribe();
    let body = StartDraftBody {
        draft_prompt: "tab task".into(),
        draft_config: draft_config(DraftEntryPoint::Tab, "my-mode"),
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let res = r.start_session("s-tab", &body).await.unwrap();
    let mut saw_channel = false;
    while let Ok(ev) = rx.try_recv() {
        if let ServerEvent::SessionUpdated {
            worktree_id,
            channel,
            ..
        } = ev
        {
            assert_eq!(worktree_id.as_deref(), Some("w1"));
            assert_eq!(channel, Some(Channel::Json));
            saw_channel = true;
        }
    }
    assert!(saw_channel, "expected session:updated to carry the channel");
    // The HTTP response must report worktreeId even though the worktree
    // already existed — the web-ui navigates off this response synchronously
    // and previously fell back to `undefined`/`None` here, which routed the
    // just-started agent to the direct-session `/session/:id` URL instead of
    // `/worktree/:id` (backported from main's TS fix for the same bug).
    assert_eq!(res.worktree_id.as_deref(), Some("w1"));
    assert_eq!(res.worktree, None);

    let project = store.get_project("p1").await.unwrap();
    assert_eq!(
        project.worktrees[0].sessions.len(),
        1,
        "must not duplicate the session inside the worktree"
    );
    let s = &project.worktrees[0].sessions[0];
    assert_eq!(s.id, "s-tab");
    assert_eq!(s.worktree_id.as_deref(), Some("w1"));
    assert_eq!(s.lifecycle.state, LifecycleState::NotStarted);
    assert!(!s.is_main);
}

#[tokio::test]
async fn start_global_entry_existing_worktree_promotes_into_selected_worktree() {
    // Regression test for a live-reproduced bug (against :7141, confirmed
    // identical on the TS daemon — not Rust-port-specific): the global
    // composer's New/Existing worktree radios (rendered whenever
    // `useWorktree` is checked, same UI as entryPoint "worktree") used to be
    // pure unsent state server-side — `is_worktree_new` only checked
    // `entry_point == Global && use_worktree == Some(true)`, with no
    // `worktree_choice` branch at all, so picking a specific existing
    // worktree here always minted a brand-new one instead.
    let (_d, store) = store();
    let mut p = make_project("p1");
    let w = make_worktree("w1");
    p.worktrees.push(w);
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut cfg = draft_config(DraftEntryPoint::Global, "my-mode");
    cfg.use_worktree = Some(true);
    cfg.worktree_choice = Some(WorktreeChoice::Existing);
    cfg.existing_worktree_id = Some("w1".into());
    let body = StartDraftBody {
        draft_prompt: "use the worktree I picked".into(),
        draft_config: cfg,
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let res = r.start_session("s-draft", &body).await.unwrap();

    // Must land in the SELECTED worktree, not a new one — and the response
    // must say so (same self-sufficient-response invariant as the tab case).
    assert_eq!(res.worktree_id.as_deref(), Some("w1"));
    assert_eq!(res.worktree, None, "no NEW worktree was created");

    let project = store.get_project("p1").await.unwrap();
    assert_eq!(project.worktrees.len(), 1, "no second worktree was minted");
    assert_eq!(project.worktrees[0].sessions.len(), 1);
    assert_eq!(project.worktrees[0].sessions[0].id, "s-draft");
    assert!(project.direct_sessions.is_empty());
}

#[tokio::test]
async fn start_global_entry_no_worktree_opinion_is_still_unknown_400() {
    // Guards the fix above against over-widening: entryPoint "global" with
    // `useWorktree` genuinely unset must remain neither direct nor
    // worktree-new — this is `start_unknown_entry_point_400`'s exact
    // construction, duplicated here as an explicit regression pin so a
    // future edit to the `is_direct`/`wants_new_worktree` conditions can't
    // silently swallow this case again (an earlier draft of this very fix
    // did exactly that, changing `use_worktree == Some(false)` to
    // `use_worktree != Some(true)` for the "global" `is_direct` arm, which
    // made `None` match too).
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut cfg = draft_config(DraftEntryPoint::Global, "m");
    cfg.use_worktree = None;
    let body = StartDraftBody {
        draft_prompt: "x".into(),
        draft_config: cfg,
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let err = r.start_session("s-draft", &body).await.unwrap_err();
    assert!(matches!(err, StartError::Validation(_)));
}

#[tokio::test]
async fn start_direct_entry_existing_worktree_promotes_into_selected_worktree() {
    // Regression test: entryPoint "direct" used to ignore `useWorktree`
    // entirely (`is_direct` matched `entry_point == Direct` unconditionally)
    // — the composer renders the "Use worktree" checkbox for this entry
    // point too, so checking it and picking an existing worktree was a
    // silently-dead control.
    let (_d, store) = store();
    let mut p = make_project("p1");
    let w = make_worktree("w1");
    p.worktrees.push(w);
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut cfg = draft_config(DraftEntryPoint::Direct, "my-mode");
    cfg.use_worktree = Some(true);
    cfg.worktree_choice = Some(WorktreeChoice::Existing);
    cfg.existing_worktree_id = Some("w1".into());
    let body = StartDraftBody {
        draft_prompt: "actually put this in w1".into(),
        draft_config: cfg,
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let res = r.start_session("s-draft", &body).await.unwrap();

    assert_eq!(res.worktree_id.as_deref(), Some("w1"));
    let project = store.get_project("p1").await.unwrap();
    assert_eq!(project.worktrees[0].sessions.len(), 1);
    assert_eq!(project.worktrees[0].sessions[0].id, "s-draft");
    assert!(project.direct_sessions.is_empty());
}

#[tokio::test]
async fn start_unknown_entry_point_400() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut cfg = draft_config(DraftEntryPoint::Global, "m");
    cfg.use_worktree = None; // neither true (worktree-new) nor false (direct)
    let body = StartDraftBody {
        draft_prompt: "x".into(),
        draft_config: cfg,
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let err = r.start_session("s-draft", &body).await.unwrap_err();
    assert!(matches!(err, StartError::Validation(_)));
}

#[tokio::test]
async fn start_worktree_new_on_nongit_project_returns_notgit() {
    // R8/R9: the `/start` "new worktree" path (what DraftComposer's Tier1 flow
    // calls, NOT WorktreeRoutes::create_worktree) must gate on git too — a
    // non-git project must yield StartError::NotGit (mapped to 422 NOT_GIT)
    // instead of reaching raw git commands and 500ing with "Failed to create
    // worktree".
    let (_d, store) = store();
    let dir = tempdir().unwrap();
    let mut p = make_project("p1");
    p.absolute_path = dir.path().to_string_lossy().to_string();
    p.is_git = false;
    p.default_branch = None;
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut cfg = draft_config(DraftEntryPoint::Worktree, "m");
    cfg.worktree_choice = Some(WorktreeChoice::New);
    let body = StartDraftBody {
        draft_prompt: "new worktree on non-git".into(),
        draft_config: cfg,
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let err = r.start_session("s-draft", &body).await.unwrap_err();
    assert!(matches!(err, StartError::NotGit));
}

#[tokio::test]
#[ignore = "requires a live git repo (git worktree add)"]
async fn start_worktree_new_promotes_into_new_worktree() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(drafting_session("s-draft", "p1", None));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut cfg = draft_config(DraftEntryPoint::Worktree, "my-mode");
    cfg.worktree_choice = Some(WorktreeChoice::New);
    let body = StartDraftBody {
        draft_prompt: "new worktree task".into(),
        draft_config: cfg,
        skip_auto_turn: Some(true),
        review_comment_ids: None,
    };
    let res = r.start_session("s-draft", &body).await.unwrap();
    assert!(res.worktree_id.is_some());
    // The response must carry the full serialized worktree — the web-ui
    // registers it in its store synchronously off this response — with
    // mainSessionId resolving to the just-promoted session, not null.
    let worktree = res.worktree.expect("worktree present in response");
    assert_eq!(
        worktree.get("id").and_then(|v| v.as_str()),
        res.worktree_id.as_deref()
    );
    assert_eq!(
        worktree.get("mainSessionId").and_then(|v| v.as_str()),
        Some("s-draft")
    );

    let project = store.get_project("p1").await.unwrap();
    assert_eq!(project.worktrees.len(), 1);
    let w = &project.worktrees[0];
    assert_eq!(w.sessions.len(), 1);
    assert!(w.sessions[0].is_main);
    assert!(project.direct_sessions.is_empty());
}

// ---------------------------------------------------------------------------
// PATCH /sessions/:id/pin
// ---------------------------------------------------------------------------

#[tokio::test]
async fn pin_toggles_and_is_idempotent() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s1", "p1"));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let pin1: PinResult = r.pin_session("s1", true).await.unwrap();
    assert!(pin1.ok);
    assert!(pin1.pinned_at.is_some());

    // Idempotent — same value returns unchanged pinnedAt.
    let project = store.get_project("p1").await.unwrap();
    let pinned_at = project.direct_sessions[0].pinned_at.clone();
    let pin2 = r.pin_session("s1", true).await.unwrap();
    assert_eq!(pin2.pinned_at, pinned_at);

    // Unpin clears.
    let unpin = r.pin_session("s1", false).await.unwrap();
    assert!(unpin.pinned_at.is_none());
    let project = store.get_project("p1").await.unwrap();
    assert!(project.direct_sessions[0].pinned_at.is_none());
}

#[tokio::test]
async fn pin_broadcasts_tri_state_pinned_at() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s1", "p1"));
    add_project(&store, p).await;

    let r = routes(store.clone());
    let mut rx = r.broadcaster.subscribe();
    let pin = r.pin_session("s1", true).await.unwrap();
    // The `pinned-all` list event precedes the entity event; skip it here.
    let next_session_event = |rx: &mut tokio::sync::broadcast::Receiver<ServerEvent>| loop {
        match rx.try_recv().unwrap() {
            ServerEvent::OrderedListUpdated { .. } => continue,
            other => return other,
        }
    };
    match next_session_event(&mut rx) {
        ServerEvent::SessionUpdated { pinned_at, .. } => {
            assert_eq!(pinned_at, Some(pin.pinned_at.clone()));
            assert!(matches!(pinned_at, Some(Some(_))));
        }
        other => panic!("expected session:updated, got {other:?}"),
    }
    r.pin_session("s1", false).await.unwrap();
    match next_session_event(&mut rx) {
        ServerEvent::SessionUpdated { pinned_at, .. } => assert_eq!(pinned_at, Some(None)),
        other => panic!("expected session:updated, got {other:?}"),
    }
}

fn pinned_ids(evs: &[ServerEvent]) -> Vec<Vec<String>> {
    evs.iter()
        .filter_map(|e| match e {
            ServerEvent::OrderedListUpdated {
                scope_key,
                item_ids,
                ..
            } if scope_key == "pinned-all" => Some(item_ids.clone()),
            _ => None,
        })
        .collect()
}

fn drain_events(rx: &mut tokio::sync::broadcast::Receiver<ServerEvent>) -> Vec<ServerEvent> {
    let mut out = Vec::new();
    while let Ok(e) = rx.try_recv() {
        out.push(e);
    }
    out
}

fn pinned_direct(id: &str, at: &str) -> SessionRecord {
    let mut s = make_session(id, "p1");
    s.pinned_at = Some(at.into());
    s
}

async fn list(store: &StoreHandle) -> Vec<String> {
    store.get_ordered_list("pinned-all").await.item_ids
}

#[tokio::test]
async fn pin_direct_session_writes_pinned_all() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s1", "p1"));
    p.direct_sessions.push(make_session("s2", "p1"));
    // "x": a real unpinned session, so the saved order holds a live id.
    p.direct_sessions.push(make_session("x", "p1"));
    add_project(&store, p).await;
    let r = routes(store.clone());
    let mut rx = r.broadcaster.subscribe();

    r.pin_session("s1", true).await.unwrap();
    assert_eq!(list(&store).await, vec!["s1"]);
    let evs = drain_events(&mut rx);
    assert_eq!(pinned_ids(&evs), vec![vec!["s1".to_string()]]);
    // list event comes before the session event
    let lp = evs
        .iter()
        .position(|e| matches!(e, ServerEvent::OrderedListUpdated { .. }))
        .unwrap();
    let sp = evs
        .iter()
        .position(|e| matches!(e, ServerEvent::SessionUpdated { .. }))
        .unwrap();
    assert!(lp < sp);

    // idempotent pin => no event
    r.pin_session("s1", true).await.unwrap();
    assert!(pinned_ids(&drain_events(&mut rx)).is_empty());

    // saved order: s2 lands above s1 and saved ids
    store.set_ordered_list("pinned-all", vec!["x".into()]).await;
    drain_events(&mut rx);
    r.pin_session("s2", true).await.unwrap();
    assert_eq!(list(&store).await, vec!["s2", "s1", "x"]);
    drain_events(&mut rx);

    // unpin removes + event; second unpin emits nothing
    r.pin_session("s1", false).await.unwrap();
    assert_eq!(list(&store).await, vec!["s2", "x"]);
    assert_eq!(pinned_ids(&drain_events(&mut rx)).len(), 1);
    r.pin_session("s1", false).await.unwrap();
    assert!(pinned_ids(&drain_events(&mut rx)).is_empty());
}

#[tokio::test]
async fn pin_direct_session_seeds_unlisted_pins() {
    // no list row; A and B pinned (B newer); pin C => [C, B, A]
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions
        .push(pinned_direct("a", "2026-01-01T00:00:01.000Z"));
    p.direct_sessions
        .push(pinned_direct("b", "2026-01-01T00:00:02.000Z"));
    p.direct_sessions.push(make_session("c", "p1"));
    p.direct_sessions.push(make_session("X", "p1"));
    p.direct_sessions.push(make_session("Y", "p1"));
    add_project(&store, p).await;
    let r = routes(store.clone());
    r.pin_session("c", true).await.unwrap();
    assert_eq!(list(&store).await, vec!["c", "b", "a"]);

    // stored [X, Y] + unlisted pinned A => [C, A, X, Y]
    r.pin_session("c", false).await.unwrap();
    r.pin_session("b", false).await.unwrap();
    store
        .set_ordered_list("pinned-all", vec!["X".into(), "Y".into()])
        .await;
    r.pin_session("c", true).await.unwrap();
    assert_eq!(list(&store).await, vec!["c", "a", "X", "Y"]);
}

#[tokio::test]
async fn pin_keeps_stored_ids_not_in_snapshot_under_cap() {
    // Under the cap nothing is pruned: the project snapshot is read before the
    // list lock, so an id missing from it may be brand new, not deleted.
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s1", "p1"));
    p.direct_sessions.push(make_session("keep", "p1"));
    add_project(&store, p).await;
    store
        .set_ordered_list(
            "pinned-all",
            vec!["deleted-1".into(), "keep".into(), "deleted-2".into()],
        )
        .await;
    let r = routes(store.clone());
    r.pin_session("s1", true).await.unwrap();
    assert_eq!(
        list(&store).await,
        vec!["s1", "deleted-1", "keep", "deleted-2"]
    );
}

#[tokio::test]
async fn pin_drops_dead_ids_first_under_cap_pressure() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s1", "p1"));
    p.direct_sessions.push(make_session("keep", "p1"));
    add_project(&store, p).await;
    let mut stored: Vec<String> = (0..499).map(|i| format!("dead{i}")).collect();
    stored.push("keep".into());
    store.set_ordered_list("pinned-all", stored).await;
    let r = routes(store.clone());
    r.pin_session("s1", true).await.unwrap();
    assert_eq!(list(&store).await, vec!["s1", "keep"]);
}

#[tokio::test]
async fn pin_direct_terminal_session_leaves_list_untouched() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut t = make_session("t1", "p1");
    t.r#type = SessionType::Terminal;
    p.direct_sessions.push(t);
    add_project(&store, p).await;
    let r = routes(store.clone());
    let mut rx = r.broadcaster.subscribe();
    r.pin_session("t1", true).await.unwrap();
    assert!(list(&store).await.is_empty());
    assert!(pinned_ids(&drain_events(&mut rx)).is_empty());
}

#[tokio::test]
async fn pinned_snapshot_breaks_equal_pinned_at_by_id_ascending() {
    let mut p = make_project("p1");
    p.direct_sessions
        .push(pinned_direct("b", "2026-01-01T00:00:05.000Z"));
    p.direct_sessions
        .push(pinned_direct("a", "2026-01-01T00:00:05.000Z"));
    p.direct_sessions
        .push(pinned_direct("c", "2026-01-01T00:00:09.000Z"));
    let snap = vst_routes::ordered_lists::pinned_snapshot(&[p]);
    assert_eq!(snap.pinned, vec!["c", "a", "b"]);
}

#[tokio::test]
async fn pin_seed_skips_superseded_but_keeps_dangling() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut old = pinned_direct("old", "2026-01-01T00:00:05.000Z");
    old.superseded_by = Some("head".into());
    let mut dangling = pinned_direct("dangling", "2026-01-01T00:00:04.000Z");
    dangling.superseded_by = Some("gone".into());
    p.direct_sessions.push(old);
    p.direct_sessions.push(dangling);
    p.direct_sessions.push(make_session("head", "p1"));
    add_project(&store, p).await;
    let r = routes(store.clone());
    // Pin via the SUPERSEDED id: the chain HEAD id is written, not the old id.
    r.pin_session("old", true).await.unwrap();
    let l = list(&store).await;
    assert_eq!(l[0], "head");
    assert!(!l.contains(&"old".to_string()));
    assert!(l.contains(&"dangling".to_string()));
}

#[tokio::test]
async fn pin_session_inside_worktree_enters_list() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    let mut s = make_session("s1", "p1");
    s.worktree_id = Some("w1".into());
    w.sessions.push(s);
    p.worktrees.push(w);
    add_project(&store, p).await;
    let r = routes(store.clone());
    let mut rx = r.broadcaster.subscribe();

    r.pin_session("s1", true).await.unwrap();
    assert_eq!(list(&store).await, vec!["s1"]);
    assert_eq!(pinned_ids(&drain_events(&mut rx)), vec![vec!["s1"]]);
    // unpin removes from pinned-all and emits OrderedListUpdated
    r.pin_session("s1", false).await.unwrap();
    assert!(list(&store).await.is_empty());
    assert_eq!(
        pinned_ids(&drain_events(&mut rx)),
        vec![Vec::<String>::new()]
    );
}

#[tokio::test]
async fn pin_missing_404() {
    let (_d, store) = store();
    let r = routes(store.clone());
    let err = r.pin_session("nope", true).await.unwrap_err();
    assert!(matches!(err, MutateError::NotFound(_)));
}

// ---------------------------------------------------------------------------
// PATCH /sessions/:id/rename
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rename_sets_user_name_and_clears_with_empty() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.worktrees.push(make_worktree("w1"));
    let mut w = p.worktrees[0].clone();
    w.sessions.push(make_session("s1", "p1"));
    p.worktrees[0] = w;
    add_project(&store, p).await;

    let r = routes(store.clone());
    let res: RenameSessionResult = r.rename_session("s1", "My Renamed Agent").await.unwrap();
    assert_eq!(res.name.as_deref(), Some("My Renamed Agent"));

    let project = store.get_project("p1").await.unwrap();
    let s = &project.worktrees[0].sessions[0];
    assert_eq!(s.name.as_deref(), Some("My Renamed Agent"));
    assert_eq!(s.name_source, Some(SessionNameSource::User));

    // Empty clears back to None.
    let cleared = r.rename_session("s1", "   ").await.unwrap();
    assert_eq!(cleared.name, None);
    let project = store.get_project("p1").await.unwrap();
    assert!(project.worktrees[0].sessions[0].name.is_none());
}

#[tokio::test]
async fn rename_truncates_to_60_chars() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    p.direct_sessions.push(make_session("s1", "p1"));
    add_project(&store, p).await;

    let long = "a".repeat(100);
    let r = routes(store.clone());
    let res = r.rename_session("s1", &long).await.unwrap();
    assert_eq!(res.name.as_deref().unwrap().chars().count(), 60);
}

// ---------------------------------------------------------------------------
// PATCH /sessions/:id/reorder
// ---------------------------------------------------------------------------

#[tokio::test]
async fn reorder_persists_worktree_sort_order() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    w.sessions.push(make_session("s1", "p1"));
    p.worktrees.push(w);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let res: ReorderSessionResult = r.reorder_session("s1", 12.5).await.unwrap();
    assert_eq!(res.sort_order, 12.5);
    let project = store.get_project("p1").await.unwrap();
    assert_eq!(project.worktrees[0].sessions[0].sort_order, 12.5);
}

#[tokio::test]
async fn reorder_persists_global_draft_sort_order() {
    let (_d, store) = store();
    store
        .add_global_draft(&vst_store::global_drafts::GlobalDraftRow {
            id: "gd1".into(),
            draft_prompt: None,
            draft_config: None,
            name: None,
            name_source: None,
            sort_order: Some(1.0),
            created_at: "2026-01-01T00:00:00.000Z".into(),
        })
        .await
        .unwrap();

    let r = routes(store.clone());
    let res = r.reorder_session("gd1", 99.0).await.unwrap();
    assert_eq!(res.sort_order, 99.0);
    let row = store.get_global_draft("gd1").await.unwrap();
    assert_eq!(row.sort_order, Some(99.0));
}

// ---------------------------------------------------------------------------
// PATCH /sessions/:id/delink
// ---------------------------------------------------------------------------

#[tokio::test]
async fn delink_clears_parent_session_id() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut s = make_session("s-child", "p1");
    s.parent_session_id = Some("s-parent".into());
    p.direct_sessions.push(s);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let res: DelinkResult = r.delink_session("s-child").await.unwrap();
    let _ = res;
    let project = store.get_project("p1").await.unwrap();
    assert!(project.direct_sessions[0].parent_session_id.is_none());
}

#[tokio::test]
async fn delink_archived_session_400() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut s = make_session("s-archived", "p1");
    s.archived_at = Some("2026-01-01T00:00:00.000Z".into());
    p.direct_sessions.push(s);
    add_project(&store, p).await;

    let r = routes(store.clone());
    let err = r.delink_session("s-archived").await.unwrap_err();
    assert!(matches!(err, MutateError::Archived(_)));
}

// ---------------------------------------------------------------------------
// Re-exports of group-A helpers stay reachable (compile sanity)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn find_session_context_and_worktree_still_work() {
    let (_d, store) = store();
    let mut p = make_project("p1");
    let mut w = make_worktree("w1");
    w.sessions.push(make_session("s1", "p1"));
    p.worktrees.push(w);
    add_project(&store, p).await;

    let c = find_session_context(&store, "s1").await.unwrap();
    match c {
        SessionContext::Worktree { .. } => {}
        other => panic!("unexpected {:?}", std::mem::discriminant(&other)),
    }
    let (_, w) = find_worktree_context(&store, "w1").await.unwrap();
    assert_eq!(w.id, "w1");
}
