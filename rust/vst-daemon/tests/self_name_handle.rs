//! Owner tests for the self-name handle: the session rename (which never
//! touches the worktree), idempotency, user/agent names never clobbered,
//! non-agent/direct sessions, the stale spawn write-back (Decision 8), the
//! user-rename regression, and the separate worktree self-name with its guards
//! (main only, still auto-named, dedupe, legacy rows without `nameSource`).
//!
//! Plain store + broadcaster; no daemon is spawned and no TCP port is bound.

use std::collections::HashMap;
use std::sync::Arc;

use tempfile::TempDir;

use vst_agents::json_agent_registry::JsonAgentRegistry;
use vst_daemon::self_name::{SelfNameError, SelfNameHandle};
use vst_lifecycle::subagent_notify::SubagentNotifyHandle;
use vst_routes::sessions::SessionRoutes;
use vst_routes::terminal_delivery::build_terminal_delivery;
use vst_store::StoreHandle;
use vst_types::events::{Broadcaster, ServerEvent};
use vst_types::rest::self_name::{SelfNameSkip, WorktreeSelfNameSkip};
use vst_types::{
    LifecycleState, ProjectRecord, SessionLifecycle, SessionNameSource, SessionRecord, SessionType,
    WorktreeRecord,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

const ISO: &str = "2026-01-01T00:00:00.000Z";

fn session(id: &str, worktree: Option<&str>) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: worktree.map(Into::into),
        project_id: "p1".into(),
        is_main: false,
        sort_order: 0.0,
        r#type: SessionType::Agent,
        mode_id: None,
        mode_icon: None,
        account_id: None,
        name: None,
        name_source: None,
        tmux_name: format!("{id}-pane"),
        use_tmux: true,
        channel: None,
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
            reason: None,
            last_transition_at: ISO.into(),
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
        parent_session_id: None,
        superseded_by: None,
        pr: None,
        last_activity_at: None,
        last_line: None,
        last_tool: None,
    }
}

/// An agent session with the fields this owner reads set explicitly.
fn agent(
    id: &str,
    worktree: Option<&str>,
    is_main: bool,
    name: Option<&str>,
    source: Option<SessionNameSource>,
) -> SessionRecord {
    let mut s = session(id, worktree);
    s.is_main = is_main;
    s.name = name.map(str::to_string);
    s.name_source = source;
    s
}

/// A worktree written before `nameSource` existed (`None`): its state is
/// derived from the main session.
fn worktree(id: &str, name: Option<&str>, sessions: Vec<SessionRecord>) -> WorktreeRecord {
    WorktreeRecord {
        name_source: None,
        id: id.into(),
        name: name.map(str::to_string),
        branch: format!("feat-{id}"),
        branch_is_placeholder: None,
        base_branch: "main".into(),
        base_sha: "a".repeat(40),
        created_at: ISO.into(),
        pinned_at: None,
        hidden_at: None,
        sort_order: 0.0,
        terminal_seq: Some(0),
        agent_seq: Some(1),
        lsp_enabled: None,
        sessions,
        open_files: vec![],
    }
}

/// A worktree with an explicit `nameSource`, as new daemons write it.
fn worktree_src(
    id: &str,
    name: Option<&str>,
    source: SessionNameSource,
    sessions: Vec<SessionRecord>,
) -> WorktreeRecord {
    let mut w = worktree(id, name, sessions);
    w.name_source = Some(source);
    w
}

fn project(worktrees: Vec<WorktreeRecord>, direct_sessions: Vec<SessionRecord>) -> ProjectRecord {
    ProjectRecord {
        id: "p1".into(),
        absolute_path: "/tmp/p1".into(),
        prefix: "vs".into(),
        is_git: false,
        default_branch: None,
        created_at: ISO.into(),
        hidden: None,
        direct_sessions,
        direct_session_seq: Some(1),
        worktrees,
        next_worktree_num: Some(2),
        lsp_enabled: None,
        open_files: vec![],
    }
}

struct H {
    _tmp: TempDir,
    store: StoreHandle,
    broadcaster: Broadcaster,
    handle: SelfNameHandle,
}

