//! Comments sent with Rich Chat turns, through the routes: a send marks them
//! `sending`, the persisted turn marks them `sent`, and every other way a queued
//! or scheduled message can end (cancel, edit, delete, reset, failed fire)
//! leaves them in exactly one place.
//!
//! Real `ReviewHandle` + real `JsonAgentSession` (mock plugin) + real store; the
//! two meet only through the `CommentSends` seam on the registry.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tempfile::{tempdir, TempDir};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;
use vst_agents::home::{with_home, HomeGuard};
use vst_agents::json_agent_session::{
    get_or_create_json_agent_session, read_transcript_from_data_dir, JsonAgentSession,
    JsonAgentSessionOptions,
};
use vst_agents::paths::Paths as AgentPaths;
use vst_agents::plugin::{
    AgentPlugin, ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult,
    PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_review::ReviewHandle;
use vst_routes::sessions::{ChatRouteError, SessionRoutes};
use vst_store::StoreHandle;
use vst_types::artifacts::ScopeKey;
use vst_types::rest::comment_threads::CreateCommentThreadBody;
use vst_types::rest::sessions::{
    ChatBody, CreateScheduledMessageBody, QueuedPolicy, ResetBody, ResubmitBody,
};
use vst_types::{
    Broadcaster, Channel, LifecycleState, NormalizedEvent, NormalizedEventKind,
    NormalizedEventProvider, ProjectRecord, SessionLifecycle, SessionNameSource, SessionRecord,
    SessionType,
};
use vst_types::{CommentSends, CommentThread, MessageState};
use vst_ws::state::attachment_registry::AttachmentRegistry;

// ── Fixtures ──────────────────────────────────────────────────────────────────

fn json_session(id: &str) -> SessionRecord {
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
        name: Some("Agent".into()),
        name_source: Some(SessionNameSource::Auto),
        tmux_name: format!("vst-{id}"),
        use_tmux: false,
        channel: Some(Channel::Json),
        lifecycle: SessionLifecycle {
            state: LifecycleState::Idle,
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
        direct_sessions: vec![json_session("s1")],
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
    _home_dir: TempDir,
    _guard: HomeGuard,
    _db_dir: TempDir,
    store: StoreHandle,
    broadcaster: Broadcaster,
    review: ReviewHandle,
    routes: SessionRoutes,
    scope: ScopeKey,
    agent: JsonAgentSession,
    messages: Arc<Mutex<Vec<String>>>,
}

fn write_modes(home: &std::path::Path) {
    let modes_dir = home.join(".vibe-station");
    std::fs::create_dir_all(&modes_dir).unwrap();
    let modes = serde_json::json!([{
        "id": "my-mode", "name": "My Mode", "cli": "claude", "context": "",
        "createdAt": "2026-01-01T00:00:00.000Z", "model": null
    }]);
    std::fs::write(modes_dir.join("modes.json"), modes.to_string()).unwrap();
}

fn agent_for(
    env_store: &StoreHandle,
    routes: &SessionRoutes,
    session_id: &str,
    plugin: Arc<dyn AgentPlugin>,
) -> JsonAgentSession {
    get_or_create_json_agent_session(
        &routes.json_registry,
        JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(project()),
            worktree: None,
            session: json_session(session_id),
            plugin,
            daemon_port: 0,
            cli: NormalizedEventProvider::Claude,
            model: None,
            mode_id: Some("my-mode".into()),
            mode_name: Some("My Mode".into()),
            store_handle: env_store.clone(),
            broadcaster: Broadcaster(broadcast::channel(64).0),
        },
    )
    .unwrap()
}

impl Env {
    async fn new(block: bool) -> Self {
        let home_dir = tempdir().unwrap();
        write_modes(home_dir.path());
        let guard = with_home(home_dir.path().to_path_buf());
        let db_dir = tempdir().unwrap();
        let store = StoreHandle::open(db_dir.path().join("vibe-station.db")).unwrap();
        store.add_project(project()).await.unwrap();
        let broadcaster = Broadcaster::new(256);
        let artifacts = vst_artifacts::ArtifactsHandle::new(
            store.clone(),
            broadcaster.clone(),
            Arc::new(vst_artifacts::StoreResolver::new(
                store.clone(),
                home_dir.path().join(".vibe-station"),
            )),
        );
        let review = ReviewHandle::new(store.clone(), broadcaster.clone(), artifacts);
        let routes = SessionRoutes {
            store: store.clone(),
            broadcaster: broadcaster.clone(),
            json_registry: Arc::new(vst_agents::json_agent_registry::JsonAgentRegistry::new()),
            live: Default::default(),
            tmux: vst_proc::test_support::isolated_tmux(),
            daemon_port: 3999,
            json_unsupported: Arc::new(|_| None),
            attachment_registry: AttachmentRegistry::new(),
            model_catalog: Default::default(),
            handoff_timeout: Duration::from_secs(120),
            reset_cancels: Default::default(),
            terminal_delivery: vst_routes::terminal_delivery::build_terminal_delivery(
                store.clone(),
                broadcaster.clone(),
                Arc::new(vst_proc::test_support::isolated_tmux()),
                None,
            ),

            accounts: None,
        };
        // The daemon's wiring (`build_state`): the owner behind the seam.
        routes
            .json_registry
            .set_comment_sends(Arc::new(review.clone()));
        let messages = Arc::new(Mutex::new(Vec::new()));
        let agent = agent_for(
            &store,
            &routes,
            "s1",
            Arc::new(RecPlugin {
                messages: messages.clone(),
                block,
                cancelled: Arc::new(AtomicBool::new(false)),
            }),
        );
        Env {
            _home_dir: home_dir,
            _guard: guard,
            _db_dir: db_dir,
            store,
            broadcaster,
            review,
            routes,
            scope: ScopeKey::project("p1"),
            agent,
            messages,
        }
    }

    /// Start one running (never-ending) turn so later sends stay queued.
    async fn park_active(&self) {
        self.agent.enqueue("active".into(), vec![], None, None);
        wait_until("active turn starts", || {
            self.agent.get_meta().active_turn_id.is_some()
        })
        .await;
    }

    /// A draft comment `id` on line `line`, attached to `s1`.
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

    async fn thread(&self, id: &str) -> CommentThread {
        self.review.comment_thread(id).await.unwrap()
    }

    /// State and attached / receiving session of a thread's message.
    async fn state(&self, id: &str) -> (MessageState, Option<String>) {
        let m = self.thread(id).await.messages.remove(0);
        let session = match m.state {
            MessageState::Draft => m.attached_to,
            _ => m.sent_to,
        };
        (m.state, session)
    }

    /// Wait for a message to reach `want` (settles run off the caller's task).
    async fn wait_state(&self, id: &str, want: (MessageState, Option<&str>)) {
        let want = (want.0, want.1.map(str::to_string));
        for _ in 0..400 {
            if self.state(id).await == want {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{id} never {want:?}: {:?}", self.state(id).await);
    }

    async fn send(
        &self,
        session: &str,
        message: &str,
        ids: &[&str],
    ) -> Result<vst_types::rest::sessions::EnqueueChatResult, ChatRouteError> {
        self.routes
            .chat_session(
                session,
                ChatBody {
                    client_message_id: None,
                    message: message.into(),
                    attachment_ids: None,
                    queue: None,
                    mentions: None,
                    thread_ids: Some(ids.iter().map(|s| s.to_string()).collect()),
                    send_now: None,
                },
            )
            .await
    }

    async fn schedule(&self, ids: &[&str]) -> String {
        self.routes
            .schedule_create(
                "s1",
                CreateScheduledMessageBody {
                    message: "later".into(),
                    attachment_ids: vec![],
                    fire_at: "2099-01-01T00:00:00Z".into(),
                    thread_ids: ids.iter().map(|s| s.to_string()).collect(),
                },
            )
            .await
            .unwrap()
            .id
    }

    /// What the poller does with a due Rich Chat row.
    async fn fire(&self, row_id: &str) -> Result<(), String> {
        let row = self
            .store
            .claim_scheduled_message(row_id, "s1", "2099-01-01T00:00:01Z")
            .await
            .unwrap()
            .unwrap();
        let now = "2099-01-01T00:00:02Z";
        match vst_agents::json_agent_chat::deliver_scheduled_message(
            &row,
            0,
            &self.store,
            &self.broadcaster,
            &self.routes.json_registry,
        )
        .await
        {
            Ok(r) => {
                self.store
                    .mark_scheduled_message_sent(row_id, &r.turn_id, now)
                    .await
                    .unwrap();
                Ok(())
            }
            Err(reason) => {
                self.store
                    .mark_scheduled_message_failed(row_id, &reason, None, now)
                    .await
                    .unwrap();
                Err(reason)
            }
        }
    }
}

async fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    for _ in 0..400 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for: {what}");
}

const SENDING: (MessageState, Option<&str>) = (MessageState::Sending, Some("s1"));
const SENT: (MessageState, Option<&str>) = (MessageState::Sent, Some("s1"));
const ATTACHED: (MessageState, Option<&str>) = (MessageState::Draft, Some("s1"));
const DETACHED: (MessageState, Option<&str>) = (MessageState::Draft, None);

// ── Send ─────────────────────────────────────────────────────────────────────

/// The turn runs: the block reaches the agent, the user row carries the
/// comments and the message is `sent`, exactly once.
#[tokio::test]
async fn a_delivered_turn_carries_the_block_and_marks_the_comments_sent() {
    let env = Env::new(false).await;
    env.comment("c1", 7).await;
    let res = env.send("s1", "see these", &["c1"]).await.unwrap();

    env.wait_state("c1", SENT).await;
    wait_until("turn delivered", || {
        !env.messages.lock().unwrap().is_empty()
    })
    .await;
    let msg = env.messages.lock().unwrap()[0].clone();
    assert!(
        msg.starts_with("see these\n\nReview comments (1) · p1\n"),
        "{msg}"
    );
    assert!(msg.contains("text of c1"));

    let dir = AgentPaths::default().direct_session_data_dir("p1", "s1");
    let rows: Vec<_> = read_transcript_from_data_dir(&dir, "s1")
        .into_iter()
        .filter(|e| {
            e.kind == NormalizedEventKind::User
                && e.turn_id.as_deref() == Some(res.turn_id.as_str())
        })
        .collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].comments.as_ref().unwrap().items[0].thread_id, "c1");
    assert_eq!(rows[0].text.as_deref(), Some("see these"));
}

