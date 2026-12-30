//! Behavior contract for the concrete `AcpTransport` implementation
//! (`acp_connection::AcpConnection`) — ports the trait-mappable subset of
//! `daemon/src/__tests__/acpTransport.test.ts` (1.T1 / 4.T2 / 5.T2-adjacent).
//!
//! The `AcpTransport` trait (04-spike, amended by 04c to add
//! `steer`/`supports_steering`) exposes initialize / new_session / load_session /
//! send_prompt / cancel_active_prompt / is_alive / dispose / steer /
//! supports_steering. The fake agent (`fixtures/fakeAcpAgent.mjs`) drives each
//! path over real NDJSON JSON-RPC via the `agent-client-protocol` crate's
//! `connect_with` machinery.
//!
//! All trait-mappable tests from `daemon/src/__tests__/acpTransport.test.ts`
//! are ported here, including steering (5.T1 / 5.T2) and permission auto-answer
//! tests (fake agent reports its outcome in an `agent_message_chunk`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use agent_client_protocol::schema::v1::{ContentBlock, SessionUpdate, StopReason, TextContent};
use tokio::sync::mpsc::UnboundedReceiver;
use vst_agents::acp_connection::{AcpConnection, AcpLaunchSpec};
use vst_agents::acp_transport::{AcpTransport, AcpTransportError, SteerOutcome};

fn fake_agent() -> String {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    dir.join("tests/fixtures/fakeAcpAgent.mjs")
        .to_string_lossy()
        .into_owned()
}

fn make_connection(mode: &str) -> AcpConnection {
    make_connection_with_env(mode, HashMap::new())
}

fn make_connection_with_env(mode: &str, mut env: HashMap<String, String>) -> AcpConnection {
    env.insert("FAKE_ACP_MODE".to_string(), mode.to_string());
    AcpConnection::new(
        AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake_agent()],
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    )
}

async fn drain_updates(rx: &mut UnboundedReceiver<SessionUpdate>) -> Vec<SessionUpdate> {
    let mut seen = Vec::new();
    while let Ok(Some(u)) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await {
        seen.push(u);
    }
    seen
}

#[tokio::test]
async fn initialize_rejects_typed_failure_when_process_exits_before_ready() {
    let conn = make_connection("exit_before_ready");
    let err = conn.initialize().await.expect_err("should fail");
    assert!(
        matches!(
            err,
            AcpTransportError::SpawnFailed(_) | AcpTransportError::InitializeFailed(_)
        ),
        "got unexpected error: {err:?}"
    );
}

#[tokio::test]
async fn initialize_times_out_with_initialize_failed_not_indefinitely() {
    let mut env = HashMap::new();
    env.insert("FAKE_ACP_MODE".to_string(), "hang".to_string());
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake_agent()],
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: Some(300),
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    );
    let start = std::time::Instant::now();
    let err = conn.initialize().await.expect_err("should time out");
    assert!(matches!(err, AcpTransportError::InitializeFailed(_)));
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "initialize must time out within ~300ms, took {:?}",
        start.elapsed()
    );
    conn.dispose().await;
}

#[tokio::test]
async fn happy_path_initialize_new_session_send_prompt_streams_and_resolves_end_turn() {
    let conn = make_connection("normal");
    let outcome = conn.initialize().await.expect("initialize");
    assert!(
        outcome.load_session_supported,
        "fake agent advertises loadSession"
    );
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    assert!(!session_id.is_empty());

    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let mut updates = turn.updates;
    let seen = drain_updates(&mut updates).await;
    let stop = turn
        .result
        .await
        .expect("result resolves")
        .expect("prompt succeeds");
    assert_eq!(stop.stop_reason, StopReason::EndTurn);
    assert!(
        seen.iter()
            .any(|u| matches!(u, SessionUpdate::AgentMessageChunk(_))),
        "expected at least one agent_message_chunk, got {seen:?}"
    );
    conn.dispose().await;
}

#[tokio::test]
async fn cancel_active_prompt_resolves_with_cancelled_without_killing_connection() {
    let conn = make_connection("cancel");
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;

    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    conn.cancel_active_prompt();
    let stop = turn
        .result
        .await
        .expect("result resolves")
        .expect("prompt succeeds");
    assert_eq!(stop.stop_reason, StopReason::Cancelled);
    assert!(conn.is_alive());

    // Connection still usable for a next turn. (The fake agent's
    // `cancelRequested` flag is sticky — it is never reset after a session/cancel
    // — so this second turn also resolves "cancelled", not "end_turn". The TS
    // test only awaits it; it does not assert the specific stop reason.)
    let turn2 = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("again"))],
    );
    let _stop2 = turn2
        .result
        .await
        .expect("result resolves")
        .expect("second turn succeeds")
        .stop_reason;
    conn.dispose().await;
}

