//! The turn hooks of a `JsonAgentSession` against a fake `TurnCheckpoints`:
//! when a turn is snapshotted, what it is told, and `SessionMeta.revert`.

mod common;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::plugin::{
    AgentPlugin, AsyncResult, ComposePromptInput, ComposePromptResult, LaunchConfig,
    ListModelsResult, PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_types::artifacts::FileEffect;
use vst_types::{
    AcpToolKind, Broadcaster, Channel, CheckpointOff, CheckpointScope, NormalizedEvent,
    NormalizedEventKind, NormalizedEventProvider, RevertOffReason, ToolDiff, ToolStatus,
    TurnCheckpoints,
};

type Log = Arc<Mutex<Vec<String>>>;

#[derive(Default)]
struct FakeCheckpoints {
    log: Log,
    /// Turn numbers (1-based) whose snapshot is refused.
    off: HashSet<usize>,
    /// Turn numbers that leave no row, as a turn imported from a Terminal does.
    missing: HashSet<usize>,
    begun: Mutex<Vec<String>>,
    finished: Mutex<Vec<(String, Option<CheckpointOff>)>>,
    recorded_bytes: Mutex<usize>,
}

impl TurnCheckpoints for FakeCheckpoints {
    fn begin(&self, _: CheckpointScope, _: String, turn: String) -> vst_types::AsyncResult<()> {
        self.log.lock().unwrap().push(format!("begin {turn}"));
        self.begun.lock().unwrap().push(turn);
        Box::pin(async {})
    }

    fn record(&self, _: &str, turn: &str, _: &Path, effects: &[FileEffect], diffs: &[ToolDiff]) {
        let line = format!("record {turn} {}", effects.len());
        self.log.lock().unwrap().push(line);
        *self.recorded_bytes.lock().unwrap() +=
            diffs.iter().map(|d| d.new_text.len()).sum::<usize>();
    }

    fn finish(&self, _: String, turn: String) -> vst_types::AsyncResult<()> {
        self.log.lock().unwrap().push(format!("finish {turn}"));
        let number = 1 + self
            .begun
            .lock()
            .unwrap()
            .iter()
            .position(|t| *t == turn)
            .unwrap();
        if !self.missing.contains(&number) {
            let off = self
                .off
                .contains(&number)
                .then_some(CheckpointOff::TimedOut);
            self.finished.lock().unwrap().insert(0, (turn, off));
        }
        Box::pin(async {})
    }

    fn turns(&self, _: String) -> vst_types::AsyncResult<Vec<(String, Option<CheckpointOff>)>> {
        let turns = self.finished.lock().unwrap().clone();
        Box::pin(async move { turns })
    }
}

/// The message says what the turn does: `hang` until Stop, `fail`, `edit <n>`
/// (one edit of n bytes), else succeed.
struct ScriptedPlugin {
    log: Log,
    started: mpsc::UnboundedSender<()>,
}

impl AgentPlugin for ScriptedPlugin {
    fn name(&self) -> &str {
        "scripted"
    }
    fn default_model(&self) -> &str {
        "m"
    }
    fn default_mode_icon(&self, _: Option<&str>) -> &'static str {
        "m"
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
    fn run_turn(
        &self,
        input: TurnInput,
        _: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        self.log.lock().unwrap().push("prompt".into());
        let (tx, rx) = mpsc::unbounded_channel();
        let send = |kind, edit: Option<usize>| {
            let mut ev = NormalizedEvent::default();
            ev.kind = kind;
            if let Some(bytes) = edit {
                ev.tool_id = Some("tool-1".into());
                ev.tool_kind = Some(AcpToolKind::Edit);
                ev.tool_status = Some(ToolStatus::Completed);
                ev.tool_diffs = Some(vec![ToolDiff {
                    path: "a.txt".into(),
                    old_text: None,
                    new_text: "x".repeat(bytes),
                    old_start: None,
                    new_start: None,
                }]);
            }
            let _ = tx.send(ev);
        };
        let message = input.message;
        if message == "hang" {
            let _ = self.started.send(());
            tokio::spawn(async move {
                cancel.cancelled().await;
                drop(tx);
            });
            return rx;
        }
        if message == "fail" {
            send(NormalizedEventKind::Error, None);
            return rx;
        }
        if let Some(bytes) = message.strip_prefix("edit ") {
            send(NormalizedEventKind::ToolUse, bytes.parse().ok());
        }
        send(NormalizedEventKind::Result, None);
        rx
    }
}

struct Harness {
    _dir: tempfile::TempDir,
    _home: vst_agents::home::HomeGuard,
    session: JsonAgentSession,
    port: Arc<FakeCheckpoints>,
    started: mpsc::UnboundedReceiver<()>,
}

fn harness(port: FakeCheckpoints) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = vst_agents::home::with_home(dir.path().to_path_buf());
    let (started_tx, started) = mpsc::unbounded_channel();
    let port = Arc::new(port);
    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session: common::make_session("s1"),
        plugin: Arc::new(ScriptedPlugin {
            log: port.log.clone(),
            started: started_tx,
        }),
        daemon_port: 0,
        cli: NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle: vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap(),
        broadcaster: Broadcaster(tokio::sync::broadcast::channel(64).0),
    });
    session.attach_turn_checkpoints(port.clone());
    Harness {
        _dir: dir,
        _home: home,
        session,
        port,
        started,
    }
}