impl H {
    async fn new(worktrees: Vec<WorktreeRecord>, direct: Vec<SessionRecord>) -> H {
        let tmp = tempfile::tempdir().unwrap();
        let store = StoreHandle::open(tmp.path().join("t.db")).unwrap();
        store.add_project(project(worktrees, direct)).await.unwrap();
        let broadcaster = Broadcaster::new(64);
        let handle = SelfNameHandle::new(store.clone(), broadcaster.clone());
        H {
            _tmp: tmp,
            store,
            broadcaster,
            handle,
        }
    }

    async fn session(&self, id: &str) -> SessionRecord {
        self.store.find_session(id).await.expect("session").1
    }

    async fn worktree(&self, id: &str) -> WorktreeRecord {
        self.store
            .get_project("p1")
            .await
            .expect("project")
            .worktrees
            .into_iter()
            .find(|w| w.id == id)
            .expect("worktree")
    }

    async fn worktree_name(&self, id: &str) -> Option<String> {
        self.worktree(id).await.name
    }
}

/// `SessionRoutes` with inert handles, exactly as `sessions_group_a.rs` builds
/// it — enough for `rename_session` (store + broadcaster).
fn session_routes(store: StoreHandle, broadcaster: Broadcaster) -> SessionRoutes {
    SessionRoutes {
        store: store.clone(),
        broadcaster: broadcaster.clone(),
        json_registry: Arc::new(JsonAgentRegistry::new()),
        direct_ptys: std::sync::RwLock::new(HashMap::new()),
        direct_streams: Arc::new(std::sync::Mutex::new(HashMap::new())),
        tmux: vst_proc::test_support::isolated_tmux(),
        daemon_port: 3999,
        json_unsupported: Arc::new(|_| None),
        subagent_notify: SubagentNotifyHandle::new(),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: vst_routes::model_catalog::ModelCatalog::default(),
        handoff_timeout: std::time::Duration::from_secs(120),
        reset_cancels: vst_routes::sessions::ResetCancels::default(),
        terminal_delivery: build_terminal_delivery(
            store,
            broadcaster,
            Arc::new(vst_proc::test_support::isolated_tmux()),
            None,
        ),
        accounts: None,
    }
}

#[tokio::test]
async fn main_session_rename_leaves_the_worktree_alone() {
    let h = H::new(
        vec![worktree_src(
            "w1",
            Some("Fix draft tab"),
            SessionNameSource::Auto,
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("Fix draft tab"),
                Some(SessionNameSource::Auto),
            )],
        )],
        vec![],
    )
    .await;
    let mut rx = h.broadcaster.subscribe();

    let r = h
        .handle
        .self_name("s1", "Fix tab draft badge")
        .await
        .unwrap();
    assert!(r.ok);
    assert!(r.applied);
    assert_eq!(r.name.as_deref(), Some("Fix tab draft badge"));
    assert_eq!(r.reason, None);

    let s = h.session("s1").await;
    assert_eq!(s.name.as_deref(), Some("Fix tab draft badge"));
    assert_eq!(s.name_source, Some(SessionNameSource::Agent));
    let w = h.worktree("w1").await;
    assert_eq!(
        w.name.as_deref(),
        Some("Fix draft tab"),
        "worktree untouched"
    );
    assert_eq!(w.name_source, Some(SessionNameSource::Auto));

    match rx.try_recv().expect("session:updated broadcast") {
        ServerEvent::SessionUpdated {
            session_id, name, ..
        } => {
            assert_eq!(session_id, "s1");
            assert_eq!(name.as_deref(), Some("Fix tab draft badge"));
        }
        other => panic!("unexpected event: {other:?}"),
    }
    assert!(
        rx.try_recv().is_err(),
        "no worktree event from a session name"
    );
}