#[tokio::test]
async fn refused_sends_move_nothing() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.store
        .mutate_project("p1", |p| {
            p.direct_sessions.push({
                let mut s = json_session("t1");
                s.channel = Some(Channel::Tmux);
                s.use_tmux = true;
                s
            });
            Ok(p.clone())
        })
        .await
        .unwrap();
    let err = env.send("t1", "x", &["c1"]).await.unwrap_err();
    assert!(matches!(err, ChatRouteError::NotJson(_)), "{err:?}");
    assert_eq!(env.state("c1").await.0, MessageState::Draft);

    env.send("s1", "", &["c1"]).await.unwrap();
    let depth = env.agent.get_meta().queue_depth;
    let err = env.send("s1", "again", &["c1"]).await.unwrap_err();
    assert_eq!(err.code(), "comments_changed");
    assert_eq!(env.agent.get_meta().queue_depth, depth, "no second turn");
    env.agent.abort_and_drain();
}

#[tokio::test]
async fn a_send_to_an_exited_session_resumes_it_with_the_comments() {
    let env = Env::new(false).await;
    env.store
        .update_session_lifecycle(
            &vst_types::HomeId::Project("p1".into()),
            "s1",
            SessionLifecycle {
                state: LifecycleState::Exited,
                reason: None,
                last_transition_at: "2026-01-02T00:00:00.000Z".into(),
            },
        )
        .await
        .unwrap();
    env.comment("c1", 1).await;
    env.send("s1", "resume", &["c1"]).await.unwrap();
    wait_until("delivered", || !env.messages.lock().unwrap().is_empty()).await;
    assert!(env.messages.lock().unwrap()[0].contains("1) File: src/f.rs"));
    let lc = env.store.get_all_projects().await[0].direct_sessions[0]
        .lifecycle
        .state;
    assert_eq!(lc, LifecycleState::Working, "the session is marked working");
}

