//! Permission journeys against `fakeAcpAgent.mjs`.

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_agents::acp_connection::AcpLaunchSpec;
use vst_agents::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use vst_agents::permissions::{BrokerOption, BrokerOptionKind, BrokerRequest, HandleResult};
use vst_agents::plugin::{
    AgentPlugin, AsyncResult, ComposePromptInput, ComposePromptResult, LaunchConfig,
    ListModelsResult, PermissionSwitch, PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_types::{
    AskSupport, Channel, NormalizedEvent, NormalizedEventKind, NormalizedEventProvider,
    PermissionAnswerChoice, PermissionChoice, ProjectRecord, ToolKind,
};

struct PermTestPlugin {
    prompt_timeout_ms: Option<u64>,
    stuck_turn_idle_ms: Option<u64>,
    extra_env: HashMap<String, String>,
}

impl PermTestPlugin {
    fn new(
        prompt_timeout_ms: Option<u64>,
        stuck_turn_idle_ms: Option<u64>,
        extra_env: HashMap<String, String>,
    ) -> Self {
        Self {
            prompt_timeout_ms,
            stuck_turn_idle_ms,
            extra_env,
        }
    }
}

impl AgentPlugin for PermTestPlugin {
    fn name(&self) -> &str {
        "perm-test"
    }
    fn default_model(&self) -> &str {
        ""
    }
    fn default_mode_icon(&self, _model: Option<&str>) -> &'static str {
        "test"
    }
    fn prompt_delivery(&self) -> PromptDelivery {
        PromptDelivery::Inline
    }
    fn get_launch_command(&self, _cfg: &LaunchConfig) -> Vec<String> {
        vec![]
    }
    fn get_environment(&self, _cfg: &LaunchConfig) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::new()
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
    fn list_models(&self) -> AsyncResult<ListModelsResult> {
        Box::pin(async { ListModelsResult::default() })
    }
    fn supports_json(&self) -> bool {
        true
    }
    fn supports_acp(&self) -> bool {
        true
    }
    fn supports_mid_turn_steering(&self) -> bool {
        true
    }
    fn ask_support(&self, channel: Channel) -> AskSupport {
        match channel {
            Channel::Json => AskSupport::Supported,
            Channel::Tmux | Channel::Pty => AskSupport::Unsupported {
                reason: "test tmux unsupported",
            },
        }
    }
    fn permission_switch(&self) -> PermissionSwitch {
        PermissionSwitch::ConfigOption {
            id: "mode",
            ask_values: &["default", "plan"],
            auto_value: None,
        }
    }
    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let prompt_timeout_ms = self.prompt_timeout_ms;
        let stuck_turn_idle_ms = self.stuck_turn_idle_ms;
        let extra_env = self.extra_env.clone();
        let mut env = extra_env;
        env.insert("FAKE_ACP_MODE".into(), "permission_cuj".into());
        let spec = AcpLaunchSpec {
            command: "node".into(),
            args: vec![PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/fakeAcpAgent.mjs")
                .to_string_lossy()
                .to_string()],
            cwd: ctx.cwd.clone(),
            env,
            initialize_timeout_ms: None,
            prompt_timeout_ms,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        };
        let params = RunTurnAcpParams {
            provider: NormalizedEventProvider::Claude,
            launch: vst_agents::AcpLaunch { spec, enrich: None },
            first_turn_session_init: None,
            build_prompt_blocks: Box::new(|_ctx, inp, _| {
                vec![ContentBlock::Text(TextContent::new(inp.message.clone()))]
            }),
            prompt_meta: None,
            emit_refusal_error: false,
            stuck_turn_idle_ms,
            stuck_turn_cancel_grace_ms: Some(500),
        };
        tokio::spawn(async move {
            run_turn_acp(tx, input, ctx, cancel, params).await;
        });
        rx
    }
}

fn project_with(session_id: &str) -> ProjectRecord {
    let mut p = common::make_project("p1");
    p.direct_sessions.push(common::make_session(session_id));
    p
}

