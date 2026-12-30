use std::collections::VecDeque;

use vst_agents::json_agent_session::{read_transcript_from_data_dir, JsonAgentSession, QueuedTurn};
use vst_agents::paths::Paths;

fn make_turn(id: &str, order: u64) -> QueuedTurn {
    QueuedTurn {
        client_message_id: None,
        turn_id: id.to_string(),
        enqueue_order: order,
        raw_message: format!("msg-{id}"),
        attachments: vec![],
        silent: false,
        mentions: vec![],
        comments: None,
        no_steer: false,
    }
}

#[test]
fn insert_position_empty_ahead_ids_yields_zero() {
    let queue: VecDeque<QueuedTurn> = [make_turn("a", 1), make_turn("b", 2)].into_iter().collect();
    let pos = JsonAgentSession::insert_position_after_ahead_ids(&queue, &[]);
    assert_eq!(pos, 0);
}

#[test]
fn insert_position_all_ahead_yields_end() {
    let queue: VecDeque<QueuedTurn> = [make_turn("a", 1), make_turn("b", 2)].into_iter().collect();
    let pos = JsonAgentSession::insert_position_after_ahead_ids(
        &queue,
        &["a".to_string(), "b".to_string()],
    );
    assert_eq!(pos, 2);
}

#[test]
fn insert_position_partial_ahead_yields_after_last() {
    let queue: VecDeque<QueuedTurn> = [make_turn("a", 1), make_turn("b", 2), make_turn("c", 3)]
        .into_iter()
        .collect();
    // Only "b" was ahead → insert after position 1 (index 2)
    let pos = JsonAgentSession::insert_position_after_ahead_ids(&queue, &["b".to_string()]);
    assert_eq!(pos, 2);
}

#[test]
fn insert_position_stale_ahead_id_ignored() {
    // ahead_ids refers to a turn no longer in the queue → inserts at head
    let queue: VecDeque<QueuedTurn> = [make_turn("c", 3)].into_iter().collect();
    let pos = JsonAgentSession::insert_position_after_ahead_ids(&queue, &["gone".to_string()]);
    assert_eq!(pos, 0);
}

mod common;
#[path = "common/fake_sends.rs"]
mod fake_sends;

use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vst_agents::json_agent_session::JsonAgentSessionOptions;
use vst_agents::plugin::{
    AgentPlugin, ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult,
    PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_types::{Channel, NormalizedEvent, NormalizedEventKind, TurnState};

struct MockTurnPlugin;

impl AgentPlugin for MockTurnPlugin {
    fn name(&self) -> &str {
        "mock"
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
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            tokio::select! {
                _ = cancel.cancelled() => {}
                _ = tokio::time::sleep(std::time::Duration::from_millis(50)) => {
                    let mut ev = NormalizedEvent::default();
                    ev.kind = NormalizedEventKind::Result;
                    let _ = tx.send(ev);
                }
            }
        });
        rx
    }
}

/// A live `MockTurnPlugin` session rooted in a temp home. Returns the temp
/// home guard (kept alive for the test's duration) plus the session.
fn make_mock_session() -> (
    tempfile::TempDir,
    vst_agents::home::HomeGuard,
    JsonAgentSession,
) {
    let dir = tempfile::tempdir().unwrap();
    let home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let (tx, _rx) = tokio::sync::broadcast::channel(64);

    let session_rec = common::make_session("s1");
    let project_rec = common::make_project("p1");

    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(project_rec),
        worktree: None,
        session: session_rec,
        plugin: Arc::new(MockTurnPlugin),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: vst_types::Broadcaster(tx),
    });
    (dir, home, session)
}

#[tokio::test]
async fn test_stop_active_turn_then_enqueue_runs_turn_and_sets_log_seq() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let (tx, _rx) = tokio::sync::broadcast::channel(64);

    let session_rec = common::make_session("s1");
    let project_rec = common::make_project("p1");

    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(project_rec),
        worktree: None,
        session: session_rec,
        plugin: Arc::new(MockTurnPlugin),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: vst_types::Broadcaster(tx),
    });

    let emitted_events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let ee = Arc::clone(&emitted_events);
    session.stream().on_message(Box::new(move |ev| {
        ee.lock().unwrap().push(ev.clone());
    }));

    // 1. Enqueue turn 1
    let res1 = session.enqueue("Turn 1".into(), vec![], None);
    assert_eq!(res1.queue_position, 0);

    // Wait until turn 1 is active
    tokio::time::sleep(std::time::Duration::from_millis(15)).await;

    // 2. Stop turn 1
    let stopped = session.stop_active_turn(None);
    assert!(stopped);

    // 3. Immediately enqueue turn 2
    let res2 = session.enqueue("Turn 2".into(), vec![], None);

    // 4. Wait for session to settle
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            session.settled().await;
            let meta = session.get_meta();
            if meta.queue_depth == 0
                && meta.turn_state != TurnState::Thinking
                && meta.turn_state != TurnState::Responding
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;

    let meta = session.get_meta();
    assert_eq!(meta.queue_depth, 0, "Queue must be drained");
    assert_eq!(meta.turn_state, TurnState::Idle);

    // 5. Verify turn 2's user event was persisted with log_seq
    let events = emitted_events.lock().unwrap().clone();
    let turn2_user_ev = events.iter().find(|e| {
        e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&res2.turn_id)
    });
    assert!(turn2_user_ev.is_some(), "Turn 2 user event must be emitted");
    assert!(
        turn2_user_ev.unwrap().log_seq.is_some(),
        "Turn 2 user event MUST have log_seq populated"
    );
}

struct HangingTurnPlugin;

impl AgentPlugin for HangingTurnPlugin {
    fn name(&self) -> &str {
        "hanging-mock"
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
        let (tx, rx) = mpsc::unbounded_channel();
        let message = input.message.clone();
        tokio::spawn(async move {
            if message.starts_with("complete") {
                tokio::select! {
                    _ = cancel.cancelled() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_millis(30)) => {
                        let mut ev = NormalizedEvent::default();
                        ev.kind = NormalizedEventKind::Result;
                        let _ = tx.send(ev);
                    }
                }
            } else {
                // By default, turns only end when cancelled.
                cancel.cancelled().await;
            }
        });
        rx
    }
}

fn make_hanging_session() -> (
    tempfile::TempDir,
    vst_agents::home::HomeGuard,
    JsonAgentSession,
    Arc<std::sync::Mutex<Vec<NormalizedEvent>>>,
) {
    let dir = tempfile::tempdir().unwrap();
    let home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let (tx, _rx) = tokio::sync::broadcast::channel(64);

    let session_rec = common::make_session("s1");
    let project_rec = common::make_project("p1");

    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(project_rec),
        worktree: None,
        session: session_rec,
        plugin: Arc::new(HangingTurnPlugin),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: vst_types::Broadcaster(tx),
    });

    let emitted_events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let ee = Arc::clone(&emitted_events);
    session.stream().on_message(Box::new(move |ev| {
        ee.lock().unwrap().push(ev.clone());
    }));

    (dir, home, session, emitted_events)
}