/// An immediate Terminal row must never be delivered as a chat turn.
#[tokio::test]
async fn a_rich_chat_fire_of_an_immediate_row_returns_the_drafts_and_queues_nothing() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.review
        .begin_send(vst_types::BeginSend {
            scope: env.scope.clone(),
            send_id: "imm1".into(),
            session_id: "s1".into(),
            thread_ids: vec!["c1".into()],
            max_bytes: 1 << 17,
        })
        .await
        .unwrap();
    let now = "2026-01-01T00:00:00Z";
    env.store
        .insert_terminal_send_row("imm1", "s1", "", None, Some("json"), true, now)
        .await
        .unwrap()
        .unwrap();
    let row = env
        .store
        .get_scheduled_message("imm1")
        .await
        .unwrap()
        .unwrap();
    let depth = env.agent.get_meta().queue_depth;
    let fired = vst_agents::json_agent_chat::deliver_scheduled_message(
        &row,
        0,
        &env.store,
        &env.broadcaster,
        &env.routes.json_registry,
    )
    .await;
    assert!(fired.is_err());
    env.wait_state("c1", ATTACHED).await;
    assert_eq!(env.agent.get_meta().queue_depth, depth);
    env.agent.abort_and_drain();
}

// ── Journey 3: queued while busy ─────────────────────────────────────────────

