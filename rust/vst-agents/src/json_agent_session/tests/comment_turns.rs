//! Comment turns: a row that cannot be written gives the comments back, and a
//! released session never runs (or spawns for) a turn that carries them.

use super::*;

#[path = "../../../tests/common/fake_sends.rs"]
mod fake_sends;
use fake_sends::{comments, FakeSends};

fn comment_turn(id: &str) -> QueuedTurn {
    QueuedTurn {
        client_message_id: None,
        turn_id: id.into(),
        enqueue_order: 0,
        raw_message: "m".into(),
        attachments: vec![],
        fork_from_chat_id: None,
        silent: false,
        mentions: vec![],
        comments: Some(comments(&format!("send-{id}"), &["why?"])),
    }
}

#[tokio::test]
async fn an_unpersisted_row_cancels_the_send() {
    let s = session();
    let seen = Arc::new(FakeSends::default());
    s.attach_comment_sends(seen.clone());
    s.0.released.store(true, Ordering::SeqCst);

    assert!(
        !s.persist_turn_row(&comment_turn("t2")),
        "reports the row NOT persisted so the drain skips the turn"
    );

    assert!(seen.finished().is_empty());
    assert_eq!(seen.cancelled(), vec!["send-t2".to_string()]);
}

#[tokio::test]
async fn a_released_session_drain_does_not_run_a_queued_comment_turn() {
    let s = session();
    let seen = Arc::new(FakeSends::default());
    s.attach_comment_sends(seen.clone());
    s.0.state
        .lock()
        .unwrap()
        .queue
        .push_back(comment_turn("t3"));
    s.0.released.store(true, Ordering::SeqCst);
    s.0.state.lock().unwrap().running = true;
    s.drain_loop().await;
    // `run_one_turn` on this (non-ACP) plugin would flip the state to Error.
    assert_ne!(s.0.state.lock().unwrap().turn_state, TurnState::Error);
    assert!(seen.finished().is_empty());
}

#[tokio::test]
async fn a_released_session_never_starts_an_agent_process() {
    let s = session();
    s.0.released.store(true, Ordering::SeqCst);
    let spec = crate::acp_connection::AcpLaunchSpec {
        command: "definitely-not-a-real-agent-binary".into(),
        args: vec![],
        cwd: std::env::temp_dir(),
        env: Default::default(),
        initialize_timeout_ms: Some(50),
        prompt_timeout_ms: None,
        open_tool_idle_timeout_ms: None,
        reap_detached_descendants: false,
    };
    assert!(matches!(
        s.get_or_create_connection(spec, None).await,
        Err(crate::acp_transport::AcpTransportError::RequestFailed(m)) if m.contains("released")
    ));
}