#[tokio::test]
async fn test_stop_specific_turn_writes_turn_stopped() {
    let (_dir, _home, session, emitted) = make_hanging_session();
    let res = session.enqueue("hanging A".into(), vec![], None);

    // Wait until A is running
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    let stopped = session.stop_active_turn(Some(&res.turn_id));
    assert!(stopped);

    // Wait for session to settle
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            session.settled().await;
            let meta = session.get_meta();
            if meta.active_turn_id.is_none() && meta.turn_state == TurnState::Idle {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("session should settle");

    let events = emitted.lock().unwrap().clone();
    let stopped_ev = events.iter().find(|e| {
        e.kind == NormalizedEventKind::Status
            && e.text.as_deref() == Some("Turn stopped")
            && e.turn_id.as_deref() == Some(&res.turn_id)
    });
    assert!(stopped_ev.is_some(), "Must write 'Turn stopped' for A");
}

#[tokio::test]
async fn test_queue_a_and_b_stale_stop_does_not_stop_b() {
    let (_dir, _home, session, emitted) = make_hanging_session();
    let res_a = session.enqueue("hanging A".into(), vec![], None);
    let res_b = session.enqueue("hanging B".into(), vec![], None);

    // Wait until A is active
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res_a.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    // Stop A
    let stopped_a = session.stop_active_turn(Some(&res_a.turn_id));
    assert!(stopped_a);

    // Wait until activeTurnId == B
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res_b.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn B should become active");

    // Stop A again (stale stop click) -> must return false
    let stopped_again = session.stop_active_turn(Some(&res_a.turn_id));
    assert!(
        !stopped_again,
        "Stopping A when B is active must return false"
    );

    // B must still be running
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(
        session.get_meta().active_turn_id.as_deref(),
        Some(res_b.turn_id.as_str()),
        "B must keep running"
    );

    // Verify emitted events: only A has "Turn stopped", B does not
    let events = emitted.lock().unwrap().clone();
    let b_stopped = events.iter().any(|e| {
        e.text.as_deref() == Some("Turn stopped") && e.turn_id.as_deref() == Some(&res_b.turn_id)
    });
    assert!(!b_stopped, "No 'Turn stopped' event should exist for B");

    // Clean up B
    session.stop_active_turn(Some(&res_b.turn_id));
}

#[tokio::test]
async fn test_stop_none_stops_whatever_is_running() {
    let (_dir, _home, session, emitted) = make_hanging_session();
    let res = session.enqueue("hanging turn".into(), vec![], None);

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn should become active");

    let stopped = session.stop_active_turn(None);
    assert!(stopped, "stop(None) must stop active turn");

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            session.settled().await;
            if session.get_meta().active_turn_id.is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn should settle after stop");

    let events = emitted.lock().unwrap().clone();
    assert!(events
        .iter()
        .any(|e| e.text.as_deref() == Some("Turn stopped")));
}

#[tokio::test]
async fn test_stop_unknown_id_or_idle_returns_false() {
    let (_dir, _home, session, _emitted) = make_hanging_session();

    // Idle
    assert!(!session.stop_active_turn(None));
    assert!(!session.stop_active_turn(Some("unknown-id")));

    // Running turn
    let res = session.enqueue("hanging turn".into(), vec![], None);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn should become active");

    assert!(!session.stop_active_turn(Some("nonexistent-turn-id")));
    assert_eq!(
        session.get_meta().active_turn_id.as_deref(),
        Some(res.turn_id.as_str())
    );

    // Cleanup
    session.stop_active_turn(None);
}

#[tokio::test]
async fn test_promote_stops_active_and_runs_promoted_to_completion() {
    let (_dir, _home, session, emitted) = make_hanging_session();
    let res_a = session.enqueue("hanging A".into(), vec![], None);
    let res_x = session.enqueue("complete X".into(), vec![], None);

    // Wait until A is active
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res_a.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    let promoted = session.promote_queued_turn(&res_x.turn_id);
    assert!(promoted);

    // Wait for session to settle completely
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            session.settled().await;
            let meta = session.get_meta();
            if meta.queue_depth == 0
                && meta.active_turn_id.is_none()
                && meta.turn_state == TurnState::Idle
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("session should settle after promotion");

    let events = emitted.lock().unwrap().clone();
    let a_stopped = events.iter().any(|e| {
        e.text.as_deref() == Some("Turn stopped") && e.turn_id.as_deref() == Some(&res_a.turn_id)
    });
    assert!(a_stopped, "A should have been stopped");

    let x_result = events.iter().any(|e| e.kind == NormalizedEventKind::Result);
    assert!(x_result, "X should run to completion and emit Result");
}

/// "Enter is send now" on a non-steering plugin: pushes to the FRONT of the
/// queue (ahead of existing queued turns) and interrupts the active turn.
#[tokio::test]
async fn submit_send_now_interrupts_active_and_fronts_queue() {
    use vst_agents::json_agent_session::queue::{SubmitDelivery, SubmitSpec};

    let (_dir, _home, session, emitted) = make_hanging_session();
    let res_a = session.enqueue("hanging A".into(), vec![], None);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res_a.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    // An older queued turn that must stay behind the send-now turn.
    let res_c = session.enqueue("complete C".into(), vec![], None);
    assert_eq!(
        session.get_meta().queued_turn_ids,
        vec![res_c.turn_id.clone()]
    );

    let res_b = session
        .submit_send_now(SubmitSpec {
            message: "complete B".into(),
            ..Default::default()
        })
        .await;
    assert_eq!(res_b.delivery, SubmitDelivery::Queued);
    assert_eq!(res_b.queue_position, 1);
    let meta = session.get_meta();
    assert_eq!(
        meta.queued_turn_ids,
        vec![res_b.turn_id.clone(), res_c.turn_id.clone()],
        "send-now turn must be pushed to the front, ahead of older queued turns"
    );

    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            session.settled().await;
            let meta = session.get_meta();
            if meta.queue_depth == 0
                && meta.active_turn_id.is_none()
                && meta.turn_state == TurnState::Idle
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("session should settle after send-now");

    let events = emitted.lock().unwrap().clone();
    assert!(
        events.iter().any(|e| {
            e.text.as_deref() == Some("Turn stopped")
                && e.turn_id.as_deref() == Some(&res_a.turn_id)
        }),
        "the active turn should have been interrupted"
    );
    let transcript = session.read_transcript();
    for tid in [&res_b.turn_id, &res_c.turn_id] {
        assert!(
            transcript
                .iter()
                .any(|e| e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(tid)),
            "turn {tid} should have run"
        );
    }
}

/// "Enter is send now" on a steering-capable plugin steers when eligible.
#[tokio::test]
async fn submit_send_now_steers_when_eligible() {
    use vst_agents::json_agent_session::queue::{SubmitDelivery, SubmitSpec};

    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "1500")]);
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.wait_dispatched().await;

    let r = h
        .session
        .submit_send_now(SubmitSpec {
            message: "three".into(),
            ..Default::default()
        })
        .await;
    assert_eq!(r.delivery, SubmitDelivery::Steered);
    assert_eq!(r.queue_position, 0);
    assert_eq!(h.steered(), vec!["three".to_string()]);
    assert_eq!(h.user_events(&r.turn_id).len(), 1);
    h.session.abort_and_drain();
}

/// An unsteerable payload (non-file mention) is NOT steered raw even on a
/// steering-capable plugin: it queues at the front for immediate interrupt.
#[tokio::test]
async fn submit_send_now_unsteerable_payload_queues_front() {
    use vst_agents::json_agent_session::queue::{SubmitDelivery, SubmitSpec};

    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "1500")]);
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.wait_dispatched().await;

    let mention = vst_types::Mention {
        kind: vst_types::MentionKind::Agent,
        id: "agent-1".into(),
        label: "Agent 1".into(),
    };
    let r = h
        .session
        .submit_send_now(SubmitSpec {
            message: "three".into(),
            mentions: vec![mention],
            ..Default::default()
        })
        .await;
    assert_eq!(r.delivery, SubmitDelivery::Queued);
    // The unsteerable send-now turn runs immediately after interrupting the
    // active turn, and is never injected as a raw steer.
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            if !h.user_events(&r.turn_id).is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("send-now turn should run immediately");
    assert!(h.steered().is_empty(), "agent mention must not steer");
    h.session.abort_and_drain();
}

