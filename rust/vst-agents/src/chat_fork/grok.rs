//! Grok's fork: `_x.ai/rewind/points` turns a prompt id into its index, then
//! `_x.ai/session/fork` copies the chat up to that index.
//!
//! An index past the end copies the WHOLE chat without an error, so the index
//! is only ever read from the rewind points, never counted.

use std::time::Duration;

use serde_json::{json, Value};
use vst_types::ChatIds;

use crate::acp_connection::AcpConnection;
use crate::acp_transport::AcpTransport;
use crate::chat_fork::{chat_ids, ForkError, ForkPoint, ForkRequest};

const TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) async fn fork(req: ForkRequest) -> Result<ChatIds, ForkError> {
    let source = req.source_id()?;
    let mut params = json!({ "sourceSessionId": source, "sourceCwd": req.cwd, "newCwd": req.cwd });
    if let ForkPoint::AfterTurn { turn_id, .. } = &req.point {
        // Only the process holding the source may ask for its points.
        let points = req
            .conn
            .ext_request(
                "_x.ai/rewind/points",
                json!({ "session_id": source }),
                TIMEOUT,
            )
            .await
            .map_err(|e| ForkError::Failed(e.to_string()))?;
        // The turn id was sent as the prompt id (`prompt_meta`).
        params["targetPromptIndex"] = prompt_index(&points, turn_id)
            .ok_or(ForkError::PointNotFound)?
            .into();
    }

    // The forking process holds the new chat until it exits, so it must not be
    // the live connection.
    let side = AcpConnection::new(req.launch.clone(), None);
    let result = async {
        side.initialize().await?;
        side.ext_request("_x.ai/session/fork", params, TIMEOUT)
            .await
    }
    .await;
    side.dispose_and_wait().await;

    let result = result.map_err(|e| ForkError::Failed(e.to_string()))?;
    result
        .get("newSessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(chat_ids)
        .ok_or_else(|| ForkError::Failed("grok returned no newSessionId".to_string()))
}

/// The `targetPromptIndex` of the prompt sent with id `prompt_id`.
fn prompt_index(points: &Value, prompt_id: &str) -> Option<u64> {
    points
        .get("rewind_points")?
        .as_array()?
        .iter()
        .find(|p| p.get("messageId").and_then(Value::as_str) == Some(prompt_id))?
        .get("prompt_index")?
        .as_u64()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shape grok 2.0.25 answered `_x.ai/rewind/points` with.
    #[test]
    fn the_prompt_index_is_looked_up_by_id_never_counted() {
        let points = json!({ "rewind_points": [
            {
                "prompt_index": 0, "created_at": "2026-12-24T08:12:34.944+00:00",
                "num_file_snapshots": 0, "has_file_changes": false,
                "prompt_preview": "Harmless memory game: remember code word rakare. Reply wi...",
                "messageId": "1bbd0f55-5707-482b-ae81-99d8e0d965a0",
            },
            {
                "prompt_index": 2, "prompt_preview": "next",
                "messageId": "0c803f29-6bf0-4842-a658-b4acdb873578",
            },
        ] });
        assert_eq!(
            prompt_index(&points, "0c803f29-6bf0-4842-a658-b4acdb873578"),
            Some(2)
        );
        assert_eq!(prompt_index(&points, "unknown"), None);
    }
}