#[tokio::test]
async fn second_call_is_already_named_and_unchanged() {
    let h = H::new(
        vec![worktree(
            "w1",
            Some("placeholder"),
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("placeholder"),
                Some(SessionNameSource::Auto),
            )],
        )],
        vec![],
    )
    .await;
    h.handle.self_name("s1", "First title").await.unwrap();
    let mut rx = h.broadcaster.subscribe();

    let r = h.handle.self_name("s1", "Second title").await.unwrap();
    assert!(r.ok);
    assert!(!r.applied);
    assert_eq!(r.reason, Some(SelfNameSkip::AlreadyNamed));
    assert_eq!(r.name.as_deref(), Some("First title"));

    let s = h.session("s1").await;
    assert_eq!(s.name.as_deref(), Some("First title"));
    assert_eq!(s.name_source, Some(SessionNameSource::Agent));
    assert_eq!(h.worktree_name("w1").await.as_deref(), Some("placeholder"));
    assert!(rx.try_recv().is_err(), "a skip broadcasts nothing");
}

#[tokio::test]
async fn user_named_session_is_never_overwritten() {
    let h = H::new(
        vec![worktree(
            "w1",
            Some("User worktree"),
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("User chosen name"),
                Some(SessionNameSource::User),
            )],
        )],
        vec![],
    )
    .await;
    let mut rx = h.broadcaster.subscribe();

    let r = h.handle.self_name("s1", "Agent title").await.unwrap();
    assert!(!r.applied);
    assert_eq!(r.reason, Some(SelfNameSkip::UserNamed));
    assert_eq!(r.name.as_deref(), Some("User chosen name"));

    let s = h.session("s1").await;
    assert_eq!(s.name.as_deref(), Some("User chosen name"));
    assert_eq!(s.name_source, Some(SessionNameSource::User));
    assert!(rx.try_recv().is_err(), "a skip broadcasts nothing");
}

#[tokio::test]
async fn session_names_are_deduped_within_the_worktree() {
    let h = H::new(
        vec![worktree(
            "w1",
            None,
            vec![
                agent(
                    "s1",
                    Some("w1"),
                    true,
                    Some("Fix tab"),
                    Some(SessionNameSource::Agent),
                ),
                agent("s2", Some("w1"), false, Some("placeholder"), None),
            ],
        )],
        vec![],
    )
    .await;
    let r = h.handle.self_name("s2", "fix TAB").await.unwrap();
    assert_eq!(r.name.as_deref(), Some("fix TAB 2"));
}

/// A reset keeps its predecessor archived in the worktree's list. The
/// replacement main agent must still get plain "Main", not "Main 2".
#[tokio::test]
async fn archived_predecessor_does_not_dedupe_main() {
    let mut old = agent(
        "s1",
        Some("w1"),
        false,
        Some("Main"),
        Some(SessionNameSource::Agent),
    );
    old.archived_at = Some(ISO.into());
    let h = H::new(
        vec![worktree_src(
            "w1",
            Some("Draft tab polish"),
            SessionNameSource::Agent,
            vec![
                old,
                agent(
                    "s2",
                    Some("w1"),
                    true,
                    Some("placeholder"),
                    Some(SessionNameSource::Auto),
                ),
            ],
        )],
        vec![],
    )
    .await;
    let r = h.handle.self_name("s2", "Main").await.unwrap();
    assert!(r.applied);
    assert_eq!(r.name.as_deref(), Some("Main"));
}

// --- worktree self-name -----------------------------------------------------

/// The main agent, after naming its session (Prompt A order), names the
/// worktree: the session name no longer equals the worktree's, which must not
/// matter because `nameSource=auto` decides.
#[tokio::test]
async fn main_agent_names_an_auto_named_worktree() {
    let h = H::new(
        vec![worktree_src(
            "w1",
            Some("Fix draft tab"),
            SessionNameSource::Auto,
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("Fix draft tab"),
                Some(SessionNameSource::Auto),
            )],
        )],
        vec![],
    )
    .await;
    h.handle.self_name("s1", "Fix tab badge").await.unwrap();
    let mut rx = h.broadcaster.subscribe();

    let r = h
        .handle
        .self_name_worktree("w1", "s1", "\"Draft tab polish.\"")
        .await
        .unwrap();
    assert!(r.ok && r.applied);
    assert_eq!(r.name.as_deref(), Some("Draft tab polish"), "title cleaned");
    assert_eq!(r.reason, None);

    let w = h.worktree("w1").await;
    assert_eq!(w.name.as_deref(), Some("Draft tab polish"));
    assert_eq!(w.name_source, Some(SessionNameSource::Agent));
    assert_eq!(
        h.session("s1").await.name.as_deref(),
        Some("Fix tab badge"),
        "the session keeps its own name"
    );

    match rx.try_recv().expect("worktree:updated broadcast") {
        ServerEvent::WorktreeUpdated { worktree } => {
            assert_eq!(worktree.get("id").and_then(|v| v.as_str()), Some("w1"));
            assert_eq!(
                worktree.get("name").and_then(|v| v.as_str()),
                Some("Draft tab polish")
            );
        }
        other => panic!("unexpected event: {other:?}"),
    }
    assert!(rx.try_recv().is_err(), "exactly one event");

    // Second call: already named, nothing written.
    let r = h
        .handle
        .self_name_worktree("w1", "s1", "Something else")
        .await
        .unwrap();
    assert!(!r.applied);
    assert_eq!(r.reason, Some(WorktreeSelfNameSkip::AlreadyNamed));
    assert_eq!(r.name.as_deref(), Some("Draft tab polish"));
    assert!(rx.try_recv().is_err(), "a skip broadcasts nothing");
}

