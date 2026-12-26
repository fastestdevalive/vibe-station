//! Rich Chat activity reporting: every assistant event is proof of life; only
//! the first line of the latest message is captured.

mod common;

use std::sync::{Arc, Mutex};

use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_types::activity::{ActivitySink, ToolActivity};
use vst_types::{Broadcaster, NormalizedEvent, NormalizedEventProvider};

#[derive(Default)]
struct Recorder(
    Mutex<Vec<(String, String)>>,
    Mutex<Vec<ToolActivity>>,
    Mutex<Vec<(String, String)>>,
    Mutex<Vec<String>>,
);

impl ActivitySink for Recorder {
    fn record(&self, home: &vst_types::HomeId, session_id: &str) {
        self.0
            .lock()
            .unwrap()
            .push((home.id().into(), session_id.into()));
    }

    fn record_tool(&self, home: &vst_types::HomeId, session_id: &str, tool: ToolActivity) {
        self.1.lock().unwrap().push(tool);
        self.record(home, session_id);
    }

    fn record_line(&self, home: &vst_types::HomeId, session_id: &str, line: String) {
        self.3.lock().unwrap().push(line);
        self.record(home, session_id);
    }

    fn turn_ended(&self, home: &vst_types::HomeId, session_id: &str) {
        self.2
            .lock()
            .unwrap()
            .push((home.id().into(), session_id.into()));
    }
}

fn live_session(home: &std::path::Path) -> JsonAgentSession {
    let store_handle =
        vst_store::StoreHandle::open(home.join("vibe-station.db")).expect("open store");
    let (tx, _rx) = tokio::sync::broadcast::channel(64);
    let mut session = common::make_session("sess-act-1");
    session.home = vst_types::HomeId::Project("p1".into());
    JsonAgentSession::new(JsonAgentSessionOptions {
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session,
        plugin: Arc::new(vst_agents::claude::create_claude_plugin()),
        daemon_port: 0,
        cli: NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: Broadcaster(tx),
    })
}

fn event(kind: &str, role: &str, text: Option<&str>) -> NormalizedEvent {
    serde_json::from_value(serde_json::json!({
        "id": format!("e-{kind}-{}", text.unwrap_or("")),
        "sessionId": "sess-act-1",
        "ts": "2026-10-21T00:00:00.000Z",
        "provider": "claude",
        "kind": kind,
        "role": role,
        "text": text,
        "turnId": "t1",
    }))
    .unwrap()
}

#[tokio::test]
async fn assistant_events_report_activity() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let session = live_session(dir.path());
    let rec = Arc::new(Recorder::default());
    session.attach_activity_sink(rec.clone());

    session
        .handle_event(&mut event("text", "assistant", Some("Hello\nWor")))
        .await;
    session
        .handle_event(&mut event("text", "assistant", Some("ld")))
        .await;
    {
        let calls = rec.0.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0], ("p1".to_string(), "sess-act-1".to_string()));
    }

    session
        .handle_event(&mut event("tool_use", "assistant", None))
        .await;
    assert_eq!(rec.0.lock().unwrap().len(), 3);

    session
        .handle_event(&mut event("text", "assistant", Some("Next")))
        .await;
    assert_eq!(rec.0.lock().unwrap().len(), 4);

    // User events never report activity.
    let before = rec.0.lock().unwrap().len();
    session
        .handle_event(&mut event("user", "user", Some("hi")))
        .await;
    assert_eq!(rec.0.lock().unwrap().len(), before);
}

fn tool_event(
    kind: &str,
    id: &str,
    name: Option<&str>,
    input: serde_json::Value,
) -> NormalizedEvent {
    serde_json::from_value(serde_json::json!({
        "id": format!("e-{kind}-{id}"),
        "sessionId": "sess-act-1",
        "ts": "2026-10-21T00:00:00.000Z",
        "provider": "claude",
        "kind": kind,
        "role": "assistant",
        "toolId": id,
        "toolName": name,
        "toolInput": input,
        "turnId": "t1",
    }))
    .unwrap()
}

#[tokio::test]
async fn tool_use_reports_tool_and_late_input_refines_detail() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let session = live_session(dir.path());
    let rec = Arc::new(Recorder::default());
    session.attach_activity_sink(rec.clone());

    // ACP: title-only tool_use with empty input, then the refined input.
    session
        .handle_event(&mut tool_event(
            "tool_use",
            "t1",
            Some("Read"),
            serde_json::json!({}),
        ))
        .await;
    session
        .handle_event(&mut tool_event(
            "tool_result",
            "t1",
            None,
            serde_json::json!({"file_path": "/repo/README.md"}),
        ))
        .await;
    // A different tool id never refines the current tool.
    session
        .handle_event(&mut tool_event(
            "tool_result",
            "other",
            None,
            serde_json::json!({"file_path": "/repo/zzz.md"}),
        ))
        .await;
    let tools = rec.1.lock().unwrap().clone();
    assert_eq!(
        tools,
        vec![
            ToolActivity {
                name: "Read".into(),
                detail: None
            },
            ToolActivity {
                name: "Read".into(),
                detail: Some("README.md".into())
            },
        ]
    );
}

