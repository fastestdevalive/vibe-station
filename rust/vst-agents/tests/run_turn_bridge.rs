//! Behavior contract for the `run_turn` bridge — ports
//! `daemon/src/agent-plugins/{claude,cursor,opencode,agy}.ts`'s `runTurn` /
//! `runTurnAcp` and `services/spawn.ts`'s `TurnInput`/`TurnContext`.
//!
//! The ACP turn is driven over the shared free function
//! [`vst_agents::acp_run_turn::run_turn_acp`] (NOT duplicated per plugin, as
//! the TS does 4x), parameterized by a per-plugin [`RunTurnAcpParams`]. Each
//! plugin's [`AgentPlugin::run_turn`] is a thin wrapper that spawns
//! `run_turn_acp` and returns an `mpsc::UnboundedReceiver<NormalizedEvent>`.
//!
//! The frozen `AcpTransport` trait is NOT dyn-compatible (it uses `impl
//! Future` return types), so `TurnContext.get_acp_connection` returns the
//! concrete [`AcpConnection`] and tests drive a real connection against the
//! fake NDJSON agent (`fixtures/fakeAcpAgent.mjs`), exactly like
//! `tests/acp_transport.rs`.

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use agent_client_protocol::schema::v1::ContentBlock;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use vst_agents::acp_connection::{AcpConnection, AcpLaunchSpec};
use vst_agents::acp_run_turn::{run_turn_acp, RunTurnAcpParams};
use vst_agents::acp_transport::{AcpTransport, AcpTransportError};
use vst_agents::plugin::{AgentPlugin, GetAcpConnection, TurnContext, TurnInput};
use vst_types::{NormalizedEvent, NormalizedEventKind, NormalizedEventProvider};

fn fake_agent() -> String {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    dir.join("tests/fixtures/fakeAcpAgent.mjs")
        .to_string_lossy()
        .into_owned()
}

fn spec_for(mode: &str) -> AcpLaunchSpec {
    AcpLaunchSpec {
        command: "node".to_string(),
        args: vec![fake_agent()],
        cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        env: HashMap::from([("FAKE_ACP_MODE".to_string(), mode.to_string())]),
        initialize_timeout_ms: None,
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    }
}

/// Build a `TurnContext` whose `get_acp_connection` creates a real
/// `AcpConnection` from the given spec, ESTABLISHES the ACP session
/// (initialize + session/new — the same setup the real JsonAgentSession's
/// `get_or_create_connection` does before handing the ready connection to
/// `run_turn_acp`), and captures a clone (for the test to `dispose`).
fn ctx_with_spec(spec: AcpLaunchSpec) -> (TurnContext, Arc<Mutex<Option<AcpConnection>>>) {
    let captured: Arc<Mutex<Option<AcpConnection>>> = Arc::new(Mutex::new(None));
    let captured2 = Arc::clone(&captured);
    let get_acp_connection: GetAcpConnection = Arc::new(move |given_spec, _enrich| {
        let captured = Arc::clone(&captured2);
        Box::pin(async move {
            let conn = AcpConnection::new(given_spec, None);
            conn.initialize().await?;
            let _sid = conn.new_session(&PathBuf::from("/tmp"), None).await?;
            *captured.lock().unwrap() = Some(conn.clone());
            Ok(conn)
        })
    });
    let _ = spec;
    (
        TurnContext {
            scope_root: PathBuf::from("/tmp/worktree"),
            cwd: PathBuf::from("/tmp/worktree"),
            home: vst_types::SessionHome::Project(common::make_project("p1")),
            worktree: None,
            session: common::make_session("sess-1"),
            turn_id: "turn-1".to_string(),
            chat_id: None,
            model: None,
            system_prompt_file: PathBuf::from("/tmp/sp.md"),
            daemon_port: 0,
            account_dir: None,
            on_spawn: None,
            on_prompt_dispatched: None,
            get_acp_connection,
            permission: vst_types::PermissionLevel::AutoApprove,
        },
        captured,
    )
}

fn base_params(provider: NormalizedEventProvider, mode: &str) -> RunTurnAcpParams {
    let spec = spec_for(mode);
    RunTurnAcpParams {
        provider,
        launch: vst_agents::AcpLaunch {
            spec: spec.clone(),
            enrich: None,
        },
        first_turn_session_init: None,
        build_prompt_blocks: Box::new(|_ctx, input, _system| {
            vec![ContentBlock::Text(
                agent_client_protocol::schema::v1::TextContent::new(input.message.clone()),
            )]
        }),
        prompt_meta: None,
        emit_refusal_error: false,
        stuck_turn_idle_ms: None,
        stuck_turn_cancel_grace_ms: None,
    }
}