#[tokio::test]
async fn test_active_turn_id_lifecycle_and_notice_turn() {
    let (_dir, _home, session, emitted) = make_hanging_session();

    // Idle before run -> active_turn_id is None
    assert_eq!(session.get_meta().active_turn_id, None);

    // During normal run -> active_turn_id is set
    let res = session.enqueue("complete turn".into(), vec![], None);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let meta = session.get_meta();
            if meta.active_turn_id.as_deref() == Some(&res.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("active_turn_id should equal turn_id during run");

    // Settled -> active_turn_id is None
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            session.settled().await;
            let meta = session.get_meta();
            if meta.active_turn_id.is_none() && meta.turn_state == TurnState::Idle {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("session should settle");
    assert_eq!(session.get_meta().active_turn_id, None);

    // Notice turn
    let notice_active_id = Arc::new(std::sync::Mutex::new(None));
    let nai = Arc::clone(&notice_active_id);
    let s_clone = session.clone();
    tokio::spawn(async move {
        loop {
            let meta = s_clone.get_meta();
            if let Some(ns) = &meta.notice_slot {
                if ns.running {
                    if let Some(act) = meta.active_turn_id {
                        *nai.lock().unwrap() = Some(act);
                        break;
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    });

    session.populate_notice_slot("child-1".into(), "Child 1".into());
    session.kick_drain();

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if notice_active_id.lock().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("notice turn should become active with active_turn_id");

    let observed_notice_id = notice_active_id.lock().unwrap().clone().unwrap();
    let stopped = session.stop_active_turn(Some(&observed_notice_id));
    assert!(stopped);

    // Verify the synthetic user event emitted for the notice turn has the same turn id
    let events = emitted.lock().unwrap().clone();
    let notice_user_ev = events.iter().find(|e| {
        e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&observed_notice_id)
    });
    assert!(
        notice_user_ev.is_some(),
        "Notice turn user event must match active_turn_id"
    );
}

/// Wait (with a bounded timeout) until the session is fully idle: no active
/// turn, empty queue, and turn state Idle. Mirrors the poll-loop pattern the
/// existing tests in this file use — a bare `settled()` can return before the
/// drain has actually flushed all its events, so callers must poll.
async fn wait_idle(session: &JsonAgentSession) {
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            session.settled().await;
            let meta = session.get_meta();
            if meta.queue_depth == 0
                && meta.active_turn_id.is_none()
                && meta.turn_state == TurnState::Idle
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("session should settle");
}

/// 1.T2 — enqueue one turn, let it drain, and assert the transcript has exactly
/// one `user` event for that turn, with the right text, no edited/cancelled/
/// silent flags, and a real log_seq.
#[tokio::test]
async fn enqueue_then_drain_persists_user_event_after_running_turn() {
    let (_dir, _home, session) = make_mock_session();
    let res = session.enqueue("hello world".into(), vec![], None);

    wait_idle(&session).await;

    let events = session.read_transcript();
    let user_events: Vec<&NormalizedEvent> = events
        .iter()
        .filter(|e| {
            e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&res.turn_id)
        })
        .collect();
    assert_eq!(
        user_events.len(),
        1,
        "exactly one user event for the turn, got {}",
        user_events.len()
    );
    let ev = user_events[0];
    assert_eq!(
        ev.text.as_deref(),
        Some("hello world"),
        "user event text matches"
    );
    assert_eq!(ev.edited, None, "not an edit");
    assert_eq!(ev.cancelled, None, "not cancelled");
    assert_eq!(ev.silent, None, "not silent");
    assert!(ev.log_seq.is_some(), "user event must have a log_seq");
}

/// 1.T3 — a queued turn's user event log_seq must trail EVERY event of the turn
/// it queued behind (including that turn's "Turn stopped" row).
#[tokio::test]
async fn queued_turn_logseq_trails_active_turns_output() {
    let (_dir, _home, session, emitted) = make_hanging_session();
    let res_a = session.enqueue("complete A".into(), vec![], None);

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res_a.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    let res_b = session.enqueue("complete B".into(), vec![], None);
    let stopped = session.stop_active_turn(None);
    assert!(stopped, "stop(None) should stop the active turn A");

    wait_idle(&session).await;

    let events = emitted.lock().unwrap().clone();
    let b_user = events
        .iter()
        .find(|e| {
            e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&res_b.turn_id)
        })
        .expect("B must have a user event");
    let b_seq = b_user.log_seq.expect("B user event must have a log_seq");

    let a_events: Vec<&NormalizedEvent> = events
        .iter()
        .filter(|e| e.turn_id.as_deref() == Some(&res_a.turn_id))
        .collect();
    assert!(!a_events.is_empty(), "A must have emitted events");
    for e in &a_events {
        let seq = e.log_seq.expect("every A event must have a log_seq");
        assert!(
            b_seq > seq,
            "B's user log_seq ({b_seq}) must trail every A event's log_seq ({seq})"
        );
    }
}

/// 1.T3b — plain drain-on-idle path (no stop): B's user log_seq must be greater
/// than A's `Result` event log_seq.
#[tokio::test]
async fn queued_turn_logseq_trails_completed_turn_result() {
    let (_dir, _home, session) = make_mock_session();
    let res_a = session.enqueue("complete A".into(), vec![], None);

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res_a.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    let res_b = session.enqueue("complete B".into(), vec![], None);

    wait_idle(&session).await;

    let events = session.read_transcript();
    let a_result = events
        .iter()
        .find(|e| {
            e.kind == NormalizedEventKind::Result && e.turn_id.as_deref() == Some(&res_a.turn_id)
        })
        .expect("A must emit a Result event");
    let b_user = events
        .iter()
        .find(|e| {
            e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&res_b.turn_id)
        })
        .expect("B must emit a user event");
    let a_seq = a_result
        .log_seq
        .expect("A Result event must have a log_seq");
    let b_seq = b_user.log_seq.expect("B user event must have a log_seq");
    assert!(
        b_seq > a_seq,
        "B's user log_seq ({b_seq}) must be greater than A's Result log_seq ({a_seq})"
    );
}

/// 1.T4 — a promoted turn's user log_seq must be greater than the stopped turn's
/// "Turn stopped" row log_seq.
#[tokio::test]
async fn promoted_turn_logseq_trails_stopped_active_turn() {
    let (_dir, _home, session, emitted) = make_hanging_session();
    let res_a = session.enqueue("hanging A".into(), vec![], None);
    let res_x = session.enqueue("complete X".into(), vec![], None);

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if session.get_meta().active_turn_id.as_deref() == Some(&res_a.turn_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    let promoted = session.promote_queued_turn(&res_x.turn_id);
    assert!(promoted, "promote should succeed");

    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            session.settled().await;
            let meta = session.get_meta();
            if meta.queue_depth == 0
                && meta.active_turn_id.is_none()
                && meta.turn_state == TurnState::Idle
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("session should settle after promotion");

    let events = emitted.lock().unwrap().clone();
    let a_stopped = events
        .iter()
        .find(|e| {
            e.kind == NormalizedEventKind::Status
                && e.text.as_deref() == Some("Turn stopped")
                && e.turn_id.as_deref() == Some(&res_a.turn_id)
        })
        .expect("A must have a 'Turn stopped' event");
    let a_seq = a_stopped
        .log_seq
        .expect("A stopped event must have a log_seq");

    let x_user = events
        .iter()
        .find(|e| {
            e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&res_x.turn_id)
        })
        .expect("X must have a user event");
    let x_seq = x_user.log_seq.expect("X user event must have a log_seq");
    assert!(
        x_seq > a_seq,
        "X's user log_seq ({x_seq}) must be greater than A's 'Turn stopped' log_seq ({a_seq})"
    );
}

/// 1.T9 — release() persists a `cancelled` user event (with original text and a
/// real log_seq) for every still-queued/held turn BEFORE the released latch goes
/// up. Goes through the real `release()` path so a latch-ordering regression
/// would be caught.
#[tokio::test]
async fn release_persists_cancelled_for_dropped_queue_and_holds() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let (tx, _rx) = tokio::sync::broadcast::channel(64);

    let session_rec = common::make_session("s1");
    let project_rec = common::make_project("p1");
    let data_dir = Paths::default().direct_session_data_dir("p1", "s1");

    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(project_rec),
        worktree: None,
        session: session_rec,
        plugin: Arc::new(MockTurnPlugin),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: vst_types::Broadcaster(tx),
    });

    // Enqueue A and B with nothing running and no `.await` between the two calls,
    // so both land in `s.queue` before the drain task ever gets scheduled.
    let res_a = session.enqueue("msg A".into(), vec![], None);
    let res_b = session.enqueue("msg B".into(), vec![], None);

    assert!(
        session.get_meta().queued_turn_ids.contains(&res_a.turn_id),
        "A must be queued"
    );
    assert!(
        session.get_meta().queued_turn_ids.contains(&res_b.turn_id),
        "B must be queued"
    );

    // Move B into the edit hold.
    session.begin_edit_queued_turn(&res_b.turn_id);

    session.release().await;

    let events = read_transcript_from_data_dir(&data_dir, "s1");
    for (turn_id, text) in [(&res_a.turn_id, "msg A"), (&res_b.turn_id, "msg B")] {
        let ev = events
            .iter()
            .find(|e| e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(turn_id))
            .unwrap_or_else(|| panic!("turn {text} should have a persisted user event"));
        assert_eq!(
            ev.text.as_deref(),
            Some(text),
            "text must survive for {text}"
        );
        assert_eq!(ev.cancelled, Some(true), "{text} must be cancelled");
        assert!(ev.log_seq.is_some(), "{text} must have a log_seq");
    }
}

// ---------------------------------------------------------------------------
// Steer-on-ready: a queued turn is steered once the running turn's prompt is
// dispatched (real `run_turn_acp` + `fakeAcpAgent.mjs` `steering_strict`).
// ---------------------------------------------------------------------------

/// Plugin driving the REAL shared `run_turn_acp` against the fake agent, with
/// steering trusted. `env` configures the fixture's `steering_strict` mode.
struct SteerPlugin {
    env: std::collections::HashMap<String, String>,
}

impl AgentPlugin for SteerPlugin {
    fn name(&self) -> &str {
        "steer-mock"
    }
    /// `DEFAULT_MODEL` overrides it (`""` like grok: no model unless chosen).
    fn default_model(&self) -> &str {
        self.env
            .get("DEFAULT_MODEL")
            .map_or("mock-model", String::as_str)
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
    fn list_models(&self) -> vst_agents::plugin::AsyncResult<ListModelsResult> {
        Box::pin(async { ListModelsResult::default() })
    }
    fn supports_json(&self) -> bool {
        true
    }
    fn supports_acp(&self) -> bool {
        true
    }
    fn acp_context_probe(&self) -> Option<vst_agents::plugin::AcpContextProbe> {
        if !self
            .env
            .get("FAKE_ACP_MODE")
            .is_some_and(|mode| mode.starts_with("grok_context"))
        {
            return None;
        }
        vst_agents::registry::resolve_plugin(vst_types::CliId::Grok).acp_context_probe()
    }

    fn acp_backgrounded_terminal(&self) -> Option<vst_agents::plugin::AcpBackgroundedTerminal> {
        vst_agents::registry::resolve_plugin(vst_types::CliId::Grok).acp_backgrounded_terminal()
    }

    fn launch_env_warning(&self) -> Option<String> {
        self.env.get("LAUNCH_ENV_WARNING").cloned()
    }

    /// With `GROK_RULES_META`, `_meta` comes from the real grok plugin (the
    /// session's prompt file as `rules`).
    fn acp_session_meta(
        &self,
        model: &str,
        system_prompt_file: &std::path::Path,
    ) -> vst_agents::plugin::AsyncResult<Option<serde_json::Value>> {
        if !self.env.contains_key("GROK_RULES_META") {
            return Box::pin(async { None });
        }
        vst_agents::registry::resolve_plugin(vst_types::CliId::Grok)
            .acp_session_meta(model, system_prompt_file)
    }

    fn supports_mid_turn_steering(&self) -> bool {
        true
    }
    fn run_turn(
        &self,
        input: TurnInput,
        ctx: TurnContext,
        cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut env = self.env.clone();
        env.entry("FAKE_ACP_MODE".into())
            .or_insert_with(|| "steering_strict".into());
        let spec = vst_agents::acp_connection::AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![format!(
                "{}/tests/fixtures/fakeAcpAgent.mjs",
                env!("CARGO_MANIFEST_DIR")
            )],
            cwd: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        };
        let params = vst_agents::acp_run_turn::RunTurnAcpParams {
            provider: vst_types::NormalizedEventProvider::Claude,
            launch: vst_agents::AcpLaunch {
                spec: spec.clone(),
                enrich: None,
            },
            first_turn_session_init: None,
            build_prompt_blocks: Box::new(|_c, input, _sys| {
                vec![agent_client_protocol::schema::v1::ContentBlock::Text(
                    agent_client_protocol::schema::v1::TextContent::new(input.message.clone()),
                )]
            }),
            prompt_meta: None,
            emit_refusal_error: false,
            stuck_turn_idle_ms: None,
            stuck_turn_cancel_grace_ms: None,
        };
        tokio::spawn(vst_agents::acp_run_turn::run_turn_acp(
            tx, input, ctx, cancel, params,
        ));
        rx
    }
}

struct SteerHarness {
    _dir: tempfile::TempDir,
    _home: vst_agents::home::HomeGuard,
    session: JsonAgentSession,
    store: vst_store::StoreHandle,
    steer_log: std::path::PathBuf,
}

