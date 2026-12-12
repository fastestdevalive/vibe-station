//! Plan pipeline contract (chat-ui-polish Phase 1, Track A): `plan` rows are
//! persisted only on change, `SessionMeta.plan` is the projection of the newest
//! top-level plan row, subagent plans never project, the out-of-band path never
//! opens a burst or a lifecycle window, and live == rebuilt.

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    ContentBlock, ContentChunk, Plan, PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionUpdate,
    TextContent,
};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;
use vst_agents::json_agent_session::meta::{build_meta_from_transcript, MetaOptions};
use vst_agents::json_agent_session::{JsonAgentSession, JsonAgentSessionOptions};
use vst_agents::normalize::normalize_session_update;
use vst_agents::plugin::{
    AgentPlugin, ComposePromptInput, ComposePromptResult, LaunchConfig, ListModelsResult,
    PromptDelivery, ReadySignal, TurnContext, TurnInput,
};
use vst_agents::tool_call_tracker::MergedToolCall;
use vst_types::{
    Broadcaster, Channel, NormalizedEvent, NormalizedEventKind, NormalizedEventProvider,
    PlanEntryRecord, PlanEntryState, ServerEvent, ToolStatus,
};

const ACP: &str = "acp-x";

/// No-op plugin whose `plan_from_tool` reads a `todo_mock` tool's `input.todos`.
struct MockPlugin;

impl AgentPlugin for MockPlugin {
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
    fn get_environment(&self, _cfg: &LaunchConfig) -> BTreeMap<String, String> {
        BTreeMap::new()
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
    fn plan_from_tool(&self, call: &MergedToolCall) -> Option<Vec<PlanEntryRecord>> {
        if call.name.as_deref() != Some("todo_mock") || call.status != Some(ToolStatus::Completed) {
            return None;
        }
        let todos = call.input.as_ref()?.get("todos")?.as_array()?;
        Some(
            todos
                .iter()
                .filter_map(|t| {
                    Some(PlanEntryRecord {
                        content: t.get("content")?.as_str()?.to_string(),
                        status: PlanEntryState::Pending,
                        priority: None,
                    })
                })
                .collect(),
        )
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
                _ = tokio::time::sleep(Duration::from_millis(30)) => {
                    let mut ev = NormalizedEvent::default();
                    ev.kind = NormalizedEventKind::Result;
                    let _ = tx.send(ev);
                }
            }
        });
        rx
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    _home: vst_agents::home::HomeGuard,
    session: JsonAgentSession,
    rx: broadcast::Receiver<ServerEvent>,
    messages: Arc<Mutex<Vec<NormalizedEvent>>>,
}

fn build(dir: &std::path::Path, tx: broadcast::Sender<ServerEvent>) -> JsonAgentSession {
    let store_handle = vst_store::StoreHandle::open(dir.join("vibe-station.db")).unwrap();
    JsonAgentSession::new(JsonAgentSessionOptions {
        project: common::make_project("p1"),
        worktree: None,
        session: common::make_session("s1"),
        plugin: Arc::new(MockPlugin),
        daemon_port: 0,
        cli: NormalizedEventProvider::Claude,
        model: None,
        mode_id: None,
        mode_name: None,
        store_handle,
        broadcaster: Broadcaster(tx),
    })
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let home = vst_agents::home::with_home(dir.path().to_path_buf());
    let (tx, rx) = broadcast::channel(256);
    let session = build(dir.path(), tx);
    let messages = Arc::new(Mutex::new(Vec::new()));
    let m = Arc::clone(&messages);
    session
        .stream()
        .on_message(Box::new(move |ev| m.lock().unwrap().push(ev.clone())));
    Fixture {
        _dir: dir,
        _home: home,
        session,
        rx,
        messages,
    }
}

fn entry(content: &str, status: PlanEntryStatus) -> PlanEntry {
    PlanEntry::new(content, PlanEntryPriority::Medium, status)
}

fn plan_update(items: &[(&str, PlanEntryStatus)]) -> SessionUpdate {
    SessionUpdate::Plan(Plan::new(
        items.iter().map(|(c, s)| entry(c, s.clone())).collect(),
    ))
}

fn plan_event(update: &SessionUpdate, session: &JsonAgentSession) -> NormalizedEvent {
    let mut ev = normalize_session_update(update, ACP, NormalizedEventProvider::Claude, None)
        .expect("plan maps");
    ev.session_id = session.get_meta().session_id;
    ev
}