fn collect(rx: &mut mpsc::UnboundedReceiver<NormalizedEvent>) -> Vec<NormalizedEvent> {
    let mut out = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        out.push(ev);
    }
    out
}

fn kinds(evs: &[NormalizedEvent]) -> Vec<NormalizedEventKind> {
    evs.iter().map(|e| e.kind).collect()
}

/// Dispose the captured connection (if any) WITHOUT holding the guard across
/// the await — clone the handle out first, then await dispose.
async fn dispose_captured(captured: &Arc<Mutex<Option<AcpConnection>>>) {
    let conn = captured.lock().unwrap().clone();
    if let Some(c) = conn {
        c.dispose().await;
    }
}

fn default_input(first: bool) -> TurnInput {
    TurnInput {
        message: "hello".to_string(),
        attachment_paths: vec![],
        is_first_turn: first,
        skill_invocations: None,
    }
}

/// `run_turn_acp` drains the fake agent's streamed update through normalize
/// and terminates with a `result` event.
#[tokio::test]
async fn run_turn_acp_drains_updates_and_emits_result() {
    let (ctx, captured) = ctx_with_spec(spec_for("normal"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let params = base_params(NormalizedEventProvider::Claude, "normal");
    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    ));
    task.await.unwrap();
    dispose_captured(&captured).await;

    let events = collect(&mut rx);
    assert_eq!(
        kinds(&events),
        vec![
            NormalizedEventKind::Text,
            NormalizedEventKind::Usage,
            NormalizedEventKind::Result
        ],
        "expected one streamed text event, the end-of-turn usage, then a terminal result"
    );
    assert_eq!(events[0].text.as_deref(), Some("hi from fake agent"));
    assert_eq!(events[0].provider, NormalizedEventProvider::Claude);
    let usage = events[2].usage.as_ref().expect("result carries usage");
    assert_eq!(
        (usage.total_tokens, usage.input_tokens, usage.output_tokens),
        (12, 10, 2)
    );
    assert_eq!(events[1].usage.as_ref(), Some(usage));
}

/// The `usage_update` fake-agent mode sends a mid-turn context-window
/// snapshot before any content: the turn must surface a `Usage` event with
/// the window/cost BEFORE the streamed text, and the end-of-turn `Result`
/// must still carry the prompt-response usage (the events.rs merge keeps
/// the window on the live session state).
#[tokio::test]
async fn mid_turn_usage_update_then_result_carries_usage() {
    let (ctx, captured) = ctx_with_spec(spec_for("usage_update"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let params = base_params(NormalizedEventProvider::Claude, "usage_update");
    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    ));
    task.await.unwrap();
    dispose_captured(&captured).await;

    let events = collect(&mut rx);
    assert_eq!(
        kinds(&events),
        vec![
            NormalizedEventKind::Usage,
            NormalizedEventKind::Text,
            NormalizedEventKind::Usage,
            NormalizedEventKind::Result
        ],
        "mid-turn usage_update → Usage event first, then text, then the \
         end-of-turn Usage + Result pair"
    );
    let mid = events[0].usage.as_ref().expect("mid-turn usage set");
    assert_eq!(mid.total_tokens, 12_000, "mid-turn used = context fill");
    assert_eq!(mid.context_window, Some(200_000));
    assert_eq!(mid.cost_usd, Some(0.5));
    let result_usage = events[3].usage.as_ref().expect("result carries usage");
    assert_eq!(
        (
            result_usage.total_tokens,
            result_usage.input_tokens,
            result_usage.output_tokens
        ),
        (12, 10, 2),
        "end-of-turn usage comes from the prompt response"
    );
    assert_eq!(events[2].usage.as_ref(), Some(result_usage));
}

/// On first turn with a claude-style `first_turn_session_init` hook, a
/// `session_init` event surfaces the ACP session id as `agentChatId` BEFORE
/// any streamed content.
#[tokio::test]
async fn first_turn_session_init_surfaces_acp_id_as_agent_chat_id() {
    let (ctx, captured) = ctx_with_spec(spec_for("normal"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut params = base_params(NormalizedEventProvider::Claude, "normal");
    params.first_turn_session_init = Some(Arc::new(|ctx, acp_id| {
        let mut ev = vst_types::NormalizedEvent::default();
        ev.id = "x".into();
        ev.session_id = ctx.session.id.clone();
        ev.ts = "t".into();
        ev.provider = NormalizedEventProvider::Claude;
        ev.kind = NormalizedEventKind::SessionInit;
        ev.agent_chat_id = Some(acp_id.to_string());
        ev
    }));
    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    ));
    task.await.unwrap();
    dispose_captured(&captured).await;

    let events = collect(&mut rx);
    assert_eq!(events[0].kind, NormalizedEventKind::SessionInit);
    assert_eq!(events[0].agent_chat_id.as_deref(), Some("fake-session-1"));
    assert_eq!(
        events[0].session_id, "sess-1",
        "synthetic events use the vibe-station session id, not the ACP id"
    );
}

