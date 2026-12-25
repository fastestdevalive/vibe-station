//! Revert and Undo on a live session against the fake ACP agent: which harness
//! chat the next turn continues, and what it is sent.

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_agents::acp_transport::AcpTransport;
use vst_agents::chat_fork::{ForkError, ForkRequest, ForkSupport};
use vst_agents::json_agent_session::fork::{ForkOutcome, ForkTarget};
use vst_agents::json_agent_session::revert::RevertCommit;
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::plugin::{
    AgentPlugin, AsyncResult, ComposePromptInput, ComposePromptResult, LaunchConfig,
    ListModelsResult, PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_agents::AcpLaunch;
use vst_types::{
    Broadcaster, Channel, ChatIds, ForkInclude, NormalizedEvent, NormalizedEventKind,
    NormalizedEventProvider,
};

/// What the agent got for one turn.
#[derive(Clone, Debug)]
struct Sent {
    chat: String,
    message: String,
    first: bool,
}

#[derive(Clone)]
struct RevertPlugin {
    support: ForkSupport,
    /// The id the next native fork answers with.
    fork_id: Arc<Mutex<String>>,
    sent: Arc<Mutex<Vec<Sent>>>,
    /// One line per `session/new` and `session/load` of the agent.
    meta_log: std::path::PathBuf,
}

impl RevertPlugin {
    fn spec(&self) -> vst_agents::acp_connection::AcpLaunchSpec {
        let mut spec = common::fake_acp_spec();
        spec.env
            .insert("META_LOG_FILE".into(), self.meta_log.display().to_string());
        spec
    }
}

impl AgentPlugin for RevertPlugin {
    fn name(&self) -> &str {
        "revert"
    }
    fn default_model(&self) -> &str {
        ""
    }
    fn default_mode_icon(&self, _: Option<&str>) -> &'static str {
        "r"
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
            spec: self.spec(),
            enrich: None,
        })
    }
    fn fork_support(&self) -> ForkSupport {
        self.support
    }
    fn fork_chat(&self, _: ForkRequest) -> AsyncResult<Result<ChatIds, ForkError>> {
        let id = self.fork_id.lock().unwrap().clone();
        Box::pin(async move {
            Ok(ChatIds {
                acp_session_id: Some(id.clone()),
                agent_chat_id: Some(id),
            })
        })
    }
    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        _: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let (spec, sent) = (self.spec(), self.sent.clone());
        tokio::spawn(async move {
            let mut ev = NormalizedEvent::default();
            match (ctx.get_acp_connection)(spec, None).await {
                Ok(conn) => {
                    let turns = {
                        let mut sent = sent.lock().unwrap();
                        sent.push(Sent {
                            chat: conn.current_session_id().unwrap_or_default(),
                            message: input.message,
                            first: input.is_first_turn,
                        });
                        sent.len()
                    };
                    ev.kind = NormalizedEventKind::Text;
                    ev.text = Some("ok".into());
                    ev.native_message_id = Some(format!("m{turns}"));
                    let _ = tx.send(ev.clone());
                    ev.kind = NormalizedEventKind::Result;
                }
                Err(e) => {
                    ev.kind = NormalizedEventKind::Error;
                    ev.text = Some(e.to_string());
                }
            }
            let _ = tx.send(ev);
        });
        rx
    }
}

struct Harness {
    dir: tempfile::TempDir,
    _home: vst_agents::home::HomeGuard,
    plugin: RevertPlugin,
    session: JsonAgentSession,
}

impl Harness {
    fn new(support: ForkSupport) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = vst_agents::home::with_home(dir.path().to_path_buf());
        let plugin = RevertPlugin {
            support,
            fork_id: Arc::new(Mutex::new("forked-chat".into())),
            sent: Arc::default(),
            meta_log: dir.path().join("meta.log"),
        };
        let session = JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(common::make_project("p1")),
            worktree: None,
            session: common::make_session("s1"),
            plugin: Arc::new(plugin.clone()),
            daemon_port: 0,
            cli: NormalizedEventProvider::Claude,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle: vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap(),
            broadcaster: Broadcaster(tokio::sync::broadcast::channel(64).0),
        });
        Self {
            dir,
            _home: home,
            plugin,
            session,
        }
    }

    async fn settle(&self) {
        tokio::time::timeout(std::time::Duration::from_secs(20), self.session.settled())
            .await
            .expect("drain settles");
    }

    async fn send(&self, message: &str) -> Sent {
        self.session.enqueue(message.into(), vec![], None);
        self.settle().await;
        self.last_sent()
    }

    fn last_sent(&self) -> Sent {
        self.plugin.sent.lock().unwrap().last().unwrap().clone()
    }

    fn turn_of(&self, message: &str) -> String {
        self.session
            .read_transcript()
            .into_iter()
            .find(|e| e.text.as_deref() == Some(message))
            .and_then(|e| e.turn_id)
            .unwrap()
    }

    fn established(&self) -> Vec<String> {
        std::fs::read_to_string(self.dir.path().join("meta.log"))
            .unwrap_or_default()
            .lines()
            .map(|line| {
                let v: serde_json::Value = serde_json::from_str(line).unwrap();
                v["method"].as_str().unwrap().to_string()
            })
            .collect()
    }

    /// Revert to before `message`, in the order the route uses.
    async fn revert(&self, message: &str) -> ForkOutcome {
        let turn_id = self.turn_of(message);
        let target = ForkTarget {
            session_id: "s1".into(),
            data_dir: vst_agents::paths::Paths::default().direct_session_data_dir("p1", "s1"),
        };
        let _held = self.session.begin_history_change().await;
        let outcome = self
            .session
            .fork_chat_at(&turn_id, ForkInclude::Before, &target)
            .await
            .unwrap();
        self.session
            .commit_revert(RevertCommit {
                revert_id: "r1",
                turn_id: &turn_id,
                origin: outcome.origin.as_ref(),
                memory: outcome.memory,
                files_reverted: 0,
            })
            .await
            .unwrap();
        // This session has no store record, so the ids only move in memory.
        let _ = self.session.swap_chat_ids(&outcome.ids).await;
        outcome
    }
}

