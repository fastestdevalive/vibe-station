//! ACP `session/fork` with JetBrains' `air.fork` cut point, as claude, codex
//! and agy understand it.
//!
//! An adapter that does not recognise the cut (another `version`, or a
//! `messageId` outside `_meta`) copies the WHOLE chat without an error, so the
//! wire shape is pinned by tests. Claude and codex keep agent message ids in
//! the copy, so the ids stored on rows stay valid for a later fork.

use std::time::Duration;

use serde_json::{json, Value};
use vst_types::ChatIds;

use super::{chat_ids, ForkError, ForkPoint, ForkRequest};
use crate::acp_connection::AcpConnection;
use crate::acp_transport::{AcpTransport, AcpTransportError};

const FORK_TIMEOUT: Duration = Duration::from_secs(60);

/// How the adapters say the cut point is not in the chat: claude and codex,
/// then agy.
const MISSING_POINT: [&str; 2] = ["Fork point message", "to fork at"];

/// Fork on the source's live connection.
pub async fn fork(req: ForkRequest) -> Result<ChatIds, ForkError> {
    fork_within(req, FORK_TIMEOUT).await
}

/// Fork in a short-lived process of its own, gone when this returns. Codex
/// allows one writer per thread and keeps a forked thread open in the process
/// that made it, so a fork on the live connection could not be loaded by the
/// new session.
pub async fn fork_in_side_process(req: ForkRequest) -> Result<ChatIds, ForkError> {
    let params = params(&req)?;
    let side = AcpConnection::new(req.launch.clone(), None);
    // The limit is inside, so the process is disposed after it too.
    let result = tokio::time::timeout(FORK_TIMEOUT, async {
        side.initialize().await.map_err(fork_error)?;
        session_fork(&side, params, FORK_TIMEOUT).await
    })
    .await;
    side.dispose_and_wait().await;
    result.map_err(|_| ForkError::Failed(format!("session/fork: no answer in {FORK_TIMEOUT:?}")))?
}

async fn fork_within(req: ForkRequest, timeout: Duration) -> Result<ChatIds, ForkError> {
    let params = params(&req)?;
    session_fork(&req.conn, params, timeout).await
}

async fn session_fork(
    conn: &AcpConnection,
    params: Value,
    timeout: Duration,
) -> Result<ChatIds, ForkError> {
    let result = conn
        .ext_request("session/fork", params, timeout)
        .await
        .map_err(fork_error)?;
    let id = result
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ForkError::Failed("session/fork returned no sessionId".to_string()))?;
    Ok(chat_ids(id))
}

fn fork_error(e: AcpTransportError) -> ForkError {
    let error = e.to_string();
    if MISSING_POINT.iter().any(|m| error.contains(m)) {
        ForkError::PointNotFound
    } else {
        ForkError::Failed(error)
    }
}

