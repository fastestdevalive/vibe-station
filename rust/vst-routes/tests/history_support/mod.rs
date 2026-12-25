//! A Rich Chat session `s1` in a real git folder, driven by a test agent, for
//! the Fork and Revert route tests.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tempfile::{tempdir, TempDir};
use tokio::sync::{mpsc, Notify};
use tokio_util::sync::CancellationToken;
use vst_agents::chat_fork::{ForkError, ForkRequest, ForkSupport};
use vst_agents::home::{with_home, HomeGuard};
use vst_agents::json_agent_session::{
    get_or_create_json_agent_session, JsonAgentSession, JsonAgentSessionOptions,
};
use vst_agents::plugin::{
    AgentPlugin, AsyncResult, ComposePromptInput, ComposePromptResult, LaunchConfig,
    ListModelsResult, PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_agents::AcpLaunch;
use vst_routes::sessions::SessionRoutes;
use vst_store::StoreHandle;
use vst_types::rest::sessions::ChatBody;
use vst_types::{
    Broadcaster, Channel, ChatIds, LifecycleState, NormalizedEvent, NormalizedEventKind,
    NormalizedEventProvider, ProjectRecord, SessionLifecycle, SessionNameSource, SessionRecord,
    SessionType,
};
use vst_ws::state::attachment_registry::AttachmentRegistry;

/// A fork reports the first and waits for the second.
pub type ForkGate = (Arc<Notify>, Arc<Notify>);

/// A turn writes `<file>` when its message is `write <file> <content>`, lasts
/// until stopped when it is `block`, and
/// connects to the fake ACP agent so that it has a harness chat to fork.
#[derive(Clone, Default)]
pub struct TestPlugin {
    repo: PathBuf,
    /// The harness fork refuses.
    pub fork_fails: Arc<AtomicBool>,
    pub messages: Arc<Mutex<Vec<String>>>,
    /// Holds a fork open while set.
    pub fork_gate: Arc<Mutex<Option<ForkGate>>>,
    /// `(file, content)` the user writes while the harness forks.
    pub fork_writes: Arc<Mutex<Option<(String, String)>>>,
}

fn acp_spec() -> vst_agents::acp_connection::AcpLaunchSpec {
    let agents = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../vst-agents");
    vst_agents::acp_connection::AcpLaunchSpec {
        command: "node".to_string(),
        args: vec![agents
            .join("tests/fixtures/fakeAcpAgent.mjs")
            .display()
            .to_string()],
        cwd: agents,
        env: Default::default(),
        initialize_timeout_ms: None,
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    }
}

impl AgentPlugin for TestPlugin {
    fn name(&self) -> &str {
        "history-test"
    }
    fn default_model(&self) -> &str {
        ""
    }
    fn default_mode_icon(&self, _: Option<&str>) -> &'static str {
        "h"
    }
    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }
    fn get_launch_command(&self, _: &LaunchConfig) -> Vec<String> {
        vec![]
    }
    fn get_environment(&self, _: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::new()
    }
    fn get_ready_signal(&self) -> ReadySignal {
        ReadySignal {
            sentinel: None,
            fallback_ms: 0,
        }
    }
    fn compose_launch_prompt(&self, _: ComposePromptInput) -> ComposePromptResult {
        ComposePromptResult::default()
    }
    fn default_channel(&self) -> Channel {
        Channel::Json
    }
    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        Box::pin(async { ListModelsResult::default() })
    }
    fn supports_json(&self) -> bool {
        true
    }
    fn supports_acp(&self) -> bool {
        true
    }
    fn acp_launch(&self, _: &TurnContext) -> Option<AcpLaunch> {
        Some(AcpLaunch {
            spec: acp_spec(),
            enrich: None,
        })
    }
    fn fork_support(&self) -> ForkSupport {
        ForkSupport::AtTurn
    }
    fn fork_chat(&self, _: ForkRequest) -> AsyncResult<Result<ChatIds, ForkError>> {
        let fails = self.fork_fails.load(Ordering::SeqCst);
        let gate = self.fork_gate.lock().unwrap().clone();
        if let Some((file, content)) = self.fork_writes.lock().unwrap().take() {
            std::fs::write(self.repo.join(file), content).unwrap();
        }
        Box::pin(async move {
            if let Some((entered, release)) = gate {
                entered.notify_one();
                release.notified().await;
            }
            if fails {
                return Err(ForkError::Failed("refused".to_string()));
            }
            Ok(ChatIds {
                acp_session_id: Some("forked-chat".to_string()),
                agent_chat_id: Some("forked-chat".to_string()),
            })
        })
    }
    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let this = self.clone();
        tokio::spawn(async move {
            let mut ev = NormalizedEvent::default();
            if let Err(e) = (ctx.get_acp_connection)(acp_spec(), None).await {
                ev.kind = NormalizedEventKind::Error;
                ev.text = Some(e.to_string());
                let _ = tx.send(ev);
                return;
            }
            let turns = {
                let mut messages = this.messages.lock().unwrap();
                messages.push(input.message.clone());
                messages.len()
            };
            if input.message == "block" {
                cancel.cancelled().await;
            }
            if let Some((file, content)) = input
                .message
                .strip_prefix("write ")
                .and_then(|rest| rest.split_once(' '))
            {
                std::fs::write(this.repo.join(file), content).unwrap();
            }
            ev.kind = NormalizedEventKind::Text;
            ev.text = Some(format!("reply {turns}"));
            ev.native_message_id = Some(format!("m{turns}"));
            let _ = tx.send(ev.clone());
            ev.kind = NormalizedEventKind::Result;
            let _ = tx.send(ev);
        });
        rx
    }
}