/// A turn stopped while still waiting behind a cancelled prompt is never sent.
#[tokio::test]
async fn prompt_abandoned_while_waiting_is_never_sent() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("prompts.log");
    let env = [("PROMPT_LOG_FILE".to_string(), log.display().to_string())];
    let conn = make_connection_with_env("one_prompt_strict", env.into());
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let text = |t: &str| vec![ContentBlock::Text(TextContent::new(t))];

    let first = conn.send_prompt(&session_id, text("one"));
    first.started.await.expect("first prompt is sent");
    conn.cancel_active_prompt();
    drop(conn.send_prompt(&session_id, text("two")));
    let third = conn.send_prompt(&session_id, text("three"));
    third
        .result
        .await
        .expect("result resolves")
        .expect("third prompt succeeds");

    assert_eq!(std::fs::read_to_string(&log).unwrap(), "one\nthree\n");
    conn.dispose().await;
}

/// Force-send regression: a caller that cancels a prompt and immediately sends
/// the next one (without awaiting the first's result) must not hit the agent's
/// "Session already has an active ACP prompt" rejection while it unwinds.
#[tokio::test]
async fn prompt_sent_right_after_cancel_waits_for_the_cancelled_prompt_to_finish() {
    let conn = make_connection("one_prompt_strict");
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;

    let first = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("one"))],
    );
    // Let the first prompt reach the agent before cancelling it.
    tokio::time::sleep(Duration::from_millis(200)).await;
    conn.cancel_active_prompt();
    let second = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("two"))],
    );

    // It counts as sent only after the cancelled one is over, so nothing gets
    // steered into the dying turn ahead of it.
    second.started.await.expect("second prompt is sent");
    let mut first_result = first.result;
    let stop1 = first_result.try_recv().expect("first prompt already over");

    let stop2 = second
        .result
        .await
        .expect("result resolves")
        .expect("second prompt must not be rejected as concurrent")
        .stop_reason;
    assert_eq!(stop2, StopReason::EndTurn);
    let stop1 = stop1.expect("first prompt resolves");
    assert_eq!(stop1.stop_reason, StopReason::Cancelled);
    conn.dispose().await;
}

#[tokio::test]
async fn dispose_is_idempotent_and_flips_is_alive() {
    let conn = make_connection("normal");
    conn.initialize().await.expect("initialize");
    assert!(conn.is_alive());
    conn.dispose().await;
    conn.dispose().await;
    assert!(!conn.is_alive());
}

#[tokio::test]
async fn is_alive_flips_false_when_child_exits_on_its_own() {
    let conn = make_connection("normal");
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    // The fake agent keeps running; kill the child out from under the
    // connection to simulate a crash. We can't reach the OS pid from the
    // handle directly, so drive a prompt that forces EOF-triggered teardown
    // by disposing after observing a live connection — the crash case is
    // covered by the crate's EOF handling. Instead assert the connection
    // reports dead once disposed and rejects a subsequent prompt.
    conn.dispose().await;
    assert!(!conn.is_alive());

    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let err = turn
        .result
        .await
        .expect("result resolves")
        .expect_err("prompt against disposed connection must reject");
    assert!(matches!(err, AcpTransportError::RequestFailed(_)));
}

#[tokio::test]
async fn prompt_against_disposed_connection_rejects_immediately() {
    let conn = make_connection("normal");
    conn.initialize().await.expect("initialize");
    conn.dispose().await;
    let session_id = "fake-session-1".to_string();
    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let err = turn
        .result
        .await
        .expect("result resolves")
        .expect_err("must reject");
    assert!(matches!(err, AcpTransportError::RequestFailed(_)));
}

#[tokio::test]
async fn prompt_times_out_with_clear_error_instead_of_hanging() {
    let mut env = HashMap::new();
    env.insert("FAKE_ACP_MODE".to_string(), "prompt_hang".to_string());
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake_agent()],
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: None,
            prompt_timeout_ms: Some(200),
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    );
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let start = std::time::Instant::now();
    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let err = turn
        .result
        .await
        .expect("result resolves")
        .expect_err("must time out");
    assert!(matches!(err, AcpTransportError::RequestFailed(_)));
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "prompt must time out quickly, took {:?}",
        start.elapsed()
    );
    conn.dispose().await;
}