/// cursor/agy (Option B) surface NO `session_init` on first turn.
#[tokio::test]
async fn option_b_surfaces_no_session_init() {
    let (ctx, captured) = ctx_with_spec(spec_for("normal"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let params = base_params(NormalizedEventProvider::Cursor, "normal"); // first_turn_session_init = None
    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    ));
    task.await.unwrap();
    dispose_captured(&captured).await;

    let events = collect(&mut rx);
    assert!(
        events
            .iter()
            .all(|e| e.kind != NormalizedEventKind::SessionInit),
        "Option B must not surface an ACP session id as agentChatId"
    );
    assert_eq!(events.last().unwrap().kind, NormalizedEventKind::Result);
}

/// A `refusal` stop reason yields a terminal `error` event (claude only).
#[tokio::test]
async fn refusal_emits_error_event() {
    let (ctx, captured) = ctx_with_spec(spec_for("refusal"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut params = base_params(NormalizedEventProvider::Claude, "refusal");
    params.emit_refusal_error = true;
    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(false),
        ctx,
        CancellationToken::new(),
        params,
    ));
    task.await.unwrap();
    dispose_captured(&captured).await;

    let events = collect(&mut rx);
    assert_eq!(events.last().unwrap().kind, NormalizedEventKind::Error);
    assert_eq!(events.last().unwrap().text.as_deref(), Some("turn refused"));
}

/// A transport failure from `get_acp_connection` surfaces as an `error` event.
#[tokio::test]
async fn get_acp_connection_failure_emits_error() {
    let get_acp_connection: GetAcpConnection = Arc::new(|_spec, _enrich| {
        Box::pin(async move {
            Err::<AcpConnection, _>(AcpTransportError::SpawnFailed("boom".to_string()))
        })
    });
    let ctx = TurnContext {
        scope_root: PathBuf::from("/tmp"),
        cwd: PathBuf::from("/tmp"),
        home: vst_types::SessionHome::Project(common::make_project("p1")),
        worktree: None,
        session: common::make_session("sess-1"),
        turn_id: "turn-1".to_string(),
        chat_id: None,
        model: None,
        system_prompt_file: PathBuf::from("/tmp/sp.md"),
        daemon_port: 0,
        account_dir: None,
        on_spawn: None,
        on_prompt_dispatched: None,
        get_acp_connection,
        permission: vst_types::PermissionLevel::AutoApprove,
    };

    let (tx, mut rx) = mpsc::unbounded_channel();
    let params = base_params(NormalizedEventProvider::Claude, "normal");
    tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    ))
    .await
    .unwrap();

    let events = collect(&mut rx);
    assert_eq!(events.last().unwrap().kind, NormalizedEventKind::Error);
}

/// A turn cancelled before it resolves stops cleanly (no `error` event).
#[tokio::test]
async fn cancel_stops_cleanly_without_error() {
    let (ctx, captured) = ctx_with_spec(spec_for("normal"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let cancel = CancellationToken::new();
    let params = base_params(NormalizedEventProvider::Claude, "normal");

    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        cancel.clone(),
        params,
    ));

    // Cancel immediately — the drain loop must stop cleanly (select! races
    // cancel against the stream) without emitting an error event.
    cancel.cancel();
    let _ = task.await;
    dispose_captured(&captured).await;

    let events = collect(&mut rx);
    assert!(
        events.iter().all(|e| e.kind != NormalizedEventKind::Error),
        "a cancelled turn must not emit an error event"
    );
}