fn plan_rows(session: &JsonAgentSession) -> Vec<NormalizedEvent> {
    session
        .read_transcript()
        .into_iter()
        .filter(|e| e.kind == NormalizedEventKind::Plan)
        .collect()
}

fn text_update(text: &str) -> SessionUpdate {
    SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(TextContent::new(
        text,
    ))))
}

async fn settle_events(rx: &mut broadcast::Receiver<ServerEvent>) -> Vec<ServerEvent> {
    tokio::time::sleep(Duration::from_millis(150)).await;
    let mut out = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        out.push(ev);
    }
    out
}

fn lifecycle_events(evs: &[ServerEvent]) -> usize {
    evs.iter()
        .filter(|e| matches!(e, ServerEvent::SessionState { .. }))
        .count()
}

const A: &[(&str, PlanEntryStatus)] = &[
    ("one", PlanEntryStatus::Pending),
    ("two", PlanEntryStatus::Pending),
];

#[tokio::test]
async fn in_band_plan_is_projected_and_identical_resend_is_dropped() {
    let fx = fixture();
    let s = &fx.session;
    let upd = plan_update(A);

    let mut ev = plan_event(&upd, s);
    s.handle_event(&mut ev).await;
    let meta = s.get_meta().plan.expect("plan projected");
    assert_eq!(meta.entries.len(), 2);
    assert_eq!(meta.event_id, ev.id);
    assert_eq!(plan_rows(s).len(), 1);

    // Identical re-send: no row, no extra message, projection unchanged.
    let before_msgs = fx.messages.lock().unwrap().len();
    let mut again = plan_event(&upd, s);
    s.handle_event(&mut again).await;
    assert_eq!(plan_rows(s).len(), 1);
    assert_eq!(fx.messages.lock().unwrap().len(), before_msgs);
    assert_eq!(s.get_meta().plan.unwrap().event_id, ev.id);

    // A change persists a new row and moves the projection.
    let mut changed = plan_event(
        &plan_update(&[
            ("one", PlanEntryStatus::Completed),
            ("two", PlanEntryStatus::Pending),
        ]),
        s,
    );
    s.handle_event(&mut changed).await;
    assert_eq!(plan_rows(s).len(), 2);
    let p = s.get_meta().plan.unwrap();
    assert_eq!(p.event_id, changed.id);
    assert_eq!(p.entries[0].status, PlanEntryState::Completed);
}

#[tokio::test]
async fn persist_failure_skips_projection_and_broadcast() {
    let fx = fixture();
    let s = &fx.session;
    s.fail_store_opens_for_test();
    let mut ev = plan_event(&plan_update(A), s);
    s.handle_event(&mut ev).await;
    assert!(
        s.get_meta().plan.is_none(),
        "unpersisted plan must not project"
    );
    assert!(
        fx.messages
            .lock()
            .unwrap()
            .iter()
            .all(|e| e.kind != NormalizedEventKind::Plan),
        "unpersisted plan must not be emitted"
    );
}

#[tokio::test]
async fn subagent_plan_is_persisted_deduped_but_never_projected() {
    let fx = fixture();
    let s = &fx.session;
    let mut top = plan_event(&plan_update(A), s);
    s.handle_event(&mut top).await;

    let sub_update = plan_update(&[("sub", PlanEntryStatus::InProgress)]);
    for _ in 0..2 {
        let mut sub = plan_event(&sub_update, s);
        sub.parent_tool_use_id = Some("toolu_parent".into());
        s.handle_event(&mut sub).await;
    }
    let rows = plan_rows(s);
    assert_eq!(
        rows.len(),
        2,
        "top-level + ONE subagent row (deduped per parent)"
    );
    assert_eq!(rows[1].parent_tool_use_id.as_deref(), Some("toolu_parent"));
    let p = s.get_meta().plan.unwrap();
    assert_eq!(
        p.event_id, top.id,
        "subagent plan must not replace meta.plan"
    );

    // A different parent with the same entries is its own memo slot.
    let mut other = plan_event(&sub_update, s);
    other.parent_tool_use_id = Some("toolu_other".into());
    s.handle_event(&mut other).await;
    assert_eq!(plan_rows(s).len(), 3);
}