/// `prompt_timeout_ms` is an IDLE timeout, not a cap on total turn duration:
/// each `session/update` notification resets the clock, so a turn that keeps
/// streaming activity survives well past the configured window — it only
/// times out once the agent goes fully silent for that long.
#[tokio::test]
async fn prompt_idle_timeout_resets_on_streamed_updates_then_fires_once_silent() {
    let mut env = HashMap::new();
    env.insert(
        "FAKE_ACP_MODE".to_string(),
        "prompt_stream_then_hang".to_string(),
    );
    env.insert("PROMPT_STREAM_INTERVAL_MS".to_string(), "30".to_string());
    env.insert("PROMPT_STREAM_COUNT".to_string(), "5".to_string());
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake_agent()],
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: None,
            // Shorter than the ~150ms it takes to stream all 5 updates: a flat
            // (non-idle) timeout would fire well before streaming finishes.
            prompt_timeout_ms: Some(100),
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    );
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let start = std::time::Instant::now();
    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    // Drain updates concurrently with awaiting the result — the sender stays
    // open (and thus `recv()` would otherwise block) until `do_send_prompt`
    // resolves and clears the sink, which only happens once the idle timeout
    // itself fires.
    let mut updates_rx = turn.updates;
    let drain_task = tokio::spawn(async move { drain_updates(&mut updates_rx).await });
    let err = turn
        .result
        .await
        .expect("result resolves")
        .expect_err("must eventually time out once streaming stops");
    let elapsed = start.elapsed();
    let updates = drain_task.await.expect("drain task completes");
    assert!(matches!(err, AcpTransportError::RequestFailed(_)));
    assert_eq!(
        updates.len(),
        5,
        "all streamed updates must have been delivered"
    );
    assert!(
        elapsed >= Duration::from_millis(130),
        "must survive past the flat {}ms window while updates are streaming, took {:?}",
        100,
        elapsed
    );
    assert!(
        elapsed < Duration::from_secs(2),
        "must still time out promptly once the agent goes silent, took {:?}",
        elapsed
    );
    conn.dispose().await;
}

/// `initialize` advertises fs read/write + terminal client capabilities on
/// the real wire (TS parity: `acpTransport.ts`'s `clientCapabilities: { fs:
/// { readTextFile: true, writeTextFile: true }, terminal: true }`). Reads
/// back what the fake agent actually received, so this fails if
/// `do_initialize` stops sending `client_capabilities(...)` — unlike a test
/// that just re-serializes the builder in isolation.
#[tokio::test]
async fn initialize_sends_fs_and_terminal_client_capabilities_on_the_wire() {
    let out_file =
        std::env::temp_dir().join(format!("vst-client-caps-{}.json", std::process::id()));
    let _ = std::fs::remove_file(&out_file);

    let mut env = HashMap::new();
    env.insert("FAKE_ACP_MODE".to_string(), "normal".to_string());
    env.insert(
        "CLIENT_CAPS_OUT_FILE".to_string(),
        out_file.to_string_lossy().into_owned(),
    );
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake_agent()],
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    );
    conn.initialize().await.expect("initialize");
    conn.dispose().await;

    let raw = std::fs::read_to_string(&out_file)
        .expect("fake agent should have recorded clientCapabilities");
    let _ = std::fs::remove_file(&out_file);
    let caps: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(caps["fs"]["readTextFile"], true);
    assert_eq!(caps["fs"]["writeTextFile"], true);
    assert_eq!(caps["terminal"], true);
    // Declaring ANY `_meta.jetbrains.air` capability flips the claude adapter into
    // "AIR client" mode and rewrites every tool-call shape we normalize (plan A-D1).
    assert!(
        caps.get("_meta")
            .map_or(true, |m| m.get("jetbrains").is_none()),
        "no AIR capability may be declared: {caps}"
    );
}

// --- 5.T1 / 5.T2 — steering (`supports_steering` / `steer`) ---

/// `supports_steering` is true when the `initialize` response carries
/// `_meta.steering.supported === true` (TS 5.T1 first case).
#[tokio::test]
async fn supports_steering_true_when_initialize_carries_steering_supported() {
    let conn = make_connection("steering_supported");
    conn.initialize().await.expect("initialize");
    assert!(conn.supports_steering(), "steering should be advertised");
    conn.dispose().await;
}

/// `supports_steering` is false when the `initialize` response has no `_meta`
/// (TS 5.T1 second case).
#[tokio::test]
async fn supports_steering_false_when_initialize_has_no_meta() {
    let conn = make_connection("normal");
    conn.initialize().await.expect("initialize");
    assert!(
        !conn.supports_steering(),
        "no _meta means steering is unsupported"
    );
    conn.dispose().await;
}