fn params(req: &ForkRequest) -> Result<Value, ForkError> {
    let source = req.source_id()?;
    let mut meta = req.meta.clone().unwrap_or_else(|| json!({}));
    if let ForkPoint::AfterTurn { message_id, .. } = &req.point {
        let message_id = message_id.as_deref().ok_or(ForkError::PointNotFound)?;
        meta["jetbrains"]["air"]["fork"] = json!({ "version": 1, "messageId": message_id });
    }
    let mut params = json!({ "sessionId": source, "cwd": req.cwd, "mcpServers": [] });
    if meta.as_object().is_some_and(|m| !m.is_empty()) {
        params["_meta"] = meta;
    }
    Ok(params)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::acp_connection::AcpLaunchSpec;

    /// A request against the fake agent. `hang` = it answers nothing.
    fn request(point: ForkPoint) -> ForkRequest {
        let fake = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/fakeAcpAgent.mjs"
        );
        let launch = AcpLaunchSpec {
            command: "node".to_string(),
            args: vec![fake.to_string()],
            cwd: env!("CARGO_MANIFEST_DIR").into(),
            env: HashMap::from([("FAKE_ACP_MODE".to_string(), "hang".to_string())]),
            initialize_timeout_ms: None,
            prompt_timeout_ms: None,
            reap_detached_descendants: false,
            open_tool_idle_timeout_ms: None,
        };
        ForkRequest {
            point,
            source: ChatIds {
                acp_session_id: Some("src".to_string()),
                agent_chat_id: None,
            },
            conn: AcpConnection::new(launch.clone(), None),
            launch,
            meta: Some(json!({ "claudeCode": { "options": {} } })),
            cwd: "/work".into(),
            account_dir: None,
            source_session_id: "a".to_string(),
            target_session_id: "b".to_string(),
        }
    }

    fn after(message_id: Option<&str>) -> ForkPoint {
        ForkPoint::AfterTurn {
            turn_id: "t1".to_string(),
            message_id: message_id.map(str::to_string),
            kept_user_texts: Vec::new(),
            removed_user_text: String::new(),
        }
    }

    #[tokio::test]
    async fn params_carry_the_cut_only_for_a_past_turn() {
        assert_eq!(
            params(&request(after(Some("msg_1")))).unwrap(),
            json!({
                "sessionId": "src", "cwd": "/work", "mcpServers": [],
                "_meta": {
                    "claudeCode": { "options": {} },
                    "jetbrains": { "air": { "fork": { "version": 1, "messageId": "msg_1" } } },
                },
            })
        );
        assert_eq!(
            params(&request(ForkPoint::Whole)).unwrap(),
            json!({
                "sessionId": "src", "cwd": "/work", "mcpServers": [],
                "_meta": { "claudeCode": { "options": {} } },
            })
        );
    }

    #[tokio::test]
    async fn a_turn_without_a_message_id_is_not_sent() {
        let req = request(after(None));
        assert!(matches!(params(&req), Err(ForkError::PointNotFound)));
        // The agent never answers, so a sent request would end in `Failed`.
        let result = fork_within(req, Duration::from_millis(1)).await;
        assert!(matches!(result, Err(ForkError::PointNotFound)));
    }

    #[tokio::test]
    async fn a_silent_agent_fails_the_fork_and_can_still_be_disposed() {
        let req = request(ForkPoint::Whole);
        let conn = req.conn.clone();
        let result = fork_within(req, Duration::from_millis(200)).await;
        assert!(matches!(result, Err(ForkError::Failed(_))), "{result:?}");
        conn.dispose().await;
        assert!(!conn.is_alive());
    }

    /// Waits until `pid` no longer runs. The kill is asynchronous, and a
    /// killed process stays listed as a zombie (`Z`) until it is reaped.
    async fn assert_stops(pid: &str) {
        let stopped = async {
            loop {
                let ps = std::process::Command::new("ps")
                    .args(["-o", "stat=", "-p", pid])
                    .output()
                    .unwrap();
                let stat = String::from_utf8_lossy(&ps.stdout);
                if stat.trim().is_empty() || stat.trim().starts_with('Z') {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), stopped)
            .await
            .unwrap_or_else(|_| panic!("side process {pid} still running"));
    }

    #[tokio::test]
    async fn a_side_fork_runs_in_a_process_that_is_gone_afterwards() {
        let dir = tempfile::tempdir().unwrap();
        let pids = dir.path().join("forks");
        let side = |mode: &str| {
            let mut req = request(ForkPoint::Whole);
            req.launch.env = HashMap::from([
                ("FAKE_ACP_MODE".to_string(), mode.to_string()),
                ("FORK_PID_FILE".to_string(), pids.display().to_string()),
            ]);
            req.conn = AcpConnection::new(req.launch.clone(), None);
            req
        };
        let req = side("normal");
        let source = req.conn.clone();
        source.initialize().await.unwrap();
        let ids = fork_in_side_process(req).await.unwrap();
        assert_eq!(ids.acp_session_id.as_deref(), Some("forked-1"));

        let recorded = std::fs::read_to_string(&pids).unwrap();
        // `source` never saw the request: the only line is the side process's.
        let pid = recorded.trim().to_string();
        assert!(!pid.contains('\n'), "{recorded}");
        assert!(source.is_alive());
        assert_stops(&pid).await;
        source
            .ext_request("session/fork", json!({}), FORK_TIMEOUT)
            .await
            .unwrap();
        let both = std::fs::read_to_string(&pids).unwrap();
        assert_ne!(both.lines().nth(1), Some(pid.as_str()));
        source.dispose().await;

        let mut req = side("normal");
        req.launch
            .env
            .insert("FORK_ERROR".to_string(), "Fork point message m".to_string());
        let result = fork_in_side_process(req).await;
        assert!(
            matches!(result, Err(ForkError::PointNotFound)),
            "{result:?}"
        );
    }
}