#[tokio::test]
async fn out_of_band_plan_without_burst_opens_nothing() {
    let mut fx = fixture();
    let s = &fx.session;
    s.ingest_out_of_band_update(&plan_update(A), ACP, None);

    let evs = s.read_transcript();
    assert_eq!(evs.len(), 1, "no 'resumed work' marker, just the plan row");
    assert_eq!(evs[0].kind, NormalizedEventKind::Plan);
    assert_eq!(evs[0].turn_id, None, "no burst was open");
    assert!(s.get_meta().plan.is_some());

    // No lifecycle write was triggered by the plan.
    let seen = settle_events(&mut fx.rx).await;
    assert_eq!(lifecycle_events(&seen), 0, "plan must not touch lifecycle");

    // It did not open a burst: the next text starts a NEW one (marker first).
    s.ingest_out_of_band_update(&text_update("later"), ACP, None);
    let kinds: Vec<_> = s.read_transcript().iter().map(|e| e.kind).collect();
    assert_eq!(
        kinds,
        vec![
            NormalizedEventKind::Plan,
            NormalizedEventKind::Status,
            NormalizedEventKind::Text
        ]
    );
}

#[tokio::test]
async fn out_of_band_plan_inside_an_open_burst_joins_it_without_a_second_marker() {
    let fx = fixture();
    let s = &fx.session;
    s.ingest_out_of_band_update(&text_update("a"), ACP, None);
    s.ingest_out_of_band_update(&plan_update(A), ACP, None);

    let evs = s.read_transcript();
    let statuses = evs
        .iter()
        .filter(|e| e.kind == NormalizedEventKind::Status)
        .count();
    assert_eq!(statuses, 1, "the plan adds no second burst marker");
    let text_turn = evs
        .iter()
        .find(|e| e.kind == NormalizedEventKind::Text)
        .unwrap()
        .turn_id
        .clone();
    let plan_row = evs
        .iter()
        .find(|e| e.kind == NormalizedEventKind::Plan)
        .unwrap();
    assert_eq!(
        plan_row.turn_id, text_turn,
        "plan joins the open burst's turn"
    );
    assert!(s.get_meta().plan.is_some());
}

#[tokio::test]
async fn clear_plan_appends_one_empty_row_only_when_a_plan_is_set() {
    let fx = fixture();
    let s = &fx.session;

    s.clear_plan();
    assert_eq!(plan_rows(s).len(), 0, "no prior plan => no row");

    let mut ev = plan_event(&plan_update(A), s);
    s.handle_event(&mut ev).await;
    s.clear_plan();
    assert!(s.get_meta().plan.is_none());
    let rows = plan_rows(s);
    assert_eq!(rows.len(), 2);
    let last = rows.last().unwrap();
    assert_eq!(last.plan_entries, Some(vec![]));
    assert_eq!(last.turn_id, None);

    s.clear_plan();
    assert_eq!(plan_rows(s).len(), 2, "second clear adds nothing");

    // The memo was reset: the same plan again is persisted afresh.
    let mut again = plan_event(&plan_update(A), s);
    s.handle_event(&mut again).await;
    assert_eq!(plan_rows(s).len(), 3);
    assert!(s.get_meta().plan.is_some());
}

#[tokio::test]
async fn an_empty_plan_event_clears_and_is_not_persisted_when_nothing_is_set() {
    let fx = fixture();
    let s = &fx.session;
    let mut empty = plan_event(&plan_update(&[]), s);
    s.handle_event(&mut empty).await;
    assert_eq!(plan_rows(s).len(), 0);

    let mut ev = plan_event(&plan_update(A), s);
    s.handle_event(&mut ev).await;
    let mut empty = plan_event(&plan_update(&[]), s);
    s.handle_event(&mut empty).await;
    assert!(s.get_meta().plan.is_none());
    assert_eq!(plan_rows(s).len(), 2);
}

async fn wait_idle(s: &JsonAgentSession) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            s.settled().await;
            let m = s.get_meta();
            if m.queue_depth == 0 && m.active_turn_id.is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("session settles");
}

#[tokio::test]
async fn fork_with_a_prior_plan_clears_it_and_without_one_adds_no_row() {
    // No prior plan. (Scoped: `with_home` guards are process-global, so two
    // fixtures must never be alive at once.)
    {
        let fx = fixture();
        let s = &fx.session;
        let turn = s.enqueue("first".into(), vec![], None, None);
        wait_idle(s).await;
        let vst_agents::json_agent_session::queue::ForkResult::Ok { .. } =
            s.fork_turn(&turn.turn_id, "forked".into(), vec![])
        else {
            panic!("fork ok");
        };
        wait_idle(s).await;
        assert_eq!(
            plan_rows(s).len(),
            0,
            "fork with NO prior plan appends no row"
        );
    }

    // With a prior plan.
    let fx = fixture();
    let s = &fx.session;
    let turn = s.enqueue("first".into(), vec![], None, None);
    wait_idle(s).await;
    let mut ev = plan_event(&plan_update(A), s);
    s.handle_event(&mut ev).await;
    assert!(s.get_meta().plan.is_some());
    let vst_agents::json_agent_session::queue::ForkResult::Ok { .. } =
        s.fork_turn(&turn.turn_id, "forked".into(), vec![])
    else {
        panic!("fork ok");
    };
    assert!(s.get_meta().plan.is_none(), "fork clears the plan");
    wait_idle(s).await;
    assert!(s.get_meta().plan.is_none());
}