async fn wait_until_pending(
    session: &vst_agents::json_agent_session::JsonAgentSession,
    count: usize,
) {
    let broker = session.permission_broker();
    for _ in 0..300 {
        if broker.snapshot().len() >= count {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {count} pending permission(s)");
}

async fn wait_settled(session: &vst_agents::json_agent_session::JsonAgentSession) {
    tokio::time::timeout(Duration::from_secs(5), session.settled())
        .await
        .expect("session settled");
}

fn transcript_texts(session: &vst_agents::json_agent_session::JsonAgentSession) -> Vec<String> {
    session
        .read_transcript()
        .into_iter()
        .filter(|e| e.kind == NormalizedEventKind::Text)
        .filter_map(|e| e.text)
        .collect()
}

/// Auto -> Ask on an already-connected session, AllowKind, queued message
/// while pending (not steered then), and second request + chat update while first is pending.
#[tokio::test]
async fn auto_to_ask_on_warm_connection_queues_and_streams() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let config_log = dir.path().join("config.log");
    let mut env = HashMap::new();
    env.insert(
        "CONFIG_LOG_FILE".into(),
        config_log.to_string_lossy().to_string(),
    );

    let store = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    store.add_project(project_with("s-t5")).await.unwrap();
    let plugin = Arc::new(PermTestPlugin::new(None, None, env));
    let session = common::seeded_session(&store, "s-t5", 0, plugin);

    // Turn 1 on Auto: auto-approves without a card.
    session.enqueue("turn1_auto".into(), vec![], None);
    wait_settled(&session).await;
    let texts = transcript_texts(&session);
    assert!(
        texts.iter().any(|t| t.contains("auto:allow_once")),
        "expected auto:allow_once, got {texts:?}"
    );
    assert!(!config_log.exists(), "Auto must not call set_config_option");

    // Switch to Ask in store; next turn reuses the warm connection and applies Ask.
    store
        .set_session_permission_choice("s-t5", PermissionChoice::Ask)
        .await
        .unwrap();

    session.enqueue("turn2_ask".into(), vec![], None);
    // Both tc-1 and tc-2 arrive while tc-1 is pending, plus chunk_while_pending.
    wait_until_pending(&session, 2).await;
    let texts_mid = transcript_texts(&session);
    assert!(
        texts_mid.iter().any(|t| t.contains("chunk_while_pending")),
        "chat update must arrive while first request is pending: {texts_mid:?}"
    );

    // Sending a message while pending must QUEUE (not steer), even though
    // steering is supported.
    let sub = session.submit("follow_up".into(), vec![], None).await;
    assert_eq!(
        sub.queue_position, 1,
        "message while pending must queue, not steer"
    );

    // Answer tc-1 with AllowKind: resolves tc-1 AND queued tc-2, and tc-3 runs
    // automatically without showing a card.
    let broker = session.permission_broker();
    let snap = broker.snapshot();
    assert_eq!(snap.len(), 2);
    broker
        .answer(&snap[0].id, PermissionAnswerChoice::AllowKind)
        .await
        .unwrap();

    wait_settled(&session).await;
    let final_texts = transcript_texts(&session);
    assert!(
        final_texts.iter().any(|t| t.contains("third:allow_once")),
        "expected third request to auto-allow after AllowKind: {final_texts:?}"
    );
    // Steered into turn 2 or run after it, whichever comes first.
    let delivered = session.read_transcript().into_iter().any(|e| {
        e.kind == NormalizedEventKind::User
            && e.text.as_deref() == Some("follow_up")
            && e.cancelled != Some(true)
    });
    assert!(delivered, "the queued follow-up must reach the agent");
    let config_raw = std::fs::read_to_string(&config_log).unwrap();
    assert!(
        config_raw.contains("\"configId\":\"mode\",\"value\":\"default\""),
        "expected set_config_option(mode, default) on warm connection, got {config_raw}"
    );

    session.reap_agent_if_idle(Duration::ZERO).await;
}

/// Held past both shortened timeouts survives, reaper skips pending with no
/// turn, Stop without id cancels, Stop with older turn id leaves card alone,
/// and $/cancel_request withdraws the card.
#[tokio::test]
async fn timers_reaper_stop_and_withdraw() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let mut env = HashMap::new();
    env.insert("AFTER_ANSWER_DELAY_MS".into(), "45".into());

    let store = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    store.add_project(project_with("s-t6")).await.unwrap();
    store
        .set_session_permission_choice("s-t6", PermissionChoice::Ask)
        .await
        .unwrap();

    // Shortened prompt_timeout_ms (80ms) and stuck_turn_idle_ms (80ms).
    let plugin = Arc::new(PermTestPlugin::new(Some(80), Some(80), env));
    let session = common::seeded_session(&store, "s-t6", 0, plugin);

    // 1. Hold request past both 80ms timeouts (200ms), answer it, and verify
    //    the turn survives past 240ms (45ms post-answer) because both clocks reset.
    session.enqueue("hold_past_timeouts".into(), vec![], None);
    wait_until_pending(&session, 1).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let broker = session.permission_broker();
    let req_id = broker.snapshot()[0].id.clone();
    broker
        .answer(&req_id, PermissionAnswerChoice::AllowOnce)
        .await
        .unwrap();
    wait_settled(&session).await;
    let texts = transcript_texts(&session);
    assert!(
        texts.iter().any(|t| t.contains("survived")),
        "turn must survive past both timeouts and post-answer poll: {texts:?}"
    );

    // 2. With no turn running: reaper skips pending, Stop(Some("wrong")) leaves
    //    card alone, Stop(None) cancels it.
    let HandleResult::Pending {
        request_id: oob_id,
        rx: oob_rx,
    } = broker
        .register(BrokerRequest {
            tool_call_id: "tc-oob".into(),
            kind: Some(ToolKind::Execute),
            title: "oob".into(),
            preview: None,
            options: vec![BrokerOption {
                option_id: "allow_once".into(),
                kind: BrokerOptionKind::AllowOnce,
            }],
        })
        .await
    else {
        panic!("expected pending");
    };
    assert!(
        !session.reap_agent_if_idle(Duration::ZERO).await,
        "reaper must skip session with pending request"
    );
    assert!(!session.stop_active_turn(Some("older-turn-id")));
    assert_eq!(broker.snapshot().len(), 1);
    assert_eq!(broker.snapshot()[0].id, oob_id);

    session.stop_active_turn(None);
    assert!(
        !broker.has_pending(),
        "Stop without turn id must cancel pending card"
    );
    let _ = oob_rx.await;

    // 3. Stop naming an older turn leaves the active turn's card alone; Stop
    //    naming the active turn cancels it.
    let turn_res = session.enqueue("hold_until_cancel".into(), vec![], None);
    wait_until_pending(&session, 1).await;
    assert!(!session.stop_active_turn(Some("stale-turn-id")));
    assert!(
        broker.has_pending(),
        "Stop with older turn id must leave card alone"
    );
    assert!(session.stop_active_turn(Some(&turn_res.turn_id)));
    assert!(
        !broker.has_pending(),
        "Stop with active turn id must cancel card"
    );
    wait_settled(&session).await;

    // 4. Withdrawn request ($/cancel_request) clears its card and turn finishes.
    session.enqueue("withdraw_request".into(), vec![], None);
    wait_until_pending(&session, 1).await;
    wait_settled(&session).await;
    assert!(
        !broker.has_pending(),
        "withdrawn request must clear its card"
    );

    session.reap_agent_if_idle(Duration::ZERO).await;
}