#[tokio::test]
async fn non_main_caller_is_skipped() {
    let h = H::new(
        vec![
            worktree_src(
                "w1",
                Some("placeholder"),
                SessionNameSource::Auto,
                vec![
                    agent("s1", Some("w1"), true, Some("placeholder"), None),
                    agent("s2", Some("w1"), false, None, None),
                ],
            ),
            worktree_src(
                "w2",
                Some("other"),
                SessionNameSource::Auto,
                vec![agent("s3", Some("w2"), true, None, None)],
            ),
        ],
        vec![],
    )
    .await;

    for caller in ["s2", "s3"] {
        let r = h
            .handle
            .self_name_worktree("w1", caller, "Goal")
            .await
            .unwrap();
        assert!(!r.applied, "{caller}");
        assert_eq!(r.reason, Some(WorktreeSelfNameSkip::NotMain), "{caller}");
        assert_eq!(r.name.as_deref(), Some("placeholder"));
    }
    assert_eq!(h.worktree_name("w1").await.as_deref(), Some("placeholder"));
}

#[tokio::test]
async fn user_named_worktree_is_never_overwritten() {
    let h = H::new(
        vec![worktree_src(
            "w1",
            Some("My worktree"),
            SessionNameSource::User,
            vec![agent("s1", Some("w1"), true, Some("placeholder"), None)],
        )],
        vec![],
    )
    .await;
    let r = h
        .handle
        .self_name_worktree("w1", "s1", "Goal")
        .await
        .unwrap();
    assert!(!r.applied);
    assert_eq!(r.reason, Some(WorktreeSelfNameSkip::UserNamed));
    assert_eq!(r.name.as_deref(), Some("My worktree"));
    assert_eq!(h.worktree_name("w1").await.as_deref(), Some("My worktree"));
}

/// Rows written before `nameSource` existed: derived from the main session.
#[tokio::test]
async fn legacy_worktree_state_is_derived() {
    let h = H::new(
        vec![
            // Still the shared placeholder → auto.
            worktree(
                "w1",
                Some("slug one"),
                vec![agent(
                    "s1",
                    Some("w1"),
                    true,
                    Some("slug one"),
                    Some(SessionNameSource::Auto),
                )],
            ),
            // Renamed by the user (differs from the main session) → user.
            worktree(
                "w2",
                Some("User picked"),
                vec![agent(
                    "s2",
                    Some("w2"),
                    true,
                    Some("slug two"),
                    Some(SessionNameSource::Auto),
                )],
            ),
            // The earlier combined `vst agent name` renamed both → already named.
            worktree(
                "w3",
                Some("Agent picked"),
                vec![agent(
                    "s3",
                    Some("w3"),
                    true,
                    Some("Agent picked"),
                    Some(SessionNameSource::Agent),
                )],
            ),
        ],
        vec![],
    )
    .await;

    let r = h
        .handle
        .self_name_worktree("w1", "s1", "Goal")
        .await
        .unwrap();
    assert!(r.applied);
    let r = h
        .handle
        .self_name_worktree("w2", "s2", "Goal")
        .await
        .unwrap();
    assert_eq!(r.reason, Some(WorktreeSelfNameSkip::UserNamed));
    let r = h
        .handle
        .self_name_worktree("w3", "s3", "Goal")
        .await
        .unwrap();
    assert_eq!(r.reason, Some(WorktreeSelfNameSkip::AlreadyNamed));
}