#[tokio::test]
async fn a_cancelled_queued_turn_leaves_the_drafts_attached() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.comment("c2", 2).await;
    let res = env.send("s1", "", &["c1", "c2"]).await.unwrap();
    assert_eq!(
        env.state("c1").await,
        (MessageState::Sending, Some("s1".into()))
    );
    let q = env.agent.get_meta().queued_turns;
    let q = q.iter().find(|t| t.turn_id == res.turn_id).expect("queued");
    assert_eq!(q.comments.as_ref().map(|c| c.items.len()), Some(2));

    env.routes
        .cancel_queued_turn("s1", &res.turn_id)
        .await
        .unwrap();
    env.wait_state("c1", ATTACHED).await;
    env.wait_state("c2", ATTACHED).await;
    env.agent.abort_and_drain();
}

#[tokio::test]
async fn editing_a_queued_turn_keeps_or_returns_its_comments() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.comment("c2", 2).await;
    let a = env.send("s1", "keep", &["c1"]).await.unwrap();
    let b = env.send("s1", "drop", &["c2"]).await.unwrap();

    let edit = env.routes.edit_queued_turn("s1", &a.turn_id).await.unwrap();
    assert_eq!(edit.comments.map(|c| c.items.len()), Some(1));
    // Empty text is allowed with comments, which stay on the turn by default.
    env.routes
        .resubmit_queued_turn(
            "s1",
            &a.turn_id,
            ResubmitBody {
                edited: true,
                message: Some(String::new()),
                attachment_ids: None,
                mentions: None,
                keep_comments: None,
            },
        )
        .await
        .unwrap();
    env.routes.edit_queued_turn("s1", &b.turn_id).await.unwrap();
    env.routes
        .resubmit_queued_turn(
            "s1",
            &b.turn_id,
            ResubmitBody {
                edited: true,
                message: Some("drop".into()),
                attachment_ids: None,
                mentions: None,
                keep_comments: Some(false),
            },
        )
        .await
        .unwrap();
    env.wait_state("c2", ATTACHED).await;
    env.wait_state("c1", SENDING).await;
    env.agent.abort_and_drain();
}

// ── Journey 4: scheduled ─────────────────────────────────────────────────────

#[tokio::test]
async fn a_cancelled_schedule_gives_the_drafts_back() {
    let env = Env::new(true).await;
    env.comment("c1", 1).await;
    let row = env.schedule(&["c1"]).await;
    env.wait_state("c1", SENDING).await;
    let meta = vst_agents::json_agent_chat::read_schedule_state(&env.store, "s1").await;
    assert_eq!(meta.sends[0].comment_count, Some(1));
    env.routes.schedule_cancel("s1", &row).await.unwrap();
    env.wait_state("c1", ATTACHED).await;
}