impl SteerHarness {
    fn new(extra_env: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = vst_agents::home::with_home(dir.path().to_path_buf());
        let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
        let (tx, _rx) = tokio::sync::broadcast::channel(64);
        let steer_log = dir.path().join("steer.log");
        let mut env: std::collections::HashMap<String, String> = extra_env
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        env.insert("STEER_OUT_FILE".into(), steer_log.display().to_string());
        let session = JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(common::make_project("p1")),
            worktree: None,
            session: common::make_session("s1"),
            plugin: Arc::new(SteerPlugin { env }),
            daemon_port: 0,
            cli: vst_types::NormalizedEventProvider::Claude,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle: store_handle.clone(),
            broadcaster: vst_types::Broadcaster(tx),
        });
        Self {
            _dir: dir,
            _home: home,
            session,
            store: store_handle,
            steer_log,
        }
    }

    fn steered(&self) -> Vec<String> {
        std::fs::read_to_string(&self.steer_log)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// Run a first (fast) turn to completion.
    async fn finish_first_turn(&self) {
        self.session.enqueue("first".into(), vec![], None);
        wait_idle(&self.session).await;
    }

    /// Wait until the running turn's prompt is in flight (`can_steer`).
    async fn wait_dispatched(&self) {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while self.session.get_meta().can_steer != Some(true) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("prompt should be dispatched");
    }

    fn user_events(&self, turn_id: &str) -> Vec<NormalizedEvent> {
        self.session
            .read_transcript()
            .into_iter()
            .filter(|e| {
                e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(turn_id)
            })
            .collect()
    }
}

async fn sleep_ms(ms: u64) {
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
}

/// A message queued behind a running turn is steered right after dispatch (not
/// at turn end), keeps its queued `turn_id`, and gets exactly one user row.
#[tokio::test]
async fn queued_head_is_steered_after_prompt_dispatch() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "3000")]);
    h.finish_first_turn().await;

    let two = h.session.enqueue("two".into(), vec![], None);
    // Queued before the prompt exists: cannot steer yet.
    let q = h.session.enqueue("three".into(), vec![], None);
    assert!(h.session.get_meta().can_steer != Some(true) || h.steered().is_empty());

    h.wait_dispatched().await;
    // The agent writes the steer and the daemon records it in their own time.
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while h.steered().is_empty() || h.user_events(&q.turn_id).is_empty() {
            sleep_ms(10).await;
        }
    })
    .await
    .expect("the queued message is steered");

    assert_eq!(h.steered(), vec!["three".to_string()]);
    let meta = h.session.get_meta();
    assert_eq!(meta.queue_depth, 0, "head left the queue once injected");
    assert!(meta.active_turn_id.is_some(), "turn two is still running");
    let rows = h.user_events(&q.turn_id);
    assert_eq!(rows.len(), 1, "one user row under the queued turn_id");
    assert_eq!(rows[0].text.as_deref(), Some("three"));
    assert_eq!(rows[0].steered_into.as_deref(), Some(two.turn_id.as_str()));
    let running = h.user_events(&two.turn_id);
    assert_eq!(
        running[0].steered_into, None,
        "a queued turn is not steered"
    );
    h.session.abort_and_drain();
}

/// A message with comments steers like any other: the steered text carries the
/// block, and the send is finished, not cancelled.
#[tokio::test]
async fn a_message_with_comments_steers_and_finishes_its_send() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "1500")]);
    let sends = Arc::new(fake_sends::FakeSends::default());
    h.session.attach_comment_sends(sends.clone());
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.wait_dispatched().await;

    let r = h
        .session
        .submit_full(vst_agents::json_agent_session::queue::SubmitSpec {
            message: "look".into(),
            comments: Some(fake_sends::comments("c1", &["why?"])),
            ..Default::default()
        })
        .await;
    assert!(matches!(
        r.delivery,
        vst_agents::json_agent_session::queue::SubmitDelivery::Steered
    ));
    assert!(h.steered()[0].starts_with("look"), "{:?}", h.steered());
    assert!(h.steered().join("\n").contains("Review comments (1)"));
    assert_eq!(sends.finished(), vec!["c1".to_string()]);
    assert!(sends.cancelled().is_empty());
    let rows = h.user_events(&r.turn_id);
    assert_eq!(rows[0].comments.as_ref().map(|c| c.items.len()), Some(1));
    h.session.abort_and_drain();
}

fn submit_with_comments(send_id: &str) -> vst_agents::json_agent_session::queue::SubmitSpec {
    vst_agents::json_agent_session::queue::SubmitSpec {
        message: "look".into(),
        comments: Some(fake_sends::comments(send_id, &["why?"])),
        ..Default::default()
    }
}

/// A steer the agent keeps refusing leaves the message queued with its send
/// untouched; the send is finished when the turn finally runs.
#[tokio::test]
async fn a_refused_steer_queues_the_comments_until_the_turn_runs() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "800"), ("STEER_REJECT_FIRST", "1000")]);
    let sends = Arc::new(fake_sends::FakeSends::default());
    h.session.attach_comment_sends(sends.clone());
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.wait_dispatched().await;

    let r = h.session.submit_full(submit_with_comments("c1")).await;
    assert!(matches!(
        r.delivery,
        vst_agents::json_agent_session::queue::SubmitDelivery::Queued
    ));
    assert!(sends.finished().is_empty());
    assert!(sends.cancelled().is_empty());

    wait_idle(&h.session).await;
    assert!(h.steered().is_empty());
    assert_eq!(sends.finished(), vec!["c1".to_string()]);
    assert!(sends.cancelled().is_empty());
    assert_eq!(h.user_events(&r.turn_id).len(), 1);
}

/// Abort while a queued comment message is being steered: the agent gets the
/// text, so the send is finished and never cancelled.
#[tokio::test]
async fn abort_during_steer_of_comments_finishes_the_send() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000"), ("STEER_DELAY_MS", "800")]);
    let sends = Arc::new(fake_sends::FakeSends::default());
    h.session.attach_comment_sends(sends.clone());
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    let q = h
        .session
        .enqueue_full(vst_agents::json_agent_session::queue::EnqueueSpec {
            message: "look".into(),
            comments: Some(fake_sends::comments("c1", &["why?"])),
            ..Default::default()
        });
    h.wait_dispatched().await;
    sleep_ms(100).await; // steer RPC now parked in the fake agent
    h.session.cancel_all_pending_turns();
    h.session.abort_and_drain();
    wait_idle(&h.session).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while sends.finished().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the steer settles");
    assert_eq!(sends.finished(), vec!["c1".to_string()]);
    assert!(sends.cancelled().is_empty());
    assert!(!h.user_events(&q.turn_id).is_empty());
}

/// A steered head is delivered as plain text (un-escaped once); the user row
/// keeps the wire form.
#[tokio::test]
async fn steered_head_is_unescaped_but_echo_stays_wire_form() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "1500")]);
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    let wire = r"C:\\temp \{a} \d";
    let q = h.session.enqueue(wire.into(), vec![], None);
    h.wait_dispatched().await;
    sleep_ms(300).await;
    assert_eq!(h.steered(), vec![r"C:\temp {a} \d".to_string()]);
    let rows = h.user_events(&q.turn_id);
    assert_eq!(rows[0].text.as_deref(), Some(wire));
    h.session.abort_and_drain();
}

/// Instant steer (`submit`, empty queue) delivers plain text; the echoed row
/// stays wire form.
#[tokio::test]
async fn submit_instant_steer_is_unescaped_but_echo_stays_wire_form() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "1500")]);
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.wait_dispatched().await;
    let wire = r"C:\\temp \{a}";
    let r = h.session.submit(wire.into(), vec![], None).await;
    assert!(matches!(
        r.delivery,
        vst_agents::json_agent_session::queue::SubmitDelivery::Steered
    ));
    assert_eq!(h.steered(), vec![r"C:\temp {a}".to_string()]);
    let rows = h.user_events(&r.turn_id);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].text.as_deref(), Some(wire));
    assert!(rows[0].steered_into.is_some(), "an instant steer is marked");
    h.session.abort_and_drain();
}

/// A message carrying a RESOLVABLE skill token is never steered raw: it falls
/// through to the queue so the drain resolves it.
#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn submit_with_resolvable_skill_token_is_queued_not_steered_raw() {
    let _catalog = vst_agents::skill_resolution::with_skill_catalog_test_guard();
    let skills = tempfile::tempdir().unwrap();
    let skill_dir = skills.path().join("review");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: review\ndescription: d\n---\nbody\n",
    )
    .unwrap();
    vst_agents::skill_resolution::set_skill_paths(&[skills.path().display().to_string()]).await;

    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "800")]);
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.wait_dispatched().await;
    let r = h
        .session
        .submit(r"{/review a\}b}".into(), vec![], None)
        .await;
    assert!(matches!(
        r.delivery,
        vst_agents::json_agent_session::queue::SubmitDelivery::Queued
    ));
    sleep_ms(250).await;
    assert!(
        h.steered().is_empty(),
        "skill token must not be steered raw"
    );
    h.session.abort_and_drain();
    drop(h);
    vst_agents::skill_resolution::reset_skill_catalog_for_tests();
}

/// File-only mentions add no `[Mentions:]` block, so they may steer; a
/// non-file mention keeps the head queued.
#[tokio::test]
async fn file_mention_steers_but_agent_mention_stays_queued() {
    let mention = |kind| vst_types::Mention {
        kind,
        id: "x".into(),
        label: "x".into(),
    };
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "1500")]);
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.session.enqueue_with(
        "three".into(),
        vec![],
        vec![mention(vst_types::MentionKind::File)],
        None,
    );
    h.wait_dispatched().await;
    sleep_ms(300).await;
    assert_eq!(h.steered(), vec!["three".to_string()]);
    h.session.abort_and_drain();
    drop(h);

    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "800")]);
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    h.session.enqueue_with(
        "agent".into(),
        vec![],
        vec![mention(vst_types::MentionKind::Agent)],
        None,
    );
    h.wait_dispatched().await;
    sleep_ms(250).await;
    assert!(h.steered().is_empty());
    assert_eq!(h.session.get_meta().queue_depth, 1);
    h.session.abort_and_drain();
}