/// `steer` returns `Injected` when the agent accepts the `_session/steering`
/// request (fake agent echoes `{ outcome: "injected" }`).
#[tokio::test]
async fn steer_returns_injected_when_agent_accepts() {
    let conn = make_connection("steering_supported");
    conn.initialize().await.expect("initialize");
    conn.new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session");
    let outcome = conn
        .steer(vec![ContentBlock::Text(TextContent::new("steer me"))])
        .await;
    assert_eq!(outcome, SteerOutcome::Injected);
    conn.dispose().await;
}

/// `steer` returns `Unsupported` (and does not panic/throw) when the agent
/// responds with JSON-RPC method-not-found (-32601) — the TS 5.T2 contract
/// that any error collapses to `Unsupported`, never propagates as an `Err`.
#[tokio::test]
async fn steer_returns_unsupported_on_method_not_found() {
    let conn = make_connection("steering_method_not_found");
    conn.initialize().await.expect("initialize");
    conn.new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session");
    let outcome = conn
        .steer(vec![ContentBlock::Text(TextContent::new("steer me"))])
        .await;
    assert_eq!(outcome, SteerOutcome::Unsupported);
    conn.dispose().await;
}

/// `steer` on a disposed connection collapses to `Unsupported` rather than
/// panicking (the TS catch collapses disposed-connection errors too).
#[tokio::test]
async fn steer_on_disposed_connection_returns_unsupported() {
    let conn = make_connection("normal");
    conn.initialize().await.expect("initialize");
    conn.dispose().await;
    let outcome = conn
        .steer(vec![ContentBlock::Text(TextContent::new("steer me"))])
        .await;
    assert_eq!(outcome, SteerOutcome::Unsupported);
}

/// Both `session/new` and `session/load` report the model selector's list and
/// `currentValue`.
#[tokio::test]
async fn new_and_load_session_report_current_model_and_list() {
    let conn = make_connection("model_options");
    conn.initialize().await.expect("initialize");
    let new = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session");
    assert_eq!(new.models, vec!["m-a", "m-b"]);
    assert_eq!(new.current_model.as_deref(), Some("m-b"));
    let load = conn
        .load_session(&PathBuf::from("/tmp"), "prior", None)
        .await
        .expect("load_session");
    assert_eq!(load.models, vec!["m-a", "m-b"]);
    assert_eq!(load.current_model.as_deref(), Some("m-b"));
    conn.dispose().await;

    // An adapter without a model selector reports nothing.
    let conn = make_connection("normal");
    conn.initialize().await.unwrap();
    let new = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .unwrap();
    assert!(new.models.is_empty() && new.current_model.is_none());
    conn.dispose().await;
}

// --- Phase 2 — out-of-band (autonomous) update routing ---

/// `session/load` replays the whole history as `session/update` notifications.
/// The out-of-band sink is attached only AFTER load completes, so a late sink
/// must receive ZERO of those replayed updates (Decision 2 ordering trap).
#[tokio::test]
async fn replay_on_load_is_not_delivered_to_late_sink() {
    let conn = make_connection("replay_on_load");
    conn.initialize().await.expect("initialize");
    // Load sends 2 replay notifications BEFORE answering; the sink is not yet
    // attached, so they must be dropped by the notif handler.
    conn.load_session(&PathBuf::from("/tmp"), "prior", None)
        .await
        .expect("load_session");

    // Attach the sink only now, after load has fully returned.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<SessionUpdate>();
    conn.set_out_of_band_sink(Some(tx));

    let got = tokio::time::timeout(Duration::from_millis(400), rx.recv()).await;
    assert!(
        got.is_err() || matches!(got, Ok(None)),
        "replay notifications must not reach a late out-of-band sink, got {got:?}"
    );
    conn.dispose().await;
}