#[tokio::test]
async fn revert_moves_the_chat_to_the_fork_and_undo_moves_it_back() {
    let h = Harness::new(ForkSupport::AtTurn);
    let old = h.send("one").await.chat;
    h.send("two").await;

    h.revert("two").await;
    assert_eq!(h.send("three").await.chat, "forked-chat");
    assert!(h.session.chat_origin().is_none(), "cleared by the result");

    h.session.commit_undo("r1", None, None).await.unwrap();
    let _ = h
        .session
        .swap_chat_ids(&ChatIds {
            acp_session_id: Some(old.clone()),
            agent_chat_id: Some(old.clone()),
        })
        .await;
    assert_eq!(h.send("four").await.chat, old);
}

#[tokio::test]
async fn a_forked_chat_that_does_not_load_fails_the_turn() {
    let h = Harness::new(ForkSupport::AtTurn);
    h.send("one").await;
    h.send("two").await;
    *h.plugin.fork_id.lock().unwrap() = "fail-me".into();
    h.revert("two").await;
    let before = h.established();

    h.session.enqueue("three".into(), vec![], None);
    h.settle().await;

    let last = h.session.read_transcript().pop().unwrap();
    assert_eq!(last.kind, NormalizedEventKind::Error);
    assert!(last.text.unwrap().contains("could not be loaded"));
    assert_eq!(h.established(), before, "no session/new in its place");
    assert!(h.session.chat_origin().is_some_and(|o| o.must_load));
}

#[tokio::test]
async fn reverting_the_first_message_starts_a_new_chat() {
    let h = Harness::new(ForkSupport::AtTurn);
    h.send("one").await;

    h.revert("one").await;
    let sent = h.send("again").await;

    assert!(sent.first, "the system prompt goes out again");
    assert_eq!(h.established(), ["session/new", "session/new"]);
}

#[tokio::test]
async fn the_transcript_route_points_the_next_message_at_the_history_once() {
    let h = Harness::new(ForkSupport::None);
    h.send("one").await;
    h.send("two").await;

    let outcome = h.revert("two").await;
    let path = outcome.origin.unwrap().history_path.unwrap();
    assert!(std::fs::read_to_string(&path).unwrap().contains("one"));

    let sent = h.send("three").await;
    assert!(sent.first && sent.message.ends_with("Then answer the message above."));
    assert!(sent.message.contains(&path));
    assert_eq!(h.send("four").await.message, "four");
}

#[tokio::test]
async fn a_queued_notice_waits_for_the_history_change() {
    let h = Harness::new(ForkSupport::None);
    let held = h.session.begin_history_change().await;
    h.session
        .populate_notice_slot("child".into(), "Child".into());
    h.session.promote_notice_slot();
    assert!(h.session.is_settled(), "no drain while held");

    drop(held);
    assert!(!h.session.is_settled(), "the drop starts it");
    h.settle().await;
    assert!(h.last_sent().message.contains("Child"));
}

#[tokio::test]
async fn a_source_that_no_longer_loads_forks_by_transcript_but_is_not_reverted() {
    let h = Harness::new(ForkSupport::AtTurn);
    h.send("one").await;
    h.send("two").await;
    let turn_id = h.turn_of("two");
    let gone = ChatIds {
        acp_session_id: Some("fail-me".into()),
        agent_chat_id: Some("fail-me".into()),
    };
    let _ = h.session.swap_chat_ids(&gone).await;
    let target = |id: &str| ForkTarget {
        session_id: id.into(),
        data_dir: vst_agents::paths::Paths::default().direct_session_data_dir("p1", id),
    };
    let _held = h.session.begin_history_change().await;

    let fork = h
        .session
        .fork_chat_at(&turn_id, ForkInclude::Before, &target("s2"))
        .await
        .unwrap();
    assert_eq!(fork.memory, vst_types::ChatMemory::Approximate);
    assert!(fork.origin.unwrap().history_path.is_some());

    let rows = h.session.read_transcript().len();
    let revert = h
        .session
        .fork_chat_at(&turn_id, ForkInclude::Before, &target("s1"))
        .await;
    assert!(matches!(revert, Err(ForkError::Failed(_))));
    assert_eq!(h.session.read_transcript().len(), rows);
    assert_eq!(h.session.chat_ids(), gone);
}