/// Attachments are not text-steerable: the head stays queued.
#[tokio::test]
async fn attachment_head_stays_queued() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "800")]);
    h.finish_first_turn().await;

    h.session.enqueue("two".into(), vec![], None);
    let att = vst_types::Attachment {
        id: "a".into(),
        name: "a.txt".into(),
        path: "/tmp/a.txt".into(),
        size: 1,
        mime: "text/plain".into(),
    };
    h.session.enqueue("with-att".into(), vec![att], None);
    h.wait_dispatched().await;
    sleep_ms(250).await;
    assert!(h.steered().is_empty());
    assert_eq!(h.session.get_meta().queue_depth, 1);
    h.session.abort_and_drain();
}

/// Stop (cancel) while the steer RPC is in flight: the RPC outcome is still
/// awaited, so the message the agent received is delivered exactly once and
/// the head is NOT re-run as a fresh turn.
#[tokio::test]
async fn cancel_during_steer_rpc_delivers_exactly_once() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000"), ("STEER_DELAY_MS", "800")]);
    h.finish_first_turn().await;

    h.session.enqueue("two".into(), vec![], None);
    let q = h.session.enqueue("three".into(), vec![], None);
    h.wait_dispatched().await;
    sleep_ms(100).await; // steer RPC now parked in the fake agent
    assert!(h.session.stop_active_turn(None));
    wait_idle(&h.session).await;
    sleep_ms(300).await;

    assert_eq!(h.steered(), vec!["three".to_string()]);
    assert_eq!(h.user_events(&q.turn_id).len(), 1, "no fresh re-run");
    assert_eq!(h.session.get_meta().queue_depth, 0);
}

/// Promote (send-now) of the head during the steer RPC: still delivered
/// exactly once, never re-run as its own turn.
#[tokio::test]
async fn promote_during_steer_rpc_delivers_exactly_once() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000"), ("STEER_DELAY_MS", "800")]);
    h.finish_first_turn().await;

    h.session.enqueue("two".into(), vec![], None);
    let q3 = h.session.enqueue("three".into(), vec![], None);
    h.wait_dispatched().await;
    sleep_ms(100).await;
    assert!(h.session.promote_queued_turn(&q3.turn_id));
    wait_idle(&h.session).await;
    sleep_ms(300).await;

    assert_eq!(h.steered(), vec!["three".to_string()]);
    assert_eq!(h.user_events(&q3.turn_id).len(), 1, "no fresh re-run");
    assert_eq!(h.session.get_meta().queue_depth, 0);
}

/// abort_and_drain during the steer RPC: the agent still got the text, so its
/// user row is emitted after `Injected` and the queue stays empty.
#[tokio::test]
async fn abort_during_steer_rpc_still_emits_delivered_row() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000"), ("STEER_DELAY_MS", "800")]);
    h.finish_first_turn().await;

    h.session.enqueue("two".into(), vec![], None);
    let q = h.session.enqueue("three".into(), vec![], None);
    h.wait_dispatched().await;
    sleep_ms(100).await;
    h.session.abort_and_drain();
    sleep_ms(1200).await;

    assert_eq!(h.steered(), vec!["three".to_string()]);
    assert_eq!(h.user_events(&q.turn_id).len(), 1);
    assert_eq!(h.session.get_meta().queue_depth, 0);
}

/// Cancel / edit of the head while its steer RPC is in flight are refused
/// (same as an unknown id) — they must not succeed and then be delivered.
#[tokio::test]
async fn cancel_and_edit_of_head_during_steer_rpc_are_not_found() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000"), ("STEER_DELAY_MS", "800")]);
    h.finish_first_turn().await;

    h.session.enqueue("two".into(), vec![], None);
    let q = h.session.enqueue("three".into(), vec![], None);
    h.wait_dispatched().await;
    sleep_ms(100).await;
    assert!(!h.session.cancel_queued_turn(&q.turn_id));
    assert!(h.session.begin_edit_queued_turn(&q.turn_id).is_none());
    assert!(!h
        .session
        .resubmit_queued_turn(&q.turn_id, "x".into(), vec![], vec![], true));
    sleep_ms(1000).await;

    assert_eq!(h.steered(), vec!["three".to_string()]);
    let rows = h.user_events(&q.turn_id);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].text.as_deref(), Some("three"));
    h.session.abort_and_drain();
}

/// A `promptRequired` answer (prompt not yet written) is retried, so the head
/// is still steered rather than waiting for turn end.
#[tokio::test]
async fn steer_retries_prompt_required_then_injects() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000"), ("STEER_REJECT_FIRST", "2")]);
    h.finish_first_turn().await;

    h.session.enqueue("two".into(), vec![], None);
    let q = h.session.enqueue("three".into(), vec![], None);
    h.wait_dispatched().await;
    sleep_ms(600).await;

    assert_eq!(h.steered(), vec!["three".to_string()]);
    assert_eq!(h.session.get_meta().queue_depth, 0);
    assert_eq!(h.user_events(&q.turn_id).len(), 1);
    h.session.abort_and_drain();
}

/// Cancelling an ineligible head (attachment) mid-turn exposes the next
/// message as head; it is steered without waiting for turn end.
#[tokio::test]
async fn cancelling_ineligible_head_steers_the_next_one() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000")]);
    h.finish_first_turn().await;

    h.session.enqueue("two".into(), vec![], None);
    let att = vst_types::Attachment {
        id: "a".into(),
        name: "a.txt".into(),
        path: "/tmp/a.txt".into(),
        size: 1,
        mime: "text/plain".into(),
    };
    let blocker = h.session.enqueue("with-att".into(), vec![att], None);
    let q = h.session.enqueue("four".into(), vec![], None);
    h.wait_dispatched().await;
    sleep_ms(250).await;
    assert!(h.steered().is_empty(), "blocked behind the attachment head");

    assert!(h.session.cancel_queued_turn(&blocker.turn_id));
    sleep_ms(400).await;
    assert_eq!(h.steered(), vec!["four".to_string()]);
    assert_eq!(h.user_events(&q.turn_id).len(), 1);
    h.session.abort_and_drain();
}

#[tokio::test]
async fn enqueue_with_mentions_populates_meta_and_allows_edit_resubmit() {
    let (_dir, _home, session) = make_mock_session();
    let mention = vst_types::Mention {
        kind: vst_types::MentionKind::File,
        id: "src/main.rs".to_string(),
        label: "main.rs".to_string(),
    };
    let res = session.enqueue_with("hello".into(), vec![], vec![mention.clone()], None);
    let meta = session.get_meta();
    assert_eq!(meta.queued_turns.len(), 1);
    assert_eq!(meta.queued_turns[0].turn_id, res.turn_id);
    assert_eq!(meta.queued_turns[0].mentions, Some(vec![mention.clone()]));

    // begin_edit_queued_turn returns them
    let held = session.begin_edit_queued_turn(&res.turn_id);
    let held = held.expect("held turn");
    assert_eq!(held.message, "hello");
    assert!(held.attachments.is_empty());
    assert_eq!(held.mentions, vec![mention.clone()]);
    assert_eq!(held.queue_index, 0);
    assert!(held.comments.is_none());

    // resubmit_queued_turn(edited=true) replaces them
    let new_mention = vst_types::Mention {
        kind: vst_types::MentionKind::Agent,
        id: "a1".to_string(),
        label: "Agent 1".to_string(),
    };
    let ok = session.resubmit_queued_turn(
        &res.turn_id,
        "hello edited".into(),
        vec![],
        vec![new_mention.clone()],
        true,
    );
    assert!(ok);
    let meta_after = session.get_meta();
    assert_eq!(
        meta_after.queued_turns[0].mentions,
        Some(vec![new_mention.clone()])
    );
}

#[tokio::test]
async fn emitted_user_event_carries_mentions() {
    let (_dir, _home, session) = make_mock_session();
    let mention = vst_types::Mention {
        kind: vst_types::MentionKind::File,
        id: "lib.rs".to_string(),
        label: "lib.rs".to_string(),
    };
    let res = session.enqueue_with(
        "run with mention".into(),
        vec![],
        vec![mention.clone()],
        None,
    );
    wait_idle(&session).await;

    let events = session.read_transcript();
    let user_ev = events
        .iter()
        .find(|e| {
            e.kind == vst_types::NormalizedEventKind::User
                && e.turn_id.as_deref() == Some(&res.turn_id)
        })
        .expect("user event found");
    assert_eq!(user_ev.mentions, Some(vec![mention]));
}

#[tokio::test]
async fn submit_with_non_file_mentions_never_steers() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "2000")]);
    h.finish_first_turn().await;

    // Start a running turn
    h.session.enqueue("two".into(), vec![], None);
    h.wait_dispatched().await;

    let mention = vst_types::Mention {
        kind: vst_types::MentionKind::Agent,
        id: "a.txt".to_string(),
        label: "a.txt".to_string(),
    };
    let res = h
        .session
        .submit_with("with-mention".into(), vec![], vec![mention], None)
        .await;
    assert!(matches!(
        res.delivery,
        vst_agents::json_agent_session::queue::SubmitDelivery::Queued
    ));

    sleep_ms(300).await;
    assert!(
        h.steered().is_empty(),
        "turn with non-file mentions must never be steered"
    );
    h.session.abort_and_drain();
}

// ---------------------------------------------------------------------------
// Skill-grammar: wire text is un-escaped exactly once on delivery to the agent
// ---------------------------------------------------------------------------

/// Like `MockTurnPlugin` but records the `TurnInput.message` each turn receives.
struct CapturePlugin {
    seen: Arc<std::sync::Mutex<Vec<String>>>,
}

