//! Live-CLI integration test for `muse acp` — the Phase 5.1 fixture as a
//! runnable test (initialize → session/new → prompt → EndTurn, plus a
//! tool-forcing prompt and a fresh-process `session/load`).
//!
//! Gated behind BOTH `#[ignore]` and the `VST_MUSE_LIVE` env var, mirroring
//! `acp_live.rs`. Requires `muse` on PATH with a subscription login
//! (`muse login`). Run explicitly with:
//!
//! ```sh
//! VST_MUSE_LIVE=1 cargo test -p vst-agents -- --ignored muse_acp_live
//! ```

use std::path::PathBuf;
use std::time::Duration;

use agent_client_protocol::schema::v1::{ContentBlock, SessionUpdate, StopReason, TextContent};
use vst_agents::acp_connection::AcpConnection;
use vst_agents::acp_transport::{AcpTransport, SteerOutcome};
use vst_agents::muse::muse_acp_spec;

async fn live_conn(cwd: &PathBuf) -> Option<AcpConnection> {
    if std::env::var("VST_MUSE_LIVE").is_err() {
        return None;
    }
    Some(AcpConnection::new(muse_acp_spec(cwd, None)))
}

#[tokio::test]
#[ignore = "live CLI test: requires VST_MUSE_LIVE=1 and an authenticated muse"]
async fn live_muse_acp_initialize_new_session_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let known = dir.path().join("known.txt");
    std::fs::write(&known, "muse-live-fixture-contents\n").unwrap();
    let cwd = dir.path().to_path_buf();
    let Some(conn) = live_conn(&cwd).await else {
        return;
    };
    let outcome = conn.initialize().await.expect("initialize");
    assert!(
        outcome.load_session_supported,
        "muse acp must load sessions"
    );
    let session_id = conn
        .new_session(&cwd, None)
        .await
        .expect("new_session")
        .session_id;
    assert!(!session_id.is_empty(), "session/new must mint a session id");

    // Tool-forcing prompt: read the known file and echo its contents.
    let mut turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new(format!(
            "Read the file {} and reply with its exact contents, nothing else.",
            known.to_string_lossy()
        )))],
    );
    let mut text = String::new();
    let mut tool_calls = 0;
    let drain = async {
        while let Some(u) = turn.updates.recv().await {
            match u {
                SessionUpdate::AgentMessageChunk(c) => {
                    if let ContentBlock::Text(t) = c.content {
                        text.push_str(&t.text);
                    }
                }
                SessionUpdate::ToolCall(_) => tool_calls += 1,
                SessionUpdate::ToolCallUpdate(_) => {}
                _ => {}
            }
        }
    };
    let stop = tokio::time::timeout(Duration::from_secs(120), turn.result)
        .await
        .expect("live prompt must not hang")
        .expect("live prompt result resolves")
        .expect("live prompt succeeds");
    // The updates channel closes after the result; draining must finish too.
    let _ = tokio::time::timeout(Duration::from_secs(5), drain).await;
    assert_eq!(stop.stop_reason, StopReason::EndTurn);
    assert!(
        text.contains("muse-live-fixture-contents"),
        "assistant text must echo the file: {text:?}"
    );
    assert!(tool_calls >= 1, "turn must include a tool call");

    // D16 reload check: the ACP id is the native resume id, so `session/load`
    // of it must succeed and replay history.
    let loaded = conn
        .load_session(&cwd, &session_id, None)
        .await
        .expect("session/load of the ACP id must succeed");
    assert!(
        !loaded.models.is_empty() || loaded.current_model.is_some(),
        "session/load must report the session's model state"
    );
    conn.dispose().await;
}

/// Live mid-turn steering probe — docs/RICH-CHAT-ACP.md §7, gate 1 + gate 2.
///
/// Gate 1 (advertised): `initialize` carries `_meta.steering.supported`.
/// Gate 2 (end-to-end, the opencode lesson): an `injected` reply is NOT
/// proof — the steered token must reach the model, so the probe steers a
/// distinctive word mid-turn and asserts it in the final text.
///
/// Always passes: it RECORDS the observed behavior. Green with
/// "PROVEN end-to-end" means both gates hold and the plugin + docs can opt
/// in; any other outcome keeps the default `false` (queue fallback).
#[tokio::test]
#[ignore = "live CLI test: requires VST_MUSE_LIVE=1 and an authenticated muse"]
async fn live_muse_acp_mid_turn_steering_probe() {
    let dir = tempfile::tempdir().unwrap();
    let known = dir.path().join("known.txt");
    std::fs::write(&known, "muse-live-fixture-contents\n").unwrap();
    let cwd = dir.path().to_path_buf();
    let Some(conn) = live_conn(&cwd).await else {
        return;
    };
    conn.initialize().await.expect("initialize");
    let advertised = conn.supports_steering();
    eprintln!("LIVE muse steering advertised (_meta.steering.supported): {advertised}");
    // NOTE: no early return here — the app never steers muse (both gates
    // fail), so no one has ever sent `_session/steering` to it. Attempt the
    // RPC regardless to learn whether the agent honors it unadvertised.
    let session_id = conn
        .new_session(&cwd, None)
        .await
        .expect("new_session")
        .session_id;

    // Main turn: tool-forcing read (keeps the run in flight for seconds).
    let mut turn = conn.send_prompt(
        &session_id,
        vec![ContentBlock::Text(TextContent::new(format!(
            "Read the file {} and reply with its exact contents, nothing else.",
            known.to_string_lossy()
        )))],
    );
    // Let the turn get in flight, then steer a distinctive token mid-turn.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let outcome = conn
        .steer(vec![ContentBlock::Text(TextContent::new(
            "Actually, after the contents add one line containing just the word ZEBRA-42.",
        ))])
        .await;
    eprintln!("LIVE muse steer outcome: {outcome:?}");

    let mut text = String::new();
    let drain = async {
        while let Some(u) = turn.updates.recv().await {
            if let SessionUpdate::AgentMessageChunk(c) = u {
                if let ContentBlock::Text(t) = c.content {
                    text.push_str(&t.text);
                }
            }
        }
    };
    let stop = tokio::time::timeout(Duration::from_secs(120), turn.result)
        .await
        .expect("live prompt must not hang")
        .expect("live prompt result resolves")
        .expect("live prompt succeeds");
    let _ = tokio::time::timeout(Duration::from_secs(5), drain).await;
    assert_eq!(stop.stop_reason, StopReason::EndTurn);
    // End-to-end proof (the opencode lesson): only an `Injected` outcome
    // PLUS the token in the final text counts as supported. Anything else
    // records the observed behavior and passes — the plugin keeps default
    // `false` until this goes green with both.
    if outcome == SteerOutcome::Injected {
        assert!(
            text.contains("ZEBRA-42"),
            "steered token must reach the model, text was: {text:?}"
        );
        eprintln!("LIVE muse steering PROVEN end-to-end (injected + token echoed)");
    } else {
        eprintln!(
            "LIVE muse steering not honored: outcome={outcome:?}, token echoed={}",
            text.contains("ZEBRA-42")
        );
    }
    conn.dispose().await;
}