#[tokio::test]
async fn a_failed_fire_keeps_the_comments_and_retry_delivers_them() {
    let env = Env::new(false).await;
    env.comment("c1", 1).await;
    let row = env.schedule(&["c1"]).await;
    let flip = |channel: Channel| {
        let store = env.store.clone();
        async move {
            store
                .mutate_project("p1", move |p| {
                    p.direct_sessions[0].channel = Some(channel);
                    Ok(p.clone())
                })
                .await
                .unwrap();
        }
    };
    flip(Channel::Tmux).await;
    assert!(env.fire(&row).await.unwrap_err().contains("Rich Chat"));
    env.wait_state("c1", SENDING).await;

    flip(Channel::Json).await;
    env.routes.schedule_retry("s1", &row).await.unwrap();
    env.fire(&row).await.unwrap();
    env.wait_state("c1", SENT).await;
    wait_until("delivered", || !env.messages.lock().unwrap().is_empty()).await;
    let msg = env.messages.lock().unwrap()[0].clone();
    assert!(
        msg.starts_with("later\n\n") && msg.contains("text of c1"),
        "{msg}"
    );
}

#[tokio::test]
async fn a_fire_into_a_session_a_reset_archived_returns_the_drafts() {
    let env = Env::new(false).await;
    env.comment("c1", 1).await;
    let row = env.schedule(&["c1"]).await;
    env.store
        .mutate_project("p1", |p| {
            p.direct_sessions[0].archived_at = Some("2026-01-03T00:00:00.000Z".into());
            Ok(p.clone())
        })
        .await
        .unwrap();
    assert!(env.fire(&row).await.unwrap_err().contains("archived"));
    // Nothing can receive them there any more, so they come back detached.
    env.wait_state("c1", (MessageState::Draft, None)).await;
}

#[tokio::test]
async fn a_fire_whose_comments_are_gone_sends_nothing() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    let row = env.schedule(&["c1"]).await;
    env.review.cancel_send(&row).await.unwrap();
    let depth = env.agent.get_meta().queue_depth;
    let err = env.fire(&row).await.unwrap_err();
    assert!(err.contains("comments changed"), "{err}");
    assert_eq!(env.agent.get_meta().queue_depth, depth, "no bare message");
    let retried = env.routes.schedule_retry("s1", &row).await.unwrap_err();
    assert_eq!(retried.code(), "comments_changed");
    env.agent.abort_and_drain();
}

// ── Journey 8: the session goes away ─────────────────────────────────────────

#[tokio::test]
async fn deleting_the_session_detaches_drafts_and_returns_queued_ones() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.comment("c2", 2).await;
    env.send("s1", "", &["c1"]).await.unwrap();
    env.schedule(&["c2"]).await;
    env.comment("c3", 3).await;

    env.routes.delete_session("s1").await.unwrap();
    for id in ["c1", "c2", "c3"] {
        env.wait_state(id, DETACHED).await;
    }
}

/// `release()` can run the cancel sweep twice (and concurrently): the comments
/// of queued and being-edited turns come back once.
#[tokio::test]
async fn a_double_release_returns_each_comment_once() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.comment("c2", 2).await;
    env.send("s1", "", &["c1"]).await.unwrap();
    let held = env.send("s1", "", &["c2"]).await.unwrap();
    env.agent.begin_edit_queued_turn(&held.turn_id).unwrap();

    tokio::join!(env.agent.release(), env.agent.release());
    env.agent.release().await;
    for id in ["c1", "c2"] {
        env.wait_state(id, ATTACHED).await;
        assert_eq!(env.thread(id).await.messages.len(), 1);
    }
}

// ── Journey 7: reset ─────────────────────────────────────────────────────────

/// Reset with `Carry` to Rich Chat: the comments follow the carried message to
/// the new session and arrive once.
#[tokio::test]
async fn a_reset_carries_the_comments_to_the_new_session_once() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.comment("c2", 2).await;
    env.send("s1", "first", &["c1"]).await.unwrap();
    env.send("s1", "second", &["c2"]).await.unwrap();

    let res = env
        .routes
        .reset_session("s1", &ResetBody::default())
        .await
        .unwrap();
    let new = res.new_session_id.as_str();
    // The replacement agent must be registered before the detached spawn runs.
    let fresh_msgs = Arc::new(Mutex::new(Vec::new()));
    let fresh = agent_for(
        &env.store,
        &env.routes,
        new,
        Arc::new(RecPlugin {
            messages: fresh_msgs.clone(),
            block: true,
            cancelled: Arc::new(AtomicBool::new(false)),
        }),
    );
    // The first carried turn runs (blocking), the second waits in the queue.
    wait_until("carried turns arrive", || {
        fresh.get_meta().queued_turn_ids.len() == 1 && fresh.get_meta().active_turn_id.is_some()
    })
    .await;
    env.wait_state("c1", (MessageState::Sent, Some(new))).await;
    env.wait_state("c2", (MessageState::Sending, Some(new)))
        .await;
    // The turn is active before the plugin has its message.
    wait_until("the message arrives", || {
        !fresh_msgs.lock().unwrap().is_empty()
    })
    .await;
    let first = fresh_msgs.lock().unwrap()[0].clone();
    assert_eq!(first.matches("text of c1").count(), 1, "{first}");
    assert!(!first.contains("text of c2"), "{first}");
    fresh.release().await;
}