impl AgentPlugin for CapturePlugin {
    fn name(&self) -> &str {
        "capture"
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
        _cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        self.seen.lock().unwrap().push(input.message);
        let (tx, rx) = mpsc::unbounded_channel();
        let mut ev = NormalizedEvent::default();
        ev.kind = NormalizedEventKind::Result;
        let _ = tx.send(ev);
        rx
    }
}

fn make_capture_session() -> (
    tempfile::TempDir,
    vst_agents::home::HomeGuard,
    JsonAgentSession,
    Arc<std::sync::Mutex<Vec<String>>>,
) {
    let dir = tempfile::tempdir().unwrap();
    let home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session: common::make_session("s1"),
        plugin: Arc::new(CapturePlugin { seen: seen.clone() }),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: vst_types::Broadcaster(tx),
    });
    (dir, home, session, seen)
}

/// Drained turn: the agent gets plain text, the transcript keeps wire form.
#[tokio::test]
async fn drained_turn_delivers_unescaped_text_and_keeps_wire_echo() {
    let (_dir, _home, session, seen) = make_capture_session();
    let wire = r"C:\\temp \{a}";
    let res = session.enqueue(wire.into(), vec![], None);
    wait_idle(&session).await;
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        [r"C:\temp {a}".to_string()]
    );
    let echo = session
        .read_transcript()
        .into_iter()
        .find(|e| e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&res.turn_id))
        .expect("user event");
    assert_eq!(echo.text.as_deref(), Some(wire), "echo stays wire-form");
}

/// Notice turn: daemon-made text embeds user-set child names; a name that looks
/// like a skill token or contains backslashes reaches the agent verbatim.
#[tokio::test]
async fn notice_turn_text_round_trips_special_child_names() {
    let (_dir, _home, session, seen) = make_capture_session();
    session.populate_notice_slot("child-1".into(), r"{/x y} a\\b {c}".into());
    session.kick_drain();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while seen.lock().unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("notice turn should run");
    assert_eq!(
        seen.lock().unwrap()[0],
        r"{/x y} a\\b {c} is waiting for your reply"
    );
    // Every transcript user row is wire form, including the silent notice row.
    let row = session
        .read_transcript()
        .into_iter()
        .find(|e| e.kind == NormalizedEventKind::User && e.silent == Some(true))
        .expect("silent notice user row");
    assert_eq!(
        row.text.as_deref(),
        Some(r"\{/x y} a\\\\b \{c} is waiting for your reply")
    );
}

/// Chat enqueue with wire text + an attachment: the attachment path appended at
/// enqueue is escaped, so after the single un-escape the agent sees the raw
/// path (and the wire text is un-escaped once).
#[tokio::test]
async fn enqueue_chat_turn_escapes_attachment_path_and_delivers_plain_text() {
    use vst_agents::json_agent_chat::{enqueue_chat_turn, EnqueueChatTurnOpts};
    use vst_agents::json_agent_registry::JsonAgentRegistry;

    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(".vibe-station")).unwrap();
    std::fs::write(
        dir.path().join(".vibe-station/modes.json"),
        serde_json::json!([{
            "id": "my-mode", "name": "My Mode", "cli": "claude", "context": "",
            "createdAt": "2026-01-01T00:00:00.000Z", "model": null
        }])
        .to_string(),
    )
    .unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let mut session_rec = common::make_session("s1");
    session_rec.channel = Some(Channel::Json);
    session_rec.use_tmux = false;
    session_rec.mode_id = Some("my-mode".into());
    let mut project = common::make_project("p1");
    project.direct_sessions.push(session_rec.clone());
    store.add_project(project.clone()).await.unwrap();

    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let broadcaster = vst_types::Broadcaster(tx);
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let registry = JsonAgentRegistry::new();
    registry.set(
        "s1".into(),
        Arc::new(JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(project),
            worktree: None,
            session: session_rec,
            plugin: Arc::new(CapturePlugin { seen: seen.clone() }),
            daemon_port: 0,
            cli: vst_types::NormalizedEventProvider::Claude,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle: store.clone(),
            broadcaster: broadcaster.clone(),
        })),
    );

    let path = r"/tmp/we\ird {x}/a.txt";
    let att = vst_types::Attachment {
        id: "a".into(),
        name: "a.txt".into(),
        path: path.into(),
        size: 1,
        mime: "text/plain".into(),
    };
    enqueue_chat_turn(
        EnqueueChatTurnOpts {
            client_message_id: None,
            session_id: "s1".into(),
            message: r"C:\\temp \{a}".into(),
            attachments: vec![att],
            mentions: vec![],
            daemon_port: 0,
            steer: Some(false),
            send_now: false,
            silent: false,
            comments: None,
            store,
            broadcaster,
        },
        &registry,
    )
    .await
    .unwrap();
    let agent = registry.get("s1").unwrap();
    wait_idle(&agent).await;

    let got = seen.lock().unwrap().clone();
    assert_eq!(got.len(), 1, "one turn delivered");
    assert_eq!(
        got[0].matches("[Attached files:]").count(),
        1,
        "attachment header injected exactly once via enqueue_chat_turn: {}",
        got[0]
    );
    assert!(
        got[0].starts_with(r"C:\temp {a}"),
        "text un-escaped: {}",
        got[0]
    );
    assert!(
        got[0].contains(path),
        "raw attachment path delivered: {}",
        got[0]
    );
    assert!(
        !got[0].contains(r"we\\ird") && !got[0].contains(r"\{x}"),
        "attachment path must not stay escaped: {}",
        got[0]
    );
}

/// `enqueue_chat_turn` wires `send_now`: with `steer: Some(false)` (`queue`
/// flag / Ctrl+Enter) it still queues FIFO without interrupting; with normal
/// steering enabled a send-now turn goes to the front.
#[tokio::test]
async fn enqueue_chat_turn_send_now_wiring_and_queue_flag() {
    use vst_agents::json_agent_chat::{enqueue_chat_turn, EnqueueChatTurnOpts, EnqueueDelivery};
    use vst_agents::json_agent_registry::JsonAgentRegistry;

    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(".vibe-station")).unwrap();
    std::fs::write(
        dir.path().join(".vibe-station/modes.json"),
        serde_json::json!([{
            "id": "my-mode", "name": "My Mode", "cli": "claude", "context": "",
            "createdAt": "2026-01-01T00:00:00.000Z", "model": null
        }])
        .to_string(),
    )
    .unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let mut session_rec = common::make_session("s1");
    session_rec.channel = Some(Channel::Json);
    session_rec.use_tmux = false;
    session_rec.mode_id = Some("my-mode".into());
    let mut project = common::make_project("p1");
    project.direct_sessions.push(session_rec.clone());
    store.add_project(project.clone()).await.unwrap();

    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let broadcaster = vst_types::Broadcaster(tx);
    let registry = JsonAgentRegistry::new();
    registry.set(
        "s1".into(),
        Arc::new(JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(project),
            worktree: None,
            session: session_rec,
            plugin: Arc::new(HangingTurnPlugin),
            daemon_port: 0,
            cli: vst_types::NormalizedEventProvider::Claude,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle: store.clone(),
            broadcaster: broadcaster.clone(),
        })),
    );

    let opts = |message: &str, steer: Option<bool>, send_now: bool| EnqueueChatTurnOpts {
        client_message_id: None,
        session_id: "s1".into(),
        message: message.into(),
        attachments: vec![],
        mentions: vec![],
        daemon_port: 0,
        steer,
        send_now,
        silent: false,
        comments: None,
        store: store.clone(),
        broadcaster: broadcaster.clone(),
    };

    let a = enqueue_chat_turn(opts("hanging A", Some(true), false), &registry)
        .await
        .unwrap();
    let agent = registry.get("s1").unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if agent.get_meta().active_turn_id.as_deref() == Some(a.turn_id.as_str()) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn A should become active");

    // queue:true (steer: Some(false)) forces FIFO even with send_now: true.
    let b = enqueue_chat_turn(opts("complete B", Some(false), true), &registry)
        .await
        .unwrap();
    assert!(matches!(b.delivery, Some(EnqueueDelivery::Queued)));
    assert_eq!(
        agent.get_meta().active_turn_id.as_deref(),
        Some(a.turn_id.as_str()),
        "queue flag must not interrupt the active turn"
    );
    assert_eq!(agent.get_meta().queued_turn_ids, vec![b.turn_id.clone()]);

    // Normal send_now goes to the FRONT of the queue (ahead of B).
    let c = enqueue_chat_turn(opts("hanging C", Some(true), true), &registry)
        .await
        .unwrap();
    assert!(matches!(c.delivery, Some(EnqueueDelivery::Queued)));
    assert_eq!(
        agent.get_meta().queued_turn_ids,
        vec![c.turn_id.clone(), b.turn_id.clone()]
    );

    agent.abort_and_drain();
}

/// Records every `TurnInput.message` the agent would receive.
struct RecordingPlugin {
    seen: Arc<std::sync::Mutex<Vec<String>>>,
}

impl AgentPlugin for RecordingPlugin {
    fn name(&self) -> &str {
        "recording"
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
        _cancel: CancellationToken,
    ) -> mpsc::UnboundedReceiver<NormalizedEvent> {
        self.seen.lock().unwrap().push(input.message);
        let (tx, rx) = mpsc::unbounded_channel();
        let mut ev = NormalizedEvent::default();
        ev.kind = NormalizedEventKind::Result;
        let _ = tx.send(ev);
        rx
    }
}