#[tokio::test]
async fn restart_seeds_the_projection_and_the_dedupe_memo() {
    let dir = tempfile::tempdir().unwrap();
    let _home = vst_agents::home::with_home(dir.path().to_path_buf());
    let (tx, _rx) = broadcast::channel(64);
    let first = build(dir.path(), tx.clone());
    let mut ev = plan_event(&plan_update(A), &first);
    first.handle_event(&mut ev).await;
    assert_eq!(plan_rows(&first).len(), 1);
    drop(first);

    let second = build(dir.path(), tx);
    let seeded = second.get_meta().plan.expect("seeded from last_meta");
    assert_eq!(seeded.event_id, ev.id);
    let mut dup = plan_event(&plan_update(A), &second);
    second.handle_event(&mut dup).await;
    assert_eq!(
        plan_rows(&second).len(),
        1,
        "identical plan after restart is dropped"
    );
}

#[tokio::test]
async fn a_finished_plan_tool_call_is_ingested_through_the_plugin_hook() {
    let fx = fixture();
    let s = &fx.session;
    let mut use_ev = NormalizedEvent::default();
    use_ev.kind = NormalizedEventKind::ToolUse;
    use_ev.tool_id = Some("t1".into());
    use_ev.tool_name = Some("todo_mock".into());
    use_ev.tool_status = Some(ToolStatus::Pending);
    use_ev.turn_id = Some("turn-1".into());
    let mut use_ev = {
        let mut e = use_ev.clone();
        e.id = "tu1".into();
        e.session_id = "s1".into();
        e
    };
    s.handle_event(&mut use_ev).await;
    assert!(s.get_meta().plan.is_none(), "not finished yet");

    let mut done = NormalizedEvent::default();
    done.id = "tr1".into();
    done.session_id = "s1".into();
    done.kind = NormalizedEventKind::ToolResult;
    done.tool_id = Some("t1".into());
    done.tool_status = Some(ToolStatus::Completed);
    done.tool_input = Some(serde_json::json!({ "todos": [{ "content": "from tool" }] }));
    done.turn_id = Some("turn-1".into());
    s.handle_event(&mut done).await;

    let p = s.get_meta().plan.expect("plan from the tool call");
    assert_eq!(p.entries[0].content, "from tool");
    assert_eq!(p.turn_id.as_deref(), Some("turn-1"));
    assert_eq!(plan_rows(s).len(), 1);
}

#[tokio::test]
async fn live_projection_equals_rebuilt_on_the_claude_fixture() {
    let raw = include_str!("fixtures/plan/claude-acp-0.94.0-enable-todo-tools.jsonl");
    let fx = fixture();
    let s = &fx.session;
    let mut sent = 0usize;
    for line in raw.lines().filter(|l| !l.trim().is_empty()) {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        if v["dir"] != "in" || v["method"] != "session/update" {
            continue;
        }
        if v["update"]["sessionUpdate"] != "plan" {
            continue;
        }
        let update: SessionUpdate = serde_json::from_value(v["update"].clone()).unwrap();
        let mut ev = plan_event(&update, s);
        s.handle_event(&mut ev).await;
        sent += 1;
    }
    assert!(
        sent >= 9,
        "fixture carries the re-sent snapshots, got {sent}"
    );
    let rows = plan_rows(s);
    assert!(
        rows.len() < sent,
        "identical re-sends must be dropped ({} rows for {sent} updates)",
        rows.len()
    );

    let live = s.get_meta().plan.expect("live plan");
    let opts = MetaOptions {
        session_id: "s1".into(),
        cli: "claude".into(),
        mode_id: None,
        mode_name: None,
        model_override: None,
        cwd: None,
        model_overridden: false,
        requested_model: None,
    };
    let rebuilt = build_meta_from_transcript(&opts, &s.read_transcript())
        .plan
        .expect("rebuilt plan");
    assert_eq!(live, rebuilt, "live == build_meta_from_transcript");
    assert_eq!(live.entries.last().unwrap().status, PlanEntryState::Pending);
}