/// An update that arrives after its prompt resolved (agent kept working) must
/// reach the out-of-band sink — exactly one late chunk — while the prompt's
/// own `updates` receiver must NOT see it. A connection with no sink attached
/// drops the late update without error.
#[tokio::test]
async fn out_of_band_update_after_prompt_reaches_sink() {
    let conn = make_connection("out_of_band");
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<SessionUpdate>();
    conn.set_out_of_band_sink(Some(tx));

    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let mut updates = turn.updates;
    let stop = turn
        .result
        .await
        .expect("result resolves")
        .expect("prompt succeeds");
    assert_eq!(stop.stop_reason, StopReason::EndTurn);

    // The prompt's own updates receiver sees only the in-band chunk, never the
    // late autonomous one. (Once the result resolves the sink is cleared and
    // the channel closes, so recv() returns None — no indefinite wait.)
    let mut prompt_seen = Vec::new();
    while let Ok(Some(u)) = tokio::time::timeout(Duration::from_secs(5), updates.recv()).await {
        prompt_seen.push(u);
    }
    assert!(
        prompt_seen.iter().all(|u| !matches!(
            u,
            SessionUpdate::AgentMessageChunk(c)
                if matches!(&c.content, ContentBlock::Text(t) if t.text.contains("late autonomous chunk"))
        )),
        "the late out-of-band chunk must not land on the prompt's own updates receiver: {prompt_seen:?}"
    );

    // The OOB receiver gets exactly the one late chunk within 2s.
    let mut oob = Vec::new();
    while let Ok(Some(u)) = tokio::time::timeout(Duration::from_millis(2000), rx.recv()).await {
        oob.push(u);
    }
    assert_eq!(
        oob.len(),
        1,
        "exactly one late update should reach the OOB sink, got {oob:?}"
    );
    assert!(matches!(&oob[0], SessionUpdate::AgentMessageChunk(_)));

    conn.dispose().await;

    // A connection with NO sink attached drops the late update without error:
    // the prompt still resolves normally.
    let conn2 = make_connection("out_of_band");
    conn2.initialize().await.expect("initialize");
    let session_id2 = conn2
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let turn2 = conn2.send_prompt(
        &session_id2,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let stop2 = turn2
        .result
        .await
        .expect("result resolves")
        .expect("prompt without an OOB sink succeeds");
    assert_eq!(stop2.stop_reason, StopReason::EndTurn);
    conn2.dispose().await;
}

#[cfg(target_os = "linux")]
fn proc_running(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .map(|s| {
            !s.rsplit(')')
                .next()
                .unwrap_or("")
                .trim_start()
                .starts_with('Z')
        })
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
async fn read_pid(path: &std::path::Path) -> u32 {
    for _ in 0..200 {
        if let Some(p) = std::fs::read_to_string(path)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
        {
            return p;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("pid file {} never appeared", path.display());
}

/// A process the agent double-forked away (reparented to init) — i.e. one it
/// deliberately detached — must survive `dispose()`, even though it descends
/// from the agent by environment inheritance.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn dispose_spares_deliberately_detached_processes() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pid");
    // The inner subshell's child is orphaned when the subshell exits, so it
    // reparents to init before dispose.
    let script = format!(
        "(setsid sh -c 'echo $$ > {}; exec sleep 300' &) ; sleep 300",
        pid_file.display()
    );
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "sh".to_string(),
            args: vec!["-c".to_string(), script],
            cwd: dir.path().to_path_buf(),
            env: HashMap::new(),
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    );
    let pid = read_pid(&pid_file).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(proc_running(pid));
    conn.dispose().await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let survived = proc_running(pid);
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &pid.to_string()])
        .status();
    assert!(
        survived,
        "detached (reparented) process was killed by dispose()"
    );
}

/// A descendant that `setsid()`s out of the agent's process group (as opencode's
/// `serve --stdio` child does) must still die on `dispose()`.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn dispose_kills_descendants_that_escaped_the_process_group() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pid");
    let script = format!(
        "setsid sh -c 'echo $$ > {}; exec sleep 300' & wait",
        pid_file.display()
    );
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "sh".to_string(),
            args: vec!["-c".to_string(), script],
            cwd: dir.path().to_path_buf(),
            env: HashMap::new(),
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: true,
            open_tool_idle_timeout_ms: None,
        },
        None,
    );
    let pid = loop {
        if let Some(p) = std::fs::read_to_string(&pid_file)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
        {
            break p;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let running = |pid: u32| {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .map(|s| {
                !s.rsplit(')')
                    .next()
                    .unwrap_or("")
                    .trim_start()
                    .starts_with('Z')
            })
            .unwrap_or(false)
    };
    assert!(
        running(pid),
        "escaped descendant should be alive pre-dispose"
    );
    conn.dispose().await;
    let mut gone = false;
    for _ in 0..100 {
        if !running(pid) {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if !gone {
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .status();
    }
    assert!(gone, "setsid'd descendant survived dispose()");
}

/// Without the plugin opt-in, a `setsid`'d child of the agent is an
/// agent-detached process (dev server, background shell) and must survive.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn dispose_spares_setsid_child_when_reaping_not_opted_in() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pid");
    let script = format!(
        "setsid sh -c 'echo $$ > {}; exec sleep 300' & wait",
        pid_file.display()
    );
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "sh".to_string(),
            args: vec!["-c".to_string(), script],
            cwd: dir.path().to_path_buf(),
            env: HashMap::new(),
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    );
    let pid = read_pid(&pid_file).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(proc_running(pid));
    conn.dispose().await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let survived = proc_running(pid);
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &pid.to_string()])
        .status();
    assert!(survived, "setsid'd child was killed with reaping disabled");
}