#[tokio::test]
async fn a_reset_that_drops_the_queue_returns_the_drafts() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.send("s1", "queued", &["c1"]).await.unwrap();

    env.routes
        .reset_session(
            "s1",
            &ResetBody {
                queued: Some(QueuedPolicy::Drop),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    for _ in 0..400 {
        if env.state("c1").await.0 == MessageState::Draft {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the dropped turn's comment never came back");
}

/// Terminal target: the block rides the launch prompt, and the launch outcome
/// marks the comments sent or gives them back.
#[tokio::test]
async fn a_terminal_carry_is_settled_by_the_launch_outcome() {
    let env = Env::new(true).await;
    env.park_active().await;
    for (i, id) in ["ok", "bad", "skip"].iter().enumerate() {
        env.comment(id, i as u32 + 1).await;
    }
    let mut sends = Vec::new();
    for id in ["ok", "bad", "skip"] {
        let turn = env.send("s1", "do {it}", &[id]).await.unwrap();
        let q = env.agent.get_meta().queued_turns;
        let q = q.into_iter().find(|t| t.turn_id == turn.turn_id).unwrap();
        sends.push(q.comments.unwrap());
    }
    let block = env.review.render_block(&env.scope, &sends[0]).await;
    let text = vst_routes::reset_carry::carried_message_with_block("do {it}", &block);
    assert!(
        text.starts_with("do {it}\n\nReview comments (1) · p1\n"),
        "{text}"
    );
    let empty = vst_routes::reset_carry::carried_message_with_block("", &block);
    assert!(empty.starts_with("Review comments (1)"), "{empty}");

    use vst_routes::reset_carry::{move_terminal_sends, settle_terminal_sends, Launch};
    let ids: Vec<String> = sends.iter().map(|c| c.send_id.clone()).collect();
    move_terminal_sends(&env.routes, &ids, "new-sess").await;
    env.wait_state("ok", (MessageState::Sending, Some("new-sess")))
        .await;
    for (send, outcome) in [
        (&ids[0], Ok(Launch::Delivered)),
        (&ids[1], Err("spawn failed".to_string())),
        (&ids[2], Ok(Launch::NotDelivered)),
    ] {
        settle_terminal_sends(
            &env.routes,
            std::slice::from_ref(send),
            "new-sess",
            &outcome,
        )
        .await;
    }
    env.wait_state("ok", (MessageState::Sent, Some("new-sess")))
        .await;
    for id in ["bad", "skip"] {
        assert_eq!(env.state(id).await.0, MessageState::Draft, "{id}");
    }
    env.agent.abort_and_drain();
}

/// A carried enqueue that fails gives the comments back (it is not just logged).
#[tokio::test]
async fn a_failed_carry_enqueue_returns_the_drafts() {
    let env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    let turn = env.send("s1", "carried", &["c1"]).await.unwrap();
    let q = env.agent.get_meta().queued_turns;
    let q = q.into_iter().find(|t| t.turn_id == turn.turn_id).unwrap();
    vst_routes::reset_carry::carry_to_json(
        &env.routes,
        "ghost-session",
        0,
        vec![("carried".into(), vec![], q.comments)],
    )
    .await;
    for _ in 0..400 {
        if env.state("c1").await.0 == MessageState::Draft {
            env.agent.abort_and_drain();
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the failed carry kept the comment");
}

// ── A failed reset gives the original turn its comments back ─────────────────

/// Plugin that ignores cancellation (the first turn blocks `run_turn` itself) so
/// stop-first times out.
struct StuckPlugin {
    gate: Arc<Mutex<Option<std::sync::mpsc::Receiver<()>>>>,
}

impl AgentPlugin for StuckPlugin {
    fn name(&self) -> &str {
        "stuck"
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
        _input: TurnInput,
        _ctx: TurnContext,
        _cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        if let Some(gate) = self.gate.lock().unwrap().take() {
            let _ = gate.recv();
        }
        let (_tx, rx) = mpsc::unbounded_channel();
        rx
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_reset_leaves_the_comments_on_the_original_turn() {
    let env = Env::new(true).await;
    // Replace the harness agent with one that cannot be stopped.
    env.routes.json_registry.remove("s1");
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    let stuck = agent_for(
        &env.store,
        &env.routes,
        "s1",
        Arc::new(StuckPlugin {
            gate: Arc::new(Mutex::new(Some(gate_rx))),
        }),
    );
    stuck.enqueue("active".into(), vec![], None, None);
    wait_until("active turn", || stuck.get_meta().active_turn_id.is_some()).await;
    env.comment("c1", 1).await;
    let t = env.send("s1", "queued", &["c1"]).await.unwrap();

    let err = env
        .routes
        .reset_session("s1", &ResetBody::default())
        .await
        .unwrap_err();
    assert!(
        matches!(err, vst_routes::sessions::ResetError::BusyTimeout(_)),
        "{err:?}"
    );
    let _ = gate_tx.send(());

    // The turn is back in the queue WITH its comments, still `sending`.
    let q = stuck.get_meta().queued_turns;
    let q = q
        .iter()
        .find(|x| x.turn_id == t.turn_id)
        .expect("turn restored");
    assert_eq!(q.comments.as_ref().map(|c| c.items.len()), Some(1));
    env.wait_state("c1", SENDING).await;
    stuck.release().await;
}

/// A reset whose archive step fails (a concurrent archive won) must give the
/// comments of the carried (withdrawn) turns back: nothing else will.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reset_that_fails_at_the_archive_step_returns_the_drafts() {
    let mut env = Env::new(true).await;
    env.park_active().await;
    env.comment("c1", 1).await;
    env.send("s1", "queued", &["c1"]).await.unwrap();
    env.wait_state("c1", SENDING).await;

    // An immediate Terminal row held `waiting` on this session: failing it (the
    // reset's `stop_for_reset`, just before the archive) notifies, and the
    // notifier archives the session, so the locked archive then finds it gone.
    env.store
        .insert_scheduled_message(
            "imm",
            "s1",
            "now",
            None,
            "2026-01-01T00:00:00Z",
            "2026-01-01T00:00:00Z",
            Some("tmux"),
            false,
            Some("immediate"),
        )
        .await
        .unwrap();
    env.store
        .claim_scheduled_message("imm", "s1", "2026-01-01T00:00:01Z")
        .await
        .unwrap()
        .unwrap();
    assert!(env
        .store
        .mark_scheduled_phase("imm", None, "waiting", "2026-01-01T00:00:02Z")
        .await
        .unwrap());
    let store = env.store.clone();
    let notify: vst_review::NotifyScheduled = Arc::new(move |_sid| {
        let store = store.clone();
        Box::pin(async move {
            let _ = store
                .mutate_project("p1", |p| {
                    for s in &mut p.direct_sessions {
                        if s.id == "s1" {
                            s.archived_at = Some("2026-01-01T00:00:03Z".into());
                        }
                    }
                    Ok(p.clone())
                })
                .await;
        })
    });
    env.routes.terminal_delivery = vst_review::TerminalDeliveryHandle::new(
        env.store.clone(),
        Arc::new(vst_proc::test_support::isolated_tmux()),
        vst_routes::terminal_delivery::target_resolver(env.store.clone()),
        notify,
        None,
    );

    let err = env
        .routes
        .reset_session("s1", &ResetBody::default())
        .await
        .unwrap_err();
    assert!(
        matches!(err, vst_routes::sessions::ResetError::Archived(_)),
        "{err:?}"
    );
    for _ in 0..400 {
        if env.state("c1").await.0 == MessageState::Draft {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the carried turn's comment never came back");
}