/// Decision 5 / A1: attachments are injected exactly once, at run time. The
/// agent sees ONE `[Attached files:]` header (path verbatim, message
/// un-escaped); the stored/echoed transcript text stays raw wire form.
#[tokio::test]
async fn attachment_header_reaches_agent_once_and_is_not_stored() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let store_handle = vst_store::StoreHandle::open(dir.path().join("test.db")).unwrap();
    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session: common::make_session("s1"),
        plugin: Arc::new(RecordingPlugin { seen: seen.clone() }),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: vst_types::Broadcaster(tx),
    });
    let att = vst_types::Attachment {
        id: "a".into(),
        name: "a.txt".into(),
        path: "/tmp/dir {x}\\a.txt".into(),
        size: 1,
        mime: "text/plain".into(),
    };
    let res = session.enqueue(r"see C:\\temp".into(), vec![att], None);
    wait_idle(&session).await;

    let msgs = seen.lock().unwrap().clone();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].matches("[Attached files:]").count(), 1, "{msgs:?}");
    assert_eq!(
        msgs[0],
        "see C:\\temp\n\n[Attached files:]\n/tmp/dir {x}\\a.txt"
    );

    let events = session.read_transcript();
    let user = events
        .iter()
        .find(|e| e.kind == NormalizedEventKind::User && e.turn_id.as_deref() == Some(&res.turn_id))
        .expect("user event");
    assert_eq!(user.text.as_deref(), Some(r"see C:\\temp"));
}

/// 2.T13 — a queued turn carrying comments is steered like any other; its send
/// is finished on delivery, never cancelled.
#[tokio::test]
async fn a_queued_comment_head_is_steered_and_its_send_finished() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "1500")]);
    let sends = Arc::new(fake_sends::FakeSends::default());
    h.session.attach_comment_sends(sends.clone());
    h.finish_first_turn().await;
    h.session.enqueue("two".into(), vec![], None);
    let q = h
        .session
        .enqueue_full(vst_agents::json_agent_session::queue::EnqueueSpec {
            message: "three".into(),
            comments: Some(fake_sends::comments("c2", &["why?"])),
            ..Default::default()
        });
    h.wait_dispatched().await;
    sleep_ms(300).await;
    assert!(h.steered().join("\n").contains("Review comments (1)"));
    assert_eq!(h.session.get_meta().queue_depth, 0);
    assert_eq!(sends.finished(), vec!["c2".to_string()]);
    assert!(sends.cancelled().is_empty());
    assert_eq!(h.user_events(&q.turn_id).len(), 1);
    h.session.abort_and_drain();
}

// Grok occupancy is live metadata, not a synthesized transcript Usage event.
#[tokio::test]
async fn grok_context_seed_and_result_are_live_only() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("events");
    let h = SteerHarness::new(&[
        ("FAKE_ACP_MODE", "grok_context"),
        ("CONTEXT_OUT_FILE", log.to_str().unwrap()),
    ]);
    h.finish_first_turn().await;
    let usage = h.session.get_meta().usage.expect("context metadata");
    assert_eq!(
        (usage.total_tokens, usage.context_window),
        (456, Some(256000))
    );
    assert_eq!(
        std::fs::read_to_string(log)
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        vec!["probe:123/256000", "prompt", "result", "probe:456/256000"]
    );
    assert!(!h
        .session
        .read_transcript()
        .iter()
        .any(|e| e.kind == NormalizedEventKind::Usage));
}

#[tokio::test]
async fn grok_context_zero_is_measured() {
    let h = SteerHarness::new(&[("FAKE_ACP_MODE", "grok_context_zero")]);
    h.finish_first_turn().await;
    let usage = h.session.get_meta().usage.expect("zero is a measurement");
    assert_eq!(
        (usage.total_tokens, usage.context_window),
        (0, Some(256000))
    );
}

#[tokio::test]
async fn grok_context_method_not_found_is_not_retried() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("probes");
    let h = SteerHarness::new(&[
        ("FAKE_ACP_MODE", "grok_context_missing"),
        ("CONTEXT_OUT_FILE", log.to_str().unwrap()),
    ]);
    h.finish_first_turn().await;
    h.session.enqueue("second".into(), vec![], None);
    wait_idle(&h.session).await;
    assert_eq!(
        std::fs::read_to_string(log)
            .unwrap()
            .lines()
            .filter(|line| line.starts_with("probe"))
            .count(),
        1
    );
}

#[tokio::test]
async fn grok_context_timeout_does_not_trap_next_prompt() {
    let h = SteerHarness::new(&[("FAKE_ACP_MODE", "grok_context_timeout")]);
    h.session.enqueue("first".into(), vec![], None);
    h.session.enqueue("second".into(), vec![], None);
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            if h.session
                .read_transcript()
                .iter()
                .filter(|e| e.kind == NormalizedEventKind::User)
                .count()
                == 2
                && h.session.get_meta().turn_state == TurnState::Idle
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("both prompts must finish despite probe timeout");
}

#[tokio::test]
async fn grok_context_model_switch_drops_old_pair() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("events");
    let release = dir.path().join("release");
    let h = SteerHarness::new(&[
        ("FAKE_ACP_MODE", "grok_context_delayed"),
        ("CONTEXT_OUT_FILE", log.to_str().unwrap()),
        ("CONTEXT_RELEASE_FILE", release.to_str().unwrap()),
    ]);
    h.session.enqueue("first".into(), vec![], None);
    wait_for_grok_result_probe(&log).await;
    assert_eq!(h.session.get_meta().usage.unwrap().total_tokens, 123);

    let switch = h.session.set_model(Some("other-model".into()), None);
    let release_reply = async {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while h.session.get_meta().usage.is_some() {
                sleep_ms(10).await;
            }
        })
        .await
        .expect("model switch invalidates the old connection");
        std::fs::write(release, "release").unwrap();
    };
    tokio::join!(switch, release_reply);
    wait_idle(&h.session).await;
    assert!(h.session.get_meta().usage.is_none());
}

async fn wait_for_grok_result_probe(log: &std::path::Path) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !std::fs::read_to_string(log)
            .unwrap_or_default()
            .contains("probe:456")
        {
            sleep_ms(10).await;
        }
    })
    .await
    .expect("post-result probe");
}

#[tokio::test]
async fn grok_context_cancel_during_result_probe_keeps_result() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("events");
    let release = dir.path().join("release");
    let h = SteerHarness::new(&[
        ("FAKE_ACP_MODE", "grok_context_delayed"),
        ("CONTEXT_OUT_FILE", log.to_str().unwrap()),
        ("CONTEXT_RELEASE_FILE", release.to_str().unwrap()),
    ]);
    h.session.enqueue("first".into(), vec![], None);
    wait_for_grok_result_probe(&log).await;
    h.session.abort_and_drain();
    std::fs::write(release, "release").unwrap();
    wait_idle(&h.session).await;
    assert_eq!(
        h.session
            .read_transcript()
            .iter()
            .filter(|e| e.kind == NormalizedEventKind::Result)
            .count(),
        1
    );
}

#[tokio::test]
async fn grok_context_seeds_again_after_idle_reap_and_load() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("events");
    let h = SteerHarness::new(&[
        ("FAKE_ACP_MODE", "grok_context_resume"),
        ("CONTEXT_OUT_FILE", log.to_str().unwrap()),
    ]);
    h.finish_first_turn().await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !h
            .session
            .reap_agent_if_idle(std::time::Duration::ZERO)
            .await
        {
            sleep_ms(10).await;
        }
    })
    .await
    .expect("first connection becomes idle");
    assert!(h.session.get_meta().usage.is_none());

    h.session.enqueue("after load".into(), vec![], None);
    wait_idle(&h.session).await;
    assert_eq!(
        std::fs::read_to_string(log)
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        [
            "probe:123/256000",
            "prompt",
            "result",
            "probe:456/256000",
            "load",
            "probe:123/256000",
            "prompt",
            "result",
            "probe:456/256000",
        ]
    );
}

// Grok's rules `_meta` through the real establish loop (`connection.rs`), for
// two sessions set up at the same time: each round of each session carries its
// own prompt file, including the round redone after a model switch lands
// mid-setup and the `session/load` after an idle reap.
#[tokio::test]
async fn grok_rules_meta_is_per_session_on_every_establish_round() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let paths = vst_agents::paths::Paths::default();
    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let mut sessions = vec![];
    for id in ["s1", "s2"] {
        let prompt = paths.direct_system_prompt_path("p1", id);
        std::fs::create_dir_all(prompt.parent().unwrap()).unwrap();
        std::fs::write(&prompt, format!("rules of {id}")).unwrap();
        let log = dir.path().join(format!("{id}-meta.jsonl"));
        let env = [
            ("FAKE_ACP_MODE", "normal"),
            ("GROK_RULES_META", "1"),
            ("SESSION_NEW_DELAY_MS", "800"),
            ("META_LOG_FILE", log.to_str().unwrap()),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into_iter()
        .collect();
        let session = JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(common::make_project("p1")),
            worktree: None,
            session: common::make_session(id),
            plugin: Arc::new(SteerPlugin { env }),
            daemon_port: 0,
            cli: vst_types::NormalizedEventProvider::Claude,
            model: None,
            mode_id: None,
            mode_name: None,
            store_handle: vst_store::StoreHandle::open(dir.path().join(format!("{id}.db")))
                .unwrap(),
            broadcaster: vst_types::Broadcaster(tx.clone()),
        });
        sessions.push((id, session, log));
    }
    let rounds = |log: &std::path::Path| -> Vec<serde_json::Value> {
        std::fs::read_to_string(log)
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    };

    for (_, session, _) in &sessions {
        session.enqueue("first".into(), vec![], None);
    }
    // s1's first session/new is held open: switch its model so the round is redone.
    let (_, s1, s1_log) = &sessions[0];
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while rounds(s1_log).is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("s1 reaches session/new");
    s1.set_model(Some("m2".into()), None).await;
    for (_, session, _) in &sessions {
        wait_idle(session).await;
    }
    for (_, session, _) in &sessions {
        assert!(session.reap_agent_if_idle(std::time::Duration::ZERO).await);
        session.enqueue("second".into(), vec![], None);
        wait_idle(session).await;
    }

    for (id, _, log) in &sessions {
        let rounds = rounds(log);
        let methods: Vec<_> = rounds.iter().map(|r| r["method"].clone()).collect();
        assert_eq!(methods.last().unwrap(), "session/load", "{id}: {methods:?}");
        for round in &rounds {
            assert_eq!(
                round["meta"],
                serde_json::json!({ "rules": format!("rules of {id}") }),
                "{id}: {rounds:?}"
            );
        }
    }
    let s1_new = rounds(s1_log)
        .iter()
        .filter(|r| r["method"] == "session/new")
        .count();
    assert!(s1_new >= 2, "the model switch redid s1's setup round");
}

