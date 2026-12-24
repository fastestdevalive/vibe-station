//! Draft promotion with comments: they ride the first turn of a started draft
//! (Rich Chat) or its launch prompt (Terminal), stay inside their scope, and are
//! drafts again when the start cannot deliver them.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tempfile::{tempdir, TempDir};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;
use vst_agents::home::{with_home, HomeGuard};
use vst_agents::json_agent_session::{
    get_or_create_json_agent_session, JsonAgentSession, JsonAgentSessionOptions,
};
use vst_agents::plugin::{
    AgentPlugin, ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult,
    PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_review::ReviewHandle;
use vst_routes::sessions::{SessionRoutes, StartError};
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::rest::comment_threads::CreateCommentThreadBody;
use vst_types::rest::sessions::StartDraftBody;
use vst_types::{
    Broadcaster, Channel, CommentError, DraftConfig, DraftEntryPoint, LifecycleState, MessageState,
    NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, ProjectRecord, SessionLifecycle,
    SessionNameSource, SessionRecord, SessionType, WorktreeChoice,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

fn draft(id: &str, channel: Channel) -> SessionRecord {
    SessionRecord {
        id: id.into(),
        worktree_id: None,
        home: vst_types::HomeId::Project("p1".into()),
        is_main: false,
        sort_order: 1.0,
        r#type: SessionType::Agent,
        mode_id: Some("my-mode".into()),
        mode_icon: None,
        account_id: None,
        name: Some("Draft".into()),
        name_source: Some(SessionNameSource::Auto),
        tmux_name: format!("vst-{id}"),
        use_tmux: channel == Channel::Tmux,
        channel: Some(channel),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Drafting,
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

fn project() -> ProjectRecord {
    ProjectRecord {
        id: "p1".into(),
        absolute_path: "/repos/p1".into(),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![
            draft("d1", Channel::Json),
            draft("d2", Channel::Tmux),
            draft("d3", Channel::Json),
        ],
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

/// Records every turn's message; with `block` a turn lasts until it is cancelled.
struct RecPlugin {
    messages: Arc<Mutex<Vec<String>>>,
    block: bool,
    cancelled: Arc<AtomicBool>,
}

impl AgentPlugin for RecPlugin {
    fn name(&self) -> &str {
        "rec"
    }
    fn default_model(&self) -> &str {
        "mock-model"
    }
    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "mock"
    }
    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }
    fn get_launch_command(&self, _cfg: &LaunchConfig) -> Vec<String> {
        vec![]
    }
    fn get_environment(&self, _cfg: &LaunchConfig) -> std::collections::BTreeMap<String, String> {
        Default::default()
    }
    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: None,
            fallback_ms: 0,
        }
    }
    fn compose_launch_prompt(&self, _input: ComposePromptInput) -> ComposePromptResult {
        ComposePromptResult::default()
    }
    fn default_channel(&self) -> Channel {
        Channel::Json
    }
    fn list_models(&self) -> vst_agents::plugin::AsyncResult<ListModelsResult> {
        Box::pin(async { ListModelsResult::default() })
    }
    fn supports_json(&self) -> bool {
        true
    }
    fn supports_acp(&self) -> bool {
        true
    }
    fn run_turn(
        &self,
        input: TurnInput,
        _ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        self.messages.lock().unwrap().push(input.message);
        let (tx, rx) = mpsc::unbounded_channel();
        let (block, flag) = (self.block, self.cancelled.clone());
        tokio::spawn(async move {
            if block {
                cancel.cancelled().await;
                flag.store(true, Ordering::SeqCst);
                return;
            }
            tokio::select! {
                _ = cancel.cancelled() => {}
                _ = tokio::time::sleep(Duration::from_millis(10)) => {
                    let mut ev = NormalizedEvent::default();
                    ev.kind = NormalizedEventKind::Result;
                    let _ = tx.send(ev);
                }
            }
        });
        rx
    }
}

struct Env {
    _home: TempDir,
    _guard: HomeGuard,
    _db: TempDir,
    store: StoreHandle,
    review: ReviewHandle,
    routes: SessionRoutes,
    scope: ScopeKey,
    messages: Arc<Mutex<Vec<String>>>,
    _agents: Vec<JsonAgentSession>,
}

async fn env() -> Env {
    let home = tempdir().unwrap();
    let dir = home.path().join(".vibe-station");
    std::fs::create_dir_all(&dir).unwrap();
    let modes = serde_json::json!([{
        "id": "my-mode", "name": "My Mode", "cli": "claude", "context": "",
        "createdAt": "2026-01-01T00:00:00.000Z", "model": null
    }]);
    std::fs::write(dir.join("modes.json"), modes.to_string()).unwrap();
    let guard = with_home(home.path().to_path_buf());
    let db = tempdir().unwrap();
    let store = StoreHandle::open(db.path().join("vibe-station.db")).unwrap();
    store.add_project(project()).await.unwrap();
    let bc = Broadcaster::new(256);
    let artifacts = vst_artifacts::ArtifactsHandle::new(
        store.clone(),
        bc.clone(),
        Arc::new(vst_artifacts::StoreResolver::new(
            store.clone(),
            dir.clone(),
        )),
    );
    let review = ReviewHandle::new(store.clone(), bc.clone(), artifacts);
    let routes = SessionRoutes {
        store: store.clone(),
        broadcaster: bc.clone(),
        json_registry: Arc::new(vst_agents::json_agent_registry::JsonAgentRegistry::new()),
        live: Default::default(),
        tmux: vst_proc::tmux::Tmux::with_socket(&format!("vst-start-test-{}", std::process::id())),
        daemon_port: 3999,
        json_unsupported: Arc::new(|_| None),
        attachment_registry: AttachmentRegistry::new(),
        model_catalog: Default::default(),
        handoff_timeout: Duration::from_secs(120),
        reset_cancels: Default::default(),
        terminal_delivery: vst_routes::terminal_delivery::build_terminal_delivery(
            store.clone(),
            bc.clone(),
            Arc::new(vst_proc::test_support::isolated_tmux()),
            None,
        ),

        accounts: None,
    };
    routes
        .json_registry
        .set_comment_sends(Arc::new(review.clone()));
    let messages = Arc::new(Mutex::new(Vec::new()));
    let mut agents = Vec::new();
    for id in ["d1", "d3"] {
        agents.push(
            get_or_create_json_agent_session(
                &routes.json_registry,
                JsonAgentSessionOptions {
                    home: vst_types::SessionHome::Project(project()),
                    worktree: None,
                    session: draft(id, Channel::Json),
                    plugin: Arc::new(RecPlugin {
                        messages: messages.clone(),
                        block: false,
                        cancelled: Arc::new(AtomicBool::new(false)),
                    }),
                    daemon_port: 0,
                    cli: NormalizedEventProvider::Claude,
                    model: None,
                    mode_id: Some("my-mode".into()),
                    mode_name: Some("My Mode".into()),
                    store_handle: store.clone(),
                    broadcaster: Broadcaster(broadcast::channel(64).0),
                },
            )
            .unwrap(),
        );
    }
    Env {
        _home: home,
        _guard: guard,
        _db: db,
        store,
        review,
        routes,
        scope: ScopeKey::project("p1"),
        messages,
        _agents: agents,
    }
}

impl Env {
    async fn comment(&self, id: &str, line: u32) {
        self.review
            .create_comment_thread(
                &self.scope,
                CreateCommentThreadBody {
                    id: id.into(),
                    target: serde_json::from_value(serde_json::json!({
                        "kind": "text", "surface": "file", "path": "src/f.rs",
                        "pathKind": "repo", "lines": {"start": line, "end": line},
                        "quote": format!("quote of {id}"), "prefix": "", "suffix": "",
                        "occurrence": 0
                    }))
                    .unwrap(),
                    text: format!("text of {id}"),
                    picture_id: None,
                    opened_by: None,
                    attach: true,
                    number: None,
                },
            )
            .await
            .unwrap();
    }

    async fn state(&self, id: &str) -> MessageState {
        self.review.comment_thread(id).await.unwrap().messages[0].state
    }

    async fn wait_state(&self, id: &str, want: MessageState) {
        for _ in 0..500 {
            if self.state(id).await == want {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{id} never became {want:?}");
    }

    async fn wait(&self, what: &str, mut cond: impl FnMut(&Env) -> bool) {
        for _ in 0..500 {
            if cond(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for: {what}");
    }
}

fn config(channel: Channel, mode: &str, entry: DraftEntryPoint) -> DraftConfig {
    DraftConfig {
        entry_point: entry,
        vibe_id: None,
        account_id: None,
        mode_id: Some(mode.into()),
        cli: None,
        dir: None,
        model: None,
        channel: Some(channel),
        channel_explicit: Some(true),
        worktree_choice: None,
        existing_worktree_id: None,
        branch: None,
        base_branch: None,
        use_tmux: None,
        use_worktree: Some(false),
        permission_choice: None,
        space_id: None,
    }
}

fn start_body(prompt: &str, ids: &[&str], cfg: DraftConfig) -> StartDraftBody {
    StartDraftBody {
        draft_prompt: prompt.into(),
        draft_config: cfg,
        skip_auto_turn: None,
        thread_ids: Some(ids.iter().map(|s| s.to_string()).collect()),
    }
}

#[tokio::test]
async fn a_rich_chat_draft_starts_with_comments_only_and_the_block_is_its_first_turn() {
    let env = env().await;
    env.comment("c1", 1).await;
    env.comment("c2", 2).await;
    env.routes
        .start_session(
            "d1",
            &start_body(
                "",
                &["c1", "c2"],
                config(Channel::Json, "my-mode", DraftEntryPoint::Direct),
            ),
        )
        .await
        .unwrap();
    env.wait("first turn runs", |e| {
        !e.messages.lock().unwrap().is_empty()
    })
    .await;
    let first = env.messages.lock().unwrap()[0].clone();
    assert!(first.starts_with("Review comments (2) · p1"), "{first}");
    for id in ["c1", "c2"] {
        env.wait_state(id, MessageState::Sent).await;
    }
}

#[tokio::test]
async fn a_new_worktree_start_is_409_scope_changed_and_touches_nothing() {
    let env = env().await;
    env.comment("c1", 1).await;
    let mut cfg = config(Channel::Json, "my-mode", DraftEntryPoint::Worktree);
    cfg.worktree_choice = Some(WorktreeChoice::New);
    cfg.branch = Some("feat/x".into());
    let err = env
        .routes
        .start_session("d3", &start_body("go", &["c1"], cfg))
        .await
        .unwrap_err();
    assert!(matches!(err, StartError::ScopeChanged(_)), "{err:?}");
    assert_eq!(env.state("c1").await, MessageState::Draft);
}

#[tokio::test]
async fn a_start_refuses_stale_ids_and_a_skipped_first_turn() {
    let env = env().await;
    env.comment("c1", 1).await;
    let err = env
        .routes
        .start_session(
            "d3",
            &start_body(
                "go",
                &["c1", "ghost"],
                config(Channel::Json, "my-mode", DraftEntryPoint::Direct),
            ),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(
            err,
            StartError::Comment(CommentError::Changed { remaining: 1 })
        ),
        "{err:?}"
    );
    assert_eq!(env.state("c1").await, MessageState::Draft, "nothing moved");

    let mut body = start_body(
        "go",
        &["c1"],
        config(Channel::Json, "my-mode", DraftEntryPoint::Direct),
    );
    body.skip_auto_turn = Some(true);
    let err = env.routes.start_session("d3", &body).await.unwrap_err();
    assert!(matches!(err, StartError::Validation(_)), "{err:?}");
    assert_eq!(env.state("c1").await, MessageState::Draft);
}

#[tokio::test]
async fn a_terminal_start_whose_launch_fails_returns_the_drafts() {
    let env = env().await;
    env.comment("c1", 1).await;
    // The mode does not exist, so the launch fails after the comments are `sending`.
    env.routes
        .start_session(
            "d2",
            &start_body(
                "",
                &["c1"],
                config(Channel::Tmux, "ghost-mode", DraftEntryPoint::Direct),
            ),
        )
        .await
        .unwrap();
    env.wait_state("c1", MessageState::Draft).await;
}

#[tokio::test]
async fn a_refused_start_leaves_no_folder_behind() {
    let env = env().await;
    env.comment("c1", 1).await;
    let root = tempdir().unwrap();
    let path = root.path().display().to_string();
    env.store
        .mutate_project("p1", move |p| {
            p.absolute_path = path.clone();
            Ok(p.clone())
        })
        .await
        .unwrap();
    let mut cfg = config(Channel::Json, "my-mode", DraftEntryPoint::Direct);
    cfg.dir = Some("new/dir".into());

    let err = env
        .routes
        .start_session("d3", &start_body("go", &["ghost"], cfg))
        .await
        .unwrap_err();

    assert!(matches!(err, StartError::Comment(_)), "{err:?}");
    assert!(!root.path().join("new").exists());
}
