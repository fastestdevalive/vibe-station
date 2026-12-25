//! OpenCode's fork over its HTTP API, through `opencode api --standalone`.
//! `POST …/fork {before: <user message>}` keeps what precedes that message;
//! an empty body keeps everything.

use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use vst_types::ChatIds;

use super::{
    chat_ids, first_removed_entry, run_side_command, with_args, ForkError, ForkPoint, ForkRequest,
};

const TIMEOUT: Duration = Duration::from_secs(60);
/// The largest page the API serves.
const PAGE: usize = 200;
const MAX_PAGES: usize = 500;

#[derive(Debug, Deserialize)]
struct Message {
    id: String,
    /// `user`, `assistant`, `system`, `idle`, …
    #[serde(rename = "type")]
    kind: String,
    /// Set on user messages.
    #[serde(default)]
    text: String,
}

#[derive(Deserialize)]
struct Page {
    data: Vec<Message>,
    #[serde(default)]
    cursor: Cursor,
}

#[derive(Default, Deserialize)]
struct Cursor {
    next: Option<String>,
}

pub async fn fork(req: ForkRequest) -> Result<ChatIds, ForkError> {
    let source = req.source_id()?;
    let before = match &req.point {
        ForkPoint::Whole => None,
        ForkPoint::AfterTurn {
            message_id,
            kept_user_texts,
            removed_user_text,
            ..
        } => {
            let message_id = message_id.as_deref().ok_or(ForkError::PointNotFound)?;
            let messages = messages(&req, source).await?;
            cut_before(&messages, message_id, kept_user_texts, removed_user_text)?
        }
    };
    let body = before.map_or_else(|| json!({}), |id| json!({ "before": id }));
    let path = format!("/api/session/{source}/fork");
    let reply = api(&req, &["-d", &body.to_string(), "POST", &path]).await?;
    serde_json::from_str::<Value>(&reply)
        .ok()
        .as_ref()
        .and_then(|v| v["data"]["id"].as_str())
        .map(chat_ids)
        .ok_or_else(|| ForkError::Failed("opencode returned no session id".to_string()))
}

/// The user message to fork before, keeping the turn that ends at
/// `message_id`. `None` = nothing follows it, so the whole chat is kept. A chat
/// whose ids have changed (itself a fork) is matched by text instead.
fn cut_before(
    messages: &[Message],
    message_id: &str,
    kept_user_texts: &[String],
    removed_user_text: &str,
) -> Result<Option<String>, ForkError> {
    let is_user = |m: &&Message| m.kind == "user";
    if let Some(at) = messages.iter().position(|m| m.id == message_id) {
        return Ok(messages[at + 1..]
            .iter()
            .find(is_user)
            .map(|m| m.id.clone()));
    }
    let users: Vec<&Message> = messages.iter().filter(is_user).collect();
    let texts: Vec<&str> = users.iter().map(|m| m.text.as_str()).collect();
    first_removed_entry(&texts, kept_user_texts, removed_user_text)
        .map(|index| Some(users[index].id.clone()))
        .ok_or(ForkError::PointNotFound)
}

/// Every message of the chat, oldest first.
async fn messages(req: &ForkRequest, source: &str) -> Result<Vec<Message>, ForkError> {
    let mut all = Vec::new();
    // A cursor carries the order and may not be combined with it.
    let mut query = "order=asc".to_string();
    for _ in 0..MAX_PAGES {
        let path = format!("/api/session/{source}/message?limit={PAGE}&{query}");
        let reply = api(req, &["GET", &path]).await?;
        // The parse error could quote the chat, so it is not passed on.
        let page: Page = serde_json::from_str(&reply)
            .map_err(|_| ForkError::Failed("opencode: unreadable message list".to_string()))?;
        let full = page.data.len() == PAGE;
        all.extend(page.data);
        match page.cursor.next {
            Some(next) if full => query = format!("cursor={next}"),
            _ => return Ok(all),
        }
    }
    Err(ForkError::Failed(
        "opencode: message list does not end".to_string(),
    ))
}

async fn api(req: &ForkRequest, args: &[&str]) -> Result<String, ForkError> {
    let args = ["api", "--standalone"]
        .iter()
        .chain(args)
        .map(|a| (*a).to_string())
        .collect();
    let launch = &req.launch;
    run_side_command(
        &launch.command,
        &with_args(launch, args),
        &launch.cwd,
        &launch.env,
        TIMEOUT,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn messages() -> Vec<Message> {
        // The shape `GET /api/session/<id>/message` answers with.
        let page: Page = serde_json::from_value(json!({
            "data": [
                { "id": "msg_u1", "type": "user", "text": "yes", "files": [] },
                { "id": "msg_a1", "type": "assistant", "content": [] },
                { "id": "msg_i1", "type": "idle", "outcome": "succeeded" },
                { "id": "msg_u2", "type": "user", "text": "yes", "files": [] },
                { "id": "msg_a2", "type": "assistant", "content": [] },
            ],
            "cursor": { "previous": "p", "next": "n" },
        }))
        .unwrap();
        page.data
    }

    #[test]
    fn the_cut_is_the_next_user_message_after_the_kept_reply() {
        let cut = |id| cut_before(&messages(), id, &[], "").unwrap();
        assert_eq!(cut("msg_a1").as_deref(), Some("msg_u2"));
        assert_eq!(cut("msg_a2"), None, "nothing follows: whole chat");
    }

    #[test]
    fn an_id_the_chat_does_not_have_is_matched_by_text() {
        let kept = ["yes".to_string()];
        let cut = |removed| cut_before(&messages(), "gone", &kept, removed);
        assert_eq!(cut("yes").unwrap().as_deref(), Some("msg_u2"));
        assert!(matches!(cut("no"), Err(ForkError::PointNotFound)));
    }
}