// `launch_env_warning` reaches the chat as a Status row when a connection for a
// session with a model starts, and not for a session without one.
#[tokio::test]
async fn launch_env_warning_is_a_status_row_only_when_a_model_is_set() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    for (id, model) in [("with-model", Some("m1".to_string())), ("no-model", None)] {
        let env = [
            ("FAKE_ACP_MODE", "normal"),
            ("LAUNCH_ENV_WARNING", "model not applied"),
            ("DEFAULT_MODEL", ""),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into_iter()
        .collect();
        let session = JsonAgentSession::new(JsonAgentSessionOptions {
            home: vst_types::SessionHome::Project(common::make_project("p1")),
            worktree: None,
            session: common::make_session(id),
            plugin: Arc::new(SteerPlugin { env }),
            daemon_port: 0,
            cli: vst_types::NormalizedEventProvider::Claude,
            model: model.clone(),
            mode_id: None,
            mode_name: None,
            store_handle: vst_store::StoreHandle::open(dir.path().join(format!("{id}.db")))
                .unwrap(),
            broadcaster: vst_types::Broadcaster(tx.clone()),
        });
        session.enqueue("hi".into(), vec![], None);
        wait_idle(&session).await;
        let warned = session
            .read_transcript()
            .iter()
            .filter(|e| e.kind == NormalizedEventKind::Status)
            .filter(|e| e.text.as_deref() == Some("model not applied"))
            .count();
        assert_eq!(warned, usize::from(model.is_some()), "{id}");
    }
}

// The session installs the plugin's `acp_backgrounded_terminal` on its
// connection (`connection.rs`), so Stop spares a backgrounded command.
#[tokio::test]
async fn stop_spares_a_command_the_plugin_reads_as_backgrounded() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let log = dir.path().join("terminals");
    let env = [
        ("FAKE_ACP_MODE", "cancel_awaited_terminal"),
        ("TERM_OUT_FILE", log.to_str().unwrap()),
    ]
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .into_iter()
    .collect();
    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session: common::make_session("bg"),
        plugin: Arc::new(SteerPlugin { env }),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle: vst_store::StoreHandle::open(dir.path().join("bg.db")).unwrap(),
        broadcaster: vst_types::Broadcaster(tx),
    });
    session.enqueue("hi".into(), vec![], None);
    let wait_for = |prefix: &'static str| {
        let log = log.clone();
        async move {
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    let lines = std::fs::read_to_string(&log).unwrap_or_default();
                    if let Some(line) = lines.lines().find(|l| l.starts_with(prefix)) {
                        return line.to_string();
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("no `{prefix}` line"))
        }
    };
    wait_for("waiting").await;
    assert!(session.stop_active_turn(None));
    assert_eq!(wait_for("background ").await, "background running");
    wait_idle(&session).await;
}

#[tokio::test]
async fn submit_send_now_on_idle_session_never_broadcasts_the_turn_as_queued() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let (tx, _rx) = tokio::sync::broadcast::channel(16);
    let session = JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session: common::make_session("s-idle-send-now"),
        plugin: Arc::new(SteerPlugin {
            env: Default::default(),
        }),
        daemon_port: 0,
        cli: vst_types::NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle: vst_store::StoreHandle::open(dir.path().join("s.db")).unwrap(),
        broadcaster: vst_types::Broadcaster(tx),
    });
    let seen: Arc<std::sync::Mutex<Vec<vst_types::SessionMeta>>> = Arc::default();
    let sink = seen.clone();
    let _guard = session
        .stream()
        .subscribe_meta(Box::new(move |m| sink.lock().unwrap().push(m.clone())));

    let res = session
        .submit_send_now(vst_agents::json_agent_session::queue::SubmitSpec {
            message: "hello".into(),
            ..Default::default()
        })
        .await;

    assert_eq!(res.queue_position, 0);
    {
        let seen = seen.lock().unwrap();
        assert!(
            seen.iter()
                .all(|m| !m.queued_turn_ids.contains(&res.turn_id)),
            "an immediately dispatched turn must not be broadcast as queued: {:?}",
            seen.iter().map(|m| &m.queued_turn_ids).collect::<Vec<_>>()
        );
    }
    wait_idle(&session).await;
}

#[tokio::test]
async fn promoted_notice_slot_includes_continue_hint() {
    let h = SteerHarness::new(&[("STEER_PROMPT_MS", "200")]);
    h.finish_first_turn().await;
    h.session
        .populate_notice_slot("c1".into(), "Kid One".into());
    h.session.promote_notice_slot();
    wait_idle(&h.session).await;

    let transcript = h.session.read_transcript();
    let notice_row = transcript
        .iter()
        .find(|e| e.kind == NormalizedEventKind::User && e.silent == Some(true))
        .expect("silent notice user row");
    let text = notice_row.text.as_deref().unwrap_or("");
    assert!(text.contains("Kid One is waiting for your reply"), "{text}");
    assert!(text.contains("continue your previous work"), "{text}");
}

/// A first turn can run for hours; a message sent meanwhile is steered into it
/// like into any later turn.
#[tokio::test]
async fn message_sent_during_the_first_turn_is_steered() {
    use vst_agents::json_agent_session::queue::SubmitDelivery;

    let h = SteerHarness::new(&[("STEER_FIRST_MS", "6000")]);
    h.session.enqueue("one".into(), vec![], None);
    h.wait_dispatched().await;

    let r = h.session.submit("two".into(), vec![], None).await;
    assert_eq!(r.delivery, SubmitDelivery::Steered);
    h.session.abort_and_drain();
}

/// "Send now" during the first turn steers; it must not cancel that turn.
#[tokio::test]
async fn send_now_during_the_first_turn_does_not_cancel_it() {
    use vst_agents::json_agent_session::queue::SubmitDelivery;

    let h = SteerHarness::new(&[("STEER_FIRST_MS", "6000")]);
    let first = h.session.enqueue("one".into(), vec![], None);
    h.wait_dispatched().await;

    let r = h
        .session
        .submit_send_now(vst_agents::json_agent_session::queue::SubmitSpec {
            message: "two".into(),
            ..Default::default()
        })
        .await;
    assert_eq!(r.delivery, SubmitDelivery::Steered);
    assert_eq!(h.session.active_turn_id(), Some(first.turn_id));
    h.session.abort_and_drain();
}

/// A head whose steer failed must not block later messages until the turn ends:
/// the next message retries it. A turn sent with `queue: true` is never steered.
#[tokio::test]
async fn a_new_message_retries_a_stuck_head_but_never_an_explicitly_queued_one() {
    // Refuses every attempt for the first message: the instant one and three
    // retries of the queued head.
    let h = SteerHarness::new(&[("STEER_FIRST_MS", "6000"), ("STEER_REJECT_FIRST", "4")]);
    h.session.enqueue("one".into(), vec![], None);
    h.wait_dispatched().await;
    h.session.submit("two".into(), vec![], None).await;
    sleep_ms(600).await;
    assert!(h.steered().is_empty());

    h.session
        .enqueue_full(vst_agents::json_agent_session::queue::EnqueueSpec {
            message: "queued on purpose".into(),
            no_steer: true,
            ..Default::default()
        });
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while h.steered().is_empty() {
            sleep_ms(10).await;
        }
    })
    .await
    .expect("any newly queued message retries the stuck head");
    h.session.submit("three".into(), vec![], None).await;
    sleep_ms(300).await;
    assert_eq!(h.steered(), vec!["two".to_string()]);
    assert_eq!(h.session.get_meta().queue_depth, 2);
    h.session.abort_and_drain();
}

/// A message held back by an approval card is steered once the card closes,
/// even when nobody answered it (withdrawn, or switched to Auto-approve).
#[tokio::test]
async fn closing_a_permission_card_steers_the_waiting_message() {
    use vst_agents::permissions::{BrokerOption, BrokerOptionKind, BrokerRequest, HandleResult};

    let h = SteerHarness::new(&[("STEER_FIRST_MS", "6000")]);
    h.session.enqueue("one".into(), vec![], None);
    h.wait_dispatched().await;
    // Ask from here on, so the request below opens a card.
    let mut project = common::make_project("p1");
    project.direct_sessions.push(common::make_session("s1"));
    h.store.add_project(project).await.unwrap();
    h.store
        .set_session_permission_choice("s1", vst_types::PermissionChoice::Ask)
        .await
        .unwrap();
    let broker = h.session.permission_broker();
    let HandleResult::Pending { request_id, .. } = broker
        .register(BrokerRequest {
            tool_call_id: "tc".into(),
            kind: None,
            title: "run".into(),
            preview: None,
            options: vec![BrokerOption {
                option_id: "allow_once".into(),
                kind: BrokerOptionKind::AllowOnce,
            }],
        })
        .await
    else {
        panic!("expected an open card");
    };
    h.session.submit("two".into(), vec![], None).await;
    sleep_ms(300).await;
    assert!(h.steered().is_empty());

    assert!(broker.withdraw(&request_id));
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while h.steered().is_empty() {
            sleep_ms(10).await;
        }
    })
    .await
    .expect("the waiting message is steered");
    h.session.abort_and_drain();
}