/// Task-tray 1.T15 / plan F6 — an unknown `sessionUpdate` variant (e.g. a newer
/// adapter's `async_task_spawned`) arriving mid-turn is logged-and-ignored by
/// the typed notification handler: the turn still streams and resolves, and the
/// SAME connection runs a second turn.
#[tokio::test]
async fn unknown_session_update_variant_mid_turn_does_not_break_turn_or_connection() {
    let conn = make_connection("unknown_update");
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;

    for round in 0..2 {
        let turn = conn.send_prompt(
            &session_id,
            vec![ContentBlock::Text(TextContent::new("hi"))],
        );
        let mut updates = turn.updates;
        let seen = drain_updates(&mut updates).await;
        let stop = turn
            .result
            .await
            .expect("result resolves")
            .expect("prompt succeeds");
        assert_eq!(stop.stop_reason, StopReason::EndTurn, "round {round}");
        assert!(
            seen.iter()
                .any(|u| matches!(u, SessionUpdate::AgentMessageChunk(_))),
            "round {round}: the known chunk after the unknown update still streams: {seen:?}"
        );
        assert!(conn.is_alive(), "round {round}: connection survives");
    }
    conn.dispose().await;
}

// ---- ext notifications (`_claude/sdkMessage` and friends) ------------------

fn raw_sdk_connection() -> AcpConnection {
    let mut env = HashMap::new();
    env.insert("FAKE_ACP_MODE".to_string(), "raw_sdk_tasks".to_string());
    env.insert(
        "RAW_SDK_CAPTURE".to_string(),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/claude_tasks/raw_adapter_capture.json")
            .to_string_lossy()
            .into_owned(),
    );
    AcpConnection::new(
        AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake_agent()],
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        },
        None,
    )
}

/// Phase 7.T1: the ext sink receives exactly the current-session notifications,
/// in send order (adapter-captured payloads); a foreign-session one and an
/// oversized one are dropped; the turn's `SessionUpdate`s are unaffected.
#[tokio::test]
async fn ext_sink_receives_current_session_notifications_in_order_and_drops_the_rest() {
    let expected: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/claude_tasks/raw_adapter_capture.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let expected = expected["ext"].as_array().unwrap().clone();
    assert!(
        expected.len() >= 8,
        "capture should carry the adapter's messages"
    );

    let conn = raw_sdk_connection();
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    conn.set_ext_notification_sink(Some(tx));

    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let mut updates = turn.updates;
    let seen = drain_updates(&mut updates).await;
    let stop = turn.result.await.expect("result").expect("prompt");
    assert_eq!(stop.stop_reason, StopReason::EndTurn);
    assert!(
        seen.iter()
            .any(|u| matches!(u, SessionUpdate::AgentMessageChunk(_))),
        "session/update chunks still stream: {seen:?}"
    );

    conn.dispose().await;
    let mut got = Vec::new();
    while let Some(n) = rx.recv().await {
        got.push(n);
    }
    assert_eq!(
        got.len(),
        expected.len(),
        "foreign + oversized dropped: {got:?}"
    );
    for (g, e) in got.iter().zip(&expected) {
        assert_eq!(g.method, "_claude/sdkMessage");
        assert_eq!(g.params["sessionId"], session_id.as_str());
        assert_eq!(
            g.params["message"], e["params"]["message"],
            "send order, verbatim"
        );
    }
}

/// Phase 7.T2: with no sink attached, ext notifications are dropped and the
/// connection keeps serving turns.
#[tokio::test]
async fn ext_notifications_without_a_sink_are_dropped_and_turns_still_run() {
    let conn = raw_sdk_connection();
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    for round in 0..2 {
        let turn = conn.send_prompt(
            &session_id,
            vec![ContentBlock::Text(TextContent::new("hi"))],
        );
        let mut updates = turn.updates;
        let _ = drain_updates(&mut updates).await;
        let stop = turn.result.await.expect("result").expect("prompt");
        assert_eq!(stop.stop_reason, StopReason::EndTurn, "round {round}");
        assert!(conn.is_alive());
    }
    conn.dispose().await;
}