/// Prompt A order on a worktree saved before `nameSource`: the session is named
/// first, which would otherwise make the derived state read `UserNamed`.
#[tokio::test]
async fn legacy_worktree_still_names_after_the_session_does() {
    let h = H::new(
        vec![worktree(
            "w1",
            Some("slug"),
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("slug"),
                Some(SessionNameSource::Auto),
            )],
        )],
        vec![],
    )
    .await;
    h.handle.self_name("s1", "Fix tab badge").await.unwrap();
    assert_eq!(
        h.worktree("w1").await.name_source,
        Some(SessionNameSource::Auto),
        "the derived state is frozen by the session rename"
    );
    let r = h
        .handle
        .self_name_worktree("w1", "s1", "Draft tab polish")
        .await
        .unwrap();
    assert!(r.applied, "{r:?}");
    assert_eq!(
        h.worktree_name("w1").await.as_deref(),
        Some("Draft tab polish")
    );
}

/// `nameSource` survives SQLite, not only the store's in-memory cache.
#[tokio::test]
async fn worktree_name_source_persists_across_reopen() {
    let h = H::new(
        vec![worktree_src(
            "w1",
            None,
            SessionNameSource::Auto,
            vec![agent("s1", Some("w1"), true, None, None)],
        )],
        vec![],
    )
    .await;
    h.handle
        .self_name_worktree("w1", "s1", "Goal")
        .await
        .unwrap();
    drop(h.handle);
    let db = h._tmp.path().join("t.db");
    drop(h.store);
    let reopened = StoreHandle::open(db).unwrap();
    let w = reopened
        .get_project("p1")
        .await
        .unwrap()
        .worktrees
        .into_iter()
        .find(|w| w.id == "w1")
        .unwrap();
    assert_eq!(w.name.as_deref(), Some("Goal"));
    assert_eq!(w.name_source, Some(SessionNameSource::Agent));
}

#[tokio::test]
async fn worktree_names_are_deduped_across_the_project() {
    let h = H::new(
        vec![
            worktree_src(
                "w1",
                None,
                SessionNameSource::Auto,
                vec![agent("s1", Some("w1"), true, None, None)],
            ),
            worktree_src("w2", Some("Draft polish"), SessionNameSource::Agent, vec![]),
        ],
        vec![],
    )
    .await;
    let r = h
        .handle
        .self_name_worktree("w1", "s1", "draft polish")
        .await
        .unwrap();
    assert_eq!(r.name.as_deref(), Some("draft polish 2"));
}

#[tokio::test]
async fn worktree_self_name_errors() {
    let mut t = session("t1", Some("w1"));
    t.r#type = SessionType::Terminal;
    t.is_main = true;
    let h = H::new(
        vec![worktree_src("w1", None, SessionNameSource::Auto, vec![t])],
        vec![],
    )
    .await;

    assert!(matches!(
        h.handle.self_name_worktree("w1", "t1", "Goal").await,
        Err(SelfNameError::NotAgent)
    ));
    assert!(matches!(
        h.handle.self_name_worktree("w1", "nope", "Goal").await,
        Err(SelfNameError::NotFound)
    ));
    assert!(matches!(
        h.handle.self_name_worktree("w-missing", "t1", "Goal").await,
        Err(SelfNameError::NotFound)
    ));
    assert!(matches!(
        h.handle.self_name_worktree("w1", "t1", "  ").await,
        Err(SelfNameError::EmptyName)
    ));
}

#[tokio::test]
async fn terminal_session_is_not_agent_and_unknown_id_is_not_found() {
    let mut t = session("t1", None);
    t.r#type = SessionType::Terminal;
    let h = H::new(vec![], vec![t]).await;

    assert!(matches!(
        h.handle.self_name("t1", "Terminal title").await,
        Err(SelfNameError::NotAgent)
    ));
    assert!(matches!(
        h.handle.self_name("nope", "Agent title").await,
        Err(SelfNameError::NotFound)
    ));
}