pub fn session_record(id: &str) -> SessionRecord {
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

fn project(path: &std::path::Path) -> ProjectRecord {
    ProjectRecord {
        id: "p1".into(),
        absolute_path: path.display().to_string(),
        prefix: "vs".into(),
        is_git: true,
        default_branch: Some("main".into()),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        hidden: None,
        direct_sessions: vec![session_record("s1")],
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

pub struct Env {
    pub home: TempDir,
    _guard: HomeGuard,
    pub repo: TempDir,
    pub store: StoreHandle,
    pub routes: SessionRoutes,
    pub plugin: TestPlugin,
    pub agent: JsonAgentSession,
}

impl Env {
    pub async fn new() -> Self {
        Self::with_setup(|_, _| {}).await
    }

    /// `setup` installs what the registry must hold before the session exists.
    pub async fn with_setup(setup: impl FnOnce(&SessionRoutes, &std::path::Path)) -> Self {
        let home = tempdir().unwrap();
        let vst = home.path().join(".vibe-station");
        std::fs::create_dir_all(&vst).unwrap();
        let modes = serde_json::json!([{
            "id": "my-mode", "name": "My Mode", "cli": "claude", "context": "",
            "createdAt": "2026-01-01T00:00:00.000Z", "model": null
        }]);
        std::fs::write(vst.join("modes.json"), modes.to_string()).unwrap();
        let guard = with_home(home.path().to_path_buf());

        let repo = tempdir().unwrap();
        assert!(std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(repo.path())
            .status()
            .unwrap()
            .success());

        let store = StoreHandle::open(home.path().join("vibe-station.db")).unwrap();
        store.add_project(project(repo.path())).await.unwrap();
        let broadcaster = Broadcaster::new(256);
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
        setup(&routes, &vst);
        let plugin = TestPlugin {
            repo: repo.path().to_path_buf(),
            ..Default::default()
        };
        let agent = get_or_create_json_agent_session(
            &routes.json_registry,
            JsonAgentSessionOptions {
                home: vst_types::SessionHome::Project(project(repo.path())),
                worktree: None,
                session: session_record("s1"),
                plugin: Arc::new(plugin.clone()),
                daemon_port: 0,
                cli: NormalizedEventProvider::Claude,
                model: None,
                mode_id: Some("my-mode".into()),
                mode_name: Some("My Mode".into()),
                store_handle: store.clone(),
                broadcaster,
            },
        )
        .unwrap();
        Env {
            home,
            _guard: guard,
            repo,
            store,
            routes,
            plugin,
            agent,
        }
    }

    pub async fn settle(&self) {
        tokio::time::timeout(Duration::from_secs(30), self.agent.settled())
            .await
            .expect("drain settles");
    }

    /// Send as the user and wait for the turn to end.
    pub async fn send(&self, message: &str) {
        self.routes
            .chat_session("s1", chat_body(message))
            .await
            .unwrap();
        self.settle().await;
    }

    pub fn turn_of(&self, message: &str) -> String {
        self.agent
            .read_transcript()
            .into_iter()
            .find(|e| e.text.as_deref() == Some(message))
            .and_then(|e| e.turn_id)
            .unwrap()
    }

    /// The texts of the live user and agent rows.
    pub fn texts(&self) -> Vec<String> {
        texts(&self.agent.read_transcript())
    }
}

pub fn texts(rows: &[NormalizedEvent]) -> Vec<String> {
    rows.iter()
        .filter(|e| {
            matches!(
                e.kind,
                NormalizedEventKind::User | NormalizedEventKind::Text
            )
        })
        .filter_map(|e| e.text.clone())
        .collect()
}

pub fn chat_body(message: &str) -> ChatBody {
    ChatBody {
        message: message.into(),
        attachment_ids: None,
        queue: Some(true),
        mentions: None,
        thread_ids: None,
        send_now: None,
        client_message_id: None,
    }
}
