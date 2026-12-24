//! `vst comment reply <id> <text>` and `vst comment resolve <id> [--note <text>]`.
//! The daemon takes the author from `x-vst-session`. An id prefix works as in
//! `show`.

use serde_json::json;
use vst_types::rest::comment_threads::CommentThreadResponse;

use super::show::fetch_thread;
use super::{describe_error_with, exit_code_for, parse_flags};
use crate::client::{daemon_post, DaemonResult};

#[derive(Clone, Debug, PartialEq)]
pub enum CommentAnswer {
    Reply { id: String, text: String },
    Resolve { id: String, note: Option<String> },
}

const REPLY_USAGE: &str = "Usage: vst comment reply <id> \"<text>\"";
const RESOLVE_USAGE: &str = "Usage: vst comment resolve <id> [--note \"<text>\"]";

pub fn parse_comment_reply(args: &[String]) -> Result<CommentAnswer, String> {
    let f = parse_flags(args)?;
    match <[String; 2]>::try_from(f.positional) {
        Ok([id, text]) if !text.trim().is_empty() && f.note.is_none() && !f.all => {
            Ok(CommentAnswer::Reply { id, text })
        }
        _ => Err(REPLY_USAGE.into()),
    }
}

pub fn parse_comment_resolve(args: &[String]) -> Result<CommentAnswer, String> {
    let f = parse_flags(args)?;
    match <[String; 1]>::try_from(f.positional) {
        Ok([id]) if !f.all => Ok(CommentAnswer::Resolve { id, note: f.note }),
        _ => Err(RESOLVE_USAGE.into()),
    }
}

/// Send the answer; returns the line to print.
pub async fn send_answer(answer: CommentAnswer) -> Result<String, (String, i32)> {
    let (id, route, body, done) = match answer {
        CommentAnswer::Reply { id, text } => (id, "replies", json!({ "text": text }), "Replied to"),
        CommentAnswer::Resolve { id, note } => (id, "resolve", json!({ "note": note }), "Resolved"),
    };
    let thread = fetch_thread(&id).await?;
    let path = format!("/comment-threads/{}/{route}", thread.id);
    match daemon_post::<CommentThreadResponse, _>(&path, Some(&body))
        .await
        .map_err(|e| (e.to_string(), 1))?
    {
        DaemonResult::Ok { data, .. } => Ok(format!("{done} comment {}.", data.thread.number)),
        DaemonResult::Err {
            status,
            error,
            message,
            ..
        } => Err((
            describe_error_with(&error, message.as_deref()),
            exit_code_for(status),
        )),
    }
}

pub async fn run_comment_answer(answer: CommentAnswer) -> Result<(), (String, i32)> {
    println!("{}", send_answer(answer).await?);
    Ok(())
}