#[tokio::test]
async fn rich_chat_stamps_turn_ended_only_on_non_background_working_to_waiting() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let session = live_session(dir.path());
    let rec = Arc::new(Recorder::default());
    session.attach_activity_sink(rec.clone());

    // 1. Working(None) -> WaitingForHuman(None) stamps turn_ended.
    session.set_last_written_for_test(vst_types::LifecycleState::Working);
    session.set_turn_end_unannounced_for_test(true);
    session.reconcile_lifecycle_for_test().await;
    assert_eq!(
        rec.2.lock().unwrap().as_slice(),
        &[("p1".to_string(), "sess-act-1".to_string())]
    );

    // 2. WaitingForHuman -> Idle via demote_stale never stamps turn_ended.
    rec.2.lock().unwrap().clear();
    let store = vst_store::StoreHandle::open(dir.path().join("vibe-station.db")).unwrap();
    let p = common::make_project("p1");
    let mut s = common::make_session("sess-act-1");
    s.home = vst_types::HomeId::Project("p1".into());
    s.lifecycle.state = vst_types::LifecycleState::WaitingForHuman;
    s.lifecycle.last_transition_at = "2026-10-21T00:00:00.000Z".into();
    let mut p = p;
    p.direct_sessions.push(s);
    store.add_project(p).await.unwrap();
    let _ = session.demote_stale("2026-10-21T00:00:00.000Z").await;
    assert!(rec.2.lock().unwrap().is_empty());

    // 3. Background settled (Working(background) -> WaitingForHuman(background-settled))
    //    never stamps turn_ended.
    let mut bg_ev = event("text", "assistant", Some("bg"));
    session.handle_event(&mut bg_ev).await;
    session.reconcile_lifecycle_for_test().await;
    assert!(rec.2.lock().unwrap().is_empty());

    // 4. Boot sweep never stamps turn_ended.
    let (tx, mut rx) = tokio::sync::broadcast::channel(16);
    let bc = Broadcaster(tx);
    let _ = vst_agents::json_agent_session::boot_sweep::sweep_stale_background_working(&store, &bc)
        .await;
    while let Ok(ev) = rx.try_recv() {
        assert!(!matches!(
            ev,
            vst_types::ServerEvent::SessionActivity { .. }
        ));
    }
}

#[tokio::test]
async fn the_line_follows_the_latest_message() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let session = live_session(dir.path());
    let rec = Arc::new(Recorder::default());
    session.attach_activity_sink(rec.clone());

    // `(kind, text, messageId, turnId, parentToolUseId)`, then the line after it.
    type Step = (
        &'static str,
        &'static str,
        Option<&'static str>,
        &'static str,
        Option<&'static str>,
    );
    let steps: [(Step, &str); 14] = [
        // Split deltas, without ids.
        (("text", "## Look", None, "t1", None), "Look"),
        (("text", "ing", None, "t1", None), "Looking"),
        // A tool call starts a new message; a subagent's events change nothing.
        (("tool_use", "", None, "t1", None), ""),
        (("text", "Found it", None, "t1", None), "Found it"),
        (("tool_use", "", None, "t1", Some("sub")), ""),
        (("text", "nested", None, "t1", Some("sub")), ""),
        (("text", " now", None, "t1", None), "Found it now"),
        // So does a plan.
        (("plan", "", None, "t1", None), ""),
        (("text", "Planned", None, "t1", None), "Planned"),
        // A notice, then the reply.
        (("text", "Model changed", None, "t2", None), "Model changed"),
        (("text", "Reply", Some("m1"), "t2", None), "Reply"),
        // Reply, notice, reply continues.
        (("text", "Heads up", None, "t2", None), ""),
        (("text", " done", Some("m1"), "t2", None), "Reply done"),
        // Once ids were seen, id-less text never takes the line, even first in a turn.
        (("text", "Warning: metadata", None, "t3", None), ""),
    ];
    for ((kind, text, message, turn, parent), want) in steps {
        let mut ev = event(kind, "assistant", (!text.is_empty()).then_some(text));
        ev.native_message_id = message.map(str::to_string);
        ev.turn_id = Some(turn.into());
        ev.parent_tool_use_id = parent.map(str::to_string);
        let before = rec.3.lock().unwrap().len();
        session.handle_event(&mut ev).await;
        let lines = rec.3.lock().unwrap();
        let got = lines.get(before).map_or("", String::as_str);
        assert_eq!(got, want, "{kind} {text:?}");
    }
}