impl Harness {
    async fn turn(&self, message: &str) -> String {
        let turn = self.session.enqueue(message.into(), vec![], None).turn_id;
        self.session.settled().await;
        turn
    }

    /// The `logSeq` of each turn's user row.
    fn seqs(&self) -> HashMap<String, i64> {
        self.session
            .read_transcript()
            .into_iter()
            .filter(|ev| ev.kind == NormalizedEventKind::User)
            .filter_map(|ev| Some((ev.turn_id?, ev.log_seq?)))
            .collect()
    }
}

#[tokio::test]
async fn a_turn_is_bracketed_however_it_ends() {
    let mut h = harness(FakeCheckpoints::default());
    let ok = h.turn("edit 3").await;
    let failed = h.turn("fail").await;
    let stopped = h.session.enqueue("hang".into(), vec![], None).turn_id;
    h.started.recv().await.unwrap();
    assert!(h.session.stop_active_turn(None));
    h.session.settled().await;

    let log = h.port.log.lock().unwrap().clone();
    let expected = [
        format!("begin {ok}"),
        "prompt".into(),
        format!("record {ok} 1"),
        format!("finish {ok}"),
        format!("begin {failed}"),
        "prompt".into(),
        format!("finish {failed}"),
        format!("begin {stopped}"),
        "prompt".into(),
        format!("finish {stopped}"),
    ];
    assert_eq!(log, expected);
}

#[tokio::test]
async fn revert_reaches_back_to_the_first_gap() {
    for (port, reason) in [
        (
            FakeCheckpoints {
                off: HashSet::from([2]),
                ..Default::default()
            },
            RevertOffReason::TimedOut,
        ),
        (
            FakeCheckpoints {
                missing: HashSet::from([2]),
                ..Default::default()
            },
            RevertOffReason::OlderChat,
        ),
    ] {
        let h = harness(port);
        h.turn("one").await;
        h.turn("two").await;
        let third = h.turn("three").await;

        let revert = h.session.get_meta().revert.unwrap();
        assert_eq!(revert.from_seq, h.seqs().get(&third).copied());
        assert_eq!(revert.off_reason, Some(reason));
    }
}

#[tokio::test]
async fn diffs_reach_the_checkpoint_before_the_size_cap() {
    let h = harness(FakeCheckpoints::default());
    h.turn("edit 30720").await;

    assert_eq!(*h.port.recorded_bytes.lock().unwrap(), 30720);
    let stored: usize = h
        .session
        .read_transcript()
        .iter()
        .flat_map(|ev| ev.tool_diffs.iter().flatten())
        .map(|d| d.new_text.len())
        .sum();
    assert!(stored < 100, "the stored row stays capped, got {stored}");
}