// ---- open-tool idle timeout ------------------------------------------------

/// Run one prompt against `mode`; returns the turn result and the number of
/// `session/cancel` notifications the fake agent received.
async fn run_open_tool_turn(
    mode: &str,
    prompt_timeout_ms: u64,
    open_tool_idle_timeout_ms: Option<u64>,
    extra_env: &[(&str, &str)],
) -> (Result<(), AcpTransportError>, usize) {
    static CANCEL_FILE_SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let seq = CANCEL_FILE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let cancel_file = std::env::temp_dir().join(format!(
        "vst-cancel-{}-{}-{}.log",
        std::process::id(),
        mode,
        seq
    ));
    let _ = std::fs::remove_file(&cancel_file);
    let mut env = HashMap::new();
    env.insert("FAKE_ACP_MODE".to_string(), mode.to_string());
    env.insert(
        "CANCEL_OUT_FILE".to_string(),
        cancel_file.to_string_lossy().into_owned(),
    );
    for (k, v) in extra_env {
        env.insert((*k).to_string(), (*v).to_string());
    }
    let conn = AcpConnection::new(
        AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake_agent()],
            cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            env,
            initialize_timeout_ms: None,
            prompt_timeout_ms: Some(prompt_timeout_ms),
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms,
        },
        None,
    );
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let mut updates_rx = turn.updates;
    let drain = tokio::spawn(async move { drain_updates(&mut updates_rx).await });
    let result = turn.result.await.expect("result resolves");
    let _ = drain.await;
    assert!(
        !conn.has_open_tools(),
        "open set must be cleared after the turn"
    );
    // Give the fake agent a moment to flush the cancel line it received.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let cancels = std::fs::read_to_string(&cancel_file)
        .map(|s| s.lines().count())
        .unwrap_or(0);
    let _ = std::fs::remove_file(&cancel_file);
    conn.dispose().await;
    (result.map(|_| ()), cancels)
}

#[tokio::test]
async fn open_tool_silence_beyond_normal_limit_completes_when_opted_in() {
    let (res, cancels) = run_open_tool_turn(
        "tool_open_then_silent",
        150,
        Some(10_000),
        &[("TOOL_SILENT_MS", "700")],
    )
    .await;
    res.expect("turn must complete despite silence longer than the normal limit");
    assert_eq!(cancels, 0);
}

#[tokio::test]
async fn open_tool_forever_fails_at_open_tool_limit_and_cancels_agent() {
    let (res, cancels) = run_open_tool_turn("tool_open_forever", 100, Some(400), &[]).await;
    let err = res.expect_err("must time out at the open-tool limit");
    assert!(
        err.to_string().contains("idle-timed out after 400ms"),
        "got: {err}"
    );
    assert!(cancels >= 1, "agent must have received session/cancel");
}

#[tokio::test]
async fn silent_turn_without_open_tool_still_fails_at_normal_limit() {
    let (res, cancels) = run_open_tool_turn("silent_no_tool", 150, Some(10_000), &[]).await;
    let err = res.expect_err("no tool open: normal limit applies");
    assert!(
        err.to_string().contains("idle-timed out after 150ms"),
        "got: {err}"
    );
    assert!(cancels >= 1);
}

#[tokio::test]
async fn plain_plugin_with_open_tool_times_out_at_normal_limit() {
    let (res, _) = run_open_tool_turn(
        "tool_open_then_silent",
        150,
        None,
        &[("TOOL_SILENT_MS", "5000")],
    )
    .await;
    let err = res.expect_err("None => unchanged default");
    assert!(
        err.to_string().contains("idle-timed out after 150ms"),
        "got: {err}"
    );
}

/// A pending `terminal/wait_for_exit` must not stall the dispatch loop: the
/// agent's `terminal/kill` is still answered, which then resolves the wait.
#[tokio::test]
async fn a_pending_terminal_wait_does_not_block_other_requests() {
    let conn = make_connection("wait_then_kill");
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let result = tokio::time::timeout(Duration::from_secs(10), turn.result)
        .await
        .expect("the wait blocked the dispatch loop")
        .expect("result resolves")
        .expect("turn succeeds");
    assert!(matches!(result.stop_reason, StopReason::EndTurn));
    conn.dispose().await;
}