/// The stuck-working watchdog: an adapter that streams a few updates then
/// goes fully silent — never resolves `session/prompt`, and (via
/// `prompt_stream_then_hang`, which never observes `session/cancel` either)
/// never even acknowledges the daemon's own cancel. This is the exact shape
/// observed in the field (claude-agent-acp abandoning a turn after mid-turn
/// steering — see docs/STUCK-WORKING-WATCHDOG.md): no result, no error,
/// nothing, forever, from the adapter's side. With the watchdog thresholds
/// cranked down to milliseconds (the same override seam `prompt_timeout_ms`
/// already uses on `AcpLaunchSpec`), `run_turn_acp` must still return with a
/// terminal `result` event well within a bounded time — this is the
/// contract that lets `drain_loop` ever reach its `WaitingForHuman` finally
/// block instead of leaving the session pinned at `working`.
#[tokio::test]
async fn stuck_turn_watchdog_recovers_when_adapter_abandons_the_turn() {
    let mut env = HashMap::new();
    env.insert(
        "FAKE_ACP_MODE".to_string(),
        "prompt_stream_then_hang".to_string(),
    );
    env.insert("PROMPT_STREAM_INTERVAL_MS".to_string(), "5".to_string());
    env.insert("PROMPT_STREAM_COUNT".to_string(), "3".to_string());
    let spec = AcpLaunchSpec {
        command: "node".to_string(),
        args: vec![fake_agent()],
        cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        env,
        initialize_timeout_ms: None,
        // Deliberately not overridden: this test's whole point is that the
        // stuck-turn watchdog — not `do_send_prompt`'s hour-long idle net —
        // is what recovers this turn.
        prompt_timeout_ms: None,
        reap_detached_descendants: false,
        open_tool_idle_timeout_ms: None,
    };
    let (ctx, captured) = ctx_with_spec(spec.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut params = base_params(NormalizedEventProvider::Claude, "prompt_stream_then_hang");
    params.launch.spec = spec;
    params.stuck_turn_idle_ms = Some(50);
    params.stuck_turn_cancel_grace_ms = Some(50);

    let start = std::time::Instant::now();
    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    ));
    task.await
        .expect("run_turn_acp must return, not hang forever, once the adapter abandons the turn");
    let elapsed = start.elapsed();
    dispose_captured(&captured).await;

    assert!(
        elapsed < std::time::Duration::from_secs(5),
        "watchdog must recover well within its configured 50ms+50ms window, took {elapsed:?}"
    );

    let events = collect(&mut rx);
    assert_eq!(
        events.last().map(|e| e.kind),
        Some(NormalizedEventKind::Result),
        "an abandoned, never-cancel-acked turn must still emit a terminal result \
         so drain_loop can reach its WaitingForHuman finally block"
    );
    // The 3 streamed chunks sent before the agent went silent must still
    // have been delivered — the watchdog recovers the turn, it doesn't
    // discard what already streamed.
    assert_eq!(
        events
            .iter()
            .filter(|e| e.kind == NormalizedEventKind::Text)
            .count(),
        3
    );
}

/// Run one turn against the fake agent in `mode` with the stuck-turn watchdog
/// cranked down to `idle_ms` (grace 100 ms) and the given extra fake-agent env;
/// returns the emitted events and the wall-clock duration.
async fn run_watchdog_turn(
    mode: &str,
    idle_ms: u64,
    extra_env: &[(&str, &str)],
) -> (Vec<NormalizedEvent>, std::time::Duration) {
    let mut spec = spec_for(mode);
    // Fail fast (error event) instead of hanging ~60 min if the watchdog breaks.
    spec.prompt_timeout_ms = Some(3000);
    for (k, v) in extra_env {
        spec.env.insert((*k).to_string(), (*v).to_string());
    }
    let (ctx, captured) = ctx_with_spec(spec.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut params = base_params(NormalizedEventProvider::Claude, mode);
    params.launch.spec = spec;
    params.stuck_turn_idle_ms = Some(idle_ms);
    params.stuck_turn_cancel_grace_ms = Some(100);
    let start = std::time::Instant::now();
    run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    )
    .await;
    let elapsed = start.elapsed();
    dispose_captured(&captured).await;
    (collect(&mut rx), elapsed)
}

/// The watchdog must stay quiet while a tool call is open: the agent opens a
/// tool, is silent for 700 ms (7x the 100 ms watchdog window), then completes.
/// If the watchdog had fired it would have cancelled at ~100-200 ms.
#[tokio::test]
async fn stuck_turn_watchdog_stays_quiet_while_a_tool_is_open() {
    let (events, elapsed) =
        run_watchdog_turn("tool_open_then_silent", 100, &[("TOOL_SILENT_MS", "700")]).await;
    assert!(
        elapsed >= std::time::Duration::from_millis(600),
        "turn ended after {elapsed:?}: the watchdog cancelled despite the open tool"
    );
    assert_eq!(
        events.last().map(|e| e.kind),
        Some(NormalizedEventKind::Result)
    );
}