#[tokio::test]
async fn empty_title_after_cleaning_is_rejected() {
    let h = H::new(
        vec![worktree(
            "w1",
            None,
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("placeholder"),
                Some(SessionNameSource::Auto),
            )],
        )],
        vec![],
    )
    .await;

    for raw in ["", "   ", "\"\"", "!!"] {
        assert!(
            matches!(
                h.handle.self_name("s1", raw).await,
                Err(SelfNameError::EmptyName)
            ),
            "raw {raw:?} must be empty_name"
        );
    }
    assert_eq!(h.session("s1").await.name.as_deref(), Some("placeholder"));
    assert_eq!(
        h.session("s1").await.name_source,
        Some(SessionNameSource::Auto)
    );
}

#[tokio::test]
async fn direct_session_is_renamed_without_a_worktree() {
    let h = H::new(
        vec![],
        vec![agent(
            "sd1",
            None,
            false,
            Some("placeholder"),
            Some(SessionNameSource::Auto),
        )],
    )
    .await;
    let mut rx = h.broadcaster.subscribe();

    let r = h.handle.self_name("sd1", "Direct title").await.unwrap();
    assert!(r.applied);
    let s = h.session("sd1").await;
    assert_eq!(s.name.as_deref(), Some("Direct title"));
    assert_eq!(s.name_source, Some(SessionNameSource::Agent));

    match rx.try_recv().expect("session:updated broadcast") {
        ServerEvent::SessionUpdated { session_id, .. } => assert_eq!(session_id, "sd1"),
        other => panic!("unexpected event: {other:?}"),
    }
    assert!(
        rx.try_recv().is_err(),
        "no worktree event for a direct session"
    );
}

/// Decision 8: a spawn job's stale clone (taken before the spawn awaited) is
/// written back through `overwrite_preserving_explicit_name`, which keeps the
/// agent's name and source.
#[tokio::test]
async fn stale_spawn_write_back_keeps_the_agent_name() {
    let h = H::new(
        vec![worktree(
            "w1",
            Some("placeholder"),
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("placeholder"),
                Some(SessionNameSource::Auto),
            )],
        )],
        vec![],
    )
    .await;
    let stale = h.session("s1").await;

    h.handle.self_name("s1", "Agent title").await.unwrap();

    h.store
        .mutate_project("p1", move |p| {
            for w in &mut p.worktrees {
                for s in &mut w.sessions {
                    if s.id == "s1" {
                        s.overwrite_preserving_explicit_name(stale.clone());
                    }
                }
            }
            Ok(p.clone())
        })
        .await
        .unwrap();

    let s = h.session("s1").await;
    assert_eq!(s.name.as_deref(), Some("Agent title"));
    assert_eq!(s.name_source, Some(SessionNameSource::Agent));
}

/// Regression: a user rename after an agent self-name wins (sets `user`), and a
/// later self-name is refused rather than clobbering it.
#[tokio::test]
async fn user_rename_after_agent_name_wins() {
    let h = H::new(
        vec![worktree(
            "w1",
            Some("placeholder"),
            vec![agent(
                "s1",
                Some("w1"),
                true,
                Some("placeholder"),
                Some(SessionNameSource::Auto),
            )],
        )],
        vec![],
    )
    .await;

    h.handle.self_name("s1", "Agent title").await.unwrap();

    let routes = session_routes(h.store.clone(), h.broadcaster.clone());
    let renamed = routes.rename_session("s1", "User chosen").await.unwrap();
    assert_eq!(renamed.name.as_deref(), Some("User chosen"));

    let s = h.session("s1").await;
    assert_eq!(s.name.as_deref(), Some("User chosen"));
    assert_eq!(s.name_source, Some(SessionNameSource::User));

    let r = h.handle.self_name("s1", "Agent again").await.unwrap();
    assert!(!r.applied);
    assert_eq!(r.reason, Some(SelfNameSkip::UserNamed));
    assert_eq!(h.session("s1").await.name.as_deref(), Some("User chosen"));
}