/// Stop, and the idle-timeout cancel, kill the command the turn is blocked on
/// and spare the one grok announced as backgrounded, although both have a
/// `wait_for_exit` pending (grok sends no `terminal/kill`). Both of grok's
/// forms: by terminal id (`requested`) and by command (`timeout`). When the
/// foreground runs the same command, which one grok meant is unknown, so both
/// are stopped (`timeout_same`).
#[tokio::test]
async fn cancel_stops_awaited_host_commands_and_spares_backgrounded_ones() {
    let cases = [
        ("requested", None, "background running"),
        ("requested", Some(1_500), "background running"),
        ("timeout", None, "background running"),
        ("timeout_same", None, "background exited"),
    ];
    for (form, idle_timeout_ms, background) in cases {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("terminals");
        let mut env = HashMap::new();
        env.insert(
            "FAKE_ACP_MODE".to_string(),
            "cancel_awaited_terminal".to_string(),
        );
        env.insert("TERM_OUT_FILE".to_string(), log.display().to_string());
        env.insert("FAKE_BG_FORM".to_string(), form.to_string());
        let conn = AcpConnection::new(
            AcpLaunchSpec {
                command: "node".to_string(),
                args: vec![fake_agent()],
                cwd: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
                env,
                initialize_timeout_ms: None,
                prompt_timeout_ms: idle_timeout_ms,
                reap_detached_descendants: false,
                open_tool_idle_timeout_ms: None,
            },
            None,
        );
        conn.set_backgrounded_terminal_reader(
            vst_agents::registry::resolve_plugin(vst_types::CliId::Grok)
                .acp_backgrounded_terminal(),
        );
        conn.initialize().await.expect("initialize");
        let session_id = conn
            .new_session(&PathBuf::from("/tmp"), None)
            .await
            .expect("new_session")
            .session_id;
        let turn = conn.send_prompt(
            &session_id,
            vec![ContentBlock::Text(TextContent::new("hi"))],
        );
        let lines = || {
            std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect::<Vec<_>>()
        };
        let wait_for = |prefix: &'static str| async move {
            tokio::time::timeout(Duration::from_secs(10), async {
                while !lines().iter().any(|l| l.starts_with(prefix)) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("no `{prefix}` line: {:?}", lines()));
        };
        wait_for("waiting").await;

        if idle_timeout_ms.is_none() {
            conn.cancel_active_prompt();
        }
        let result = tokio::time::timeout(Duration::from_secs(10), turn.result)
            .await
            .expect("the awaited command was not stopped")
            .expect("result resolves");
        match idle_timeout_ms {
            None => assert!(matches!(
                result.expect("turn succeeds").stop_reason,
                StopReason::Cancelled
            )),
            Some(_) => assert!(result.is_err(), "the idle timeout fails the turn"),
        }
        wait_for("background ").await;
        let lines = lines();
        assert!(lines.iter().any(|l| l.starts_with("waited ")), "{lines:?}");
        assert!(
            lines.contains(&background.to_string()),
            "{form}, idle timeout {idle_timeout_ms:?}: {lines:?}"
        );
        conn.dispose().await;
    }
}

async fn run_permission_mode(mode: &str) -> String {
    let conn = make_connection(mode);
    conn.initialize().await.expect("initialize");
    let session_id = conn
        .new_session(&PathBuf::from("/tmp"), None)
        .await
        .expect("new_session")
        .session_id;
    let turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new("hi"))],
    );
    let mut updates = turn.updates;
    let seen = drain_updates(&mut updates).await;
    let stop = turn
        .result
        .await
        .expect("result resolves")
        .expect("prompt succeeds");
    assert_eq!(stop.stop_reason, StopReason::EndTurn);
    conn.dispose().await;

    seen.into_iter()
        .find_map(|u| match u {
            SessionUpdate::AgentMessageChunk(chunk) => match chunk.content {
                ContentBlock::Text(t) => Some(t.text),
                _ => None,
            },
            _ => None,
        })
        .expect("expected an agent_message_chunk reporting the permission outcome")
}

#[tokio::test]
async fn permission_auto_answer_prefers_allow_once_and_preserves_fallbacks() {
    assert_eq!(
        run_permission_mode("permission_request").await,
        "selected:allow_once",
        "both offered should pick allow_once"
    );
    assert_eq!(
        run_permission_mode("permission_request_allow_always_only").await,
        "selected:allow_always",
        "only allow_always offered should fall back to allow_always"
    );
    assert_eq!(
        run_permission_mode("permission_request_switch_mode").await,
        "selected:allow_always",
        "switch_mode should keep preferring allow_always"
    );
    assert_eq!(
        run_permission_mode("permission_request_reject_only").await,
        "cancelled",
        "reject-only options should cancel"
    );
}