/// Converse: with no tool open, a silent turn IS cut short by the watchdog.
#[tokio::test]
async fn stuck_turn_watchdog_fires_for_a_silent_turn_with_no_tool() {
    let (events, elapsed) = run_watchdog_turn("silent_no_tool", 100, &[]).await;
    assert!(
        elapsed < std::time::Duration::from_secs(5),
        "watchdog must fire, took {elapsed:?}"
    );
    assert_eq!(
        events.last().map(|e| e.kind),
        Some(NormalizedEventKind::Result)
    );
}

/// A live ACP whole-file edit in opencode's real shape — a pending `tool_call`
/// with no content, then a `tool_call_update` carrying the diff — must reach
/// the session already trimmed. This crosses the real boundary the unit tests
/// in `acp_normalize.rs` stop short of: fake adapter → NDJSON JSON-RPC →
/// `AcpConnection` → `run_turn_acp`'s update drain → `normalize_session_update`
/// → the emitted `ToolResult` event. If the daemon ever stops calling
/// `normalize::tool_diffs_from_content` from the live path, this fails while
/// the store/render tests would still pass. It also covers the update branch
/// (the one opencode actually populates) rather than only the initial call.
#[tokio::test]
async fn run_turn_acp_trims_a_whole_file_diff_to_hunks() {
    let (ctx, captured) = ctx_with_spec(spec_for("whole_file_diff"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let params = base_params(NormalizedEventProvider::Claude, "whole_file_diff");
    let task = tokio::spawn(run_turn_acp(
        tx,
        default_input(true),
        ctx,
        CancellationToken::new(),
        params,
    ));
    task.await.unwrap();
    dispose_captured(&captured).await;

    let events = collect(&mut rx);
    assert_eq!(
        kinds(&events),
        vec![
            NormalizedEventKind::ToolUse,
            NormalizedEventKind::ToolResult,
            NormalizedEventKind::Text,
            NormalizedEventKind::Usage,
            NormalizedEventKind::Result
        ],
        "pending tool_call → ToolUse, then the diff-bearing update → ToolResult"
    );

    let call = &events[0];
    assert_eq!(call.tool_id.as_deref(), Some("tc-whole-file"));
    assert!(
        call.tool_diffs.is_none(),
        "the pending call carries no content"
    );

    let result = &events[1];
    assert_eq!(result.tool_id.as_deref(), Some("tc-whole-file"));
    assert_eq!(result.tool_status, Some(vst_types::ToolStatus::Completed));
    let diffs = result
        .tool_diffs
        .as_ref()
        .expect("the whole-file diff must surface as tool_diffs");

    assert_eq!(diffs.len(), 2, "two changed regions => two hunks");
    assert_eq!(
        (diffs[0].old_start, diffs[0].new_start),
        (Some(17), Some(17)),
        "first hunk starts at file line 17 (changed line 20 - 3 context lines)"
    );
    assert_eq!(
        (diffs[1].old_start, diffs[1].new_start),
        (Some(87), Some(87)),
        "second hunk starts at file line 87 (changed line 90 - 3 context lines)"
    );
    assert!(
        diffs.iter().all(|d| d.new_text.len() < 1024),
        "hunks must be ~7 lines, not the whole file"
    );
    assert!(diffs[0].new_text.contains("line 020 CHANGED"));
    assert!(diffs[1].new_text.contains("line 090 CHANGED"));
    assert!(
        !diffs[0].new_text.contains("line 001"),
        "unchanged head of the file must not survive the trim"
    );
}

/// Grok names each prompt with the turn id, which is how a fork finds it again.
#[tokio::test]
async fn only_grok_sends_the_turn_id_with_its_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let cases: [(Box<dyn AgentPlugin>, serde_json::Value); 2] = [
        (
            Box::new(vst_agents::grok::create_grok_plugin()),
            serde_json::json!({ "promptId": "turn-1" }),
        ),
        (
            Box::new(vst_agents::claude::create_claude_plugin()),
            serde_json::Value::Null,
        ),
    ];
    for (plugin, expected) in cases {
        let out = dir.path().join("prompt-meta.json");
        let mut spec = spec_for("normal");
        spec.env.insert(
            "PROMPT_META_OUT_FILE".to_string(),
            out.to_string_lossy().into_owned(),
        );
        let (mut ctx, captured) = ctx_with_spec(spec.clone());
        // The fake agent in place of the plugin's own command.
        let connect = Arc::clone(&ctx.get_acp_connection);
        ctx.get_acp_connection = Arc::new(move |_, enrich| connect(spec.clone(), enrich));
        let mut rx = plugin.run_turn(default_input(false), ctx, CancellationToken::new());
        while rx.recv().await.is_some() {}
        let sent: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
        assert_eq!(sent, expected, "{}", plugin.name());
        dispose_captured(&captured).await;
    }
}
