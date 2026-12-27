//! `vst comment show <id> [--json]`

use vst_types::comment_format::spot_line;
use vst_types::rest::comment_threads::CommentThreadResponse;
use vst_types::{CommentTarget, CommentThread};

use super::list::fetch_threads;
use super::{
    anchor_label, comments_path, describe_error_with, exit_code_for, parse_flags, place_label,
    quote_of,
};
use crate::client::{daemon_get, DaemonResult};
use crate::preflight::preflight;

#[derive(Clone, Debug, PartialEq)]
pub struct CommentShowOptions {
    /// A thread id, or a prefix of one in the caller's scope.
    pub id: String,
    pub json: bool,
}

pub fn parse_comment_show_options(args: &[String]) -> Result<CommentShowOptions, String> {
    let f = parse_flags(args)?;
    if f.positional.len() != 1 || f.all || f.worktree.is_some() || f.project.is_some() {
        return Err("Usage: vst comment show <id> [--json]".into());
    }
    Ok(CommentShowOptions {
        id: f.positional[0].clone(),
        json: f.json,
    })
}

/// Human-readable detail lines.
pub fn render_detail(t: &CommentThread) -> Vec<String> {
    let mut out = vec![
        format!("Comment {} ({})", t.number, t.id),
        format!("Where:   {}", place_label(t)),
        format!("Anchor:  {}", anchor_label(t)),
    ];
    if t.resolved_at.is_some() {
        out.push("Status:  resolved".to_string());
    }
    if let CommentTarget::Page(r) | CommentTarget::Video(r) | CommentTarget::Device(r) = &t.target {
        out.extend(spot_line(r).map(|spot| format!("Spot:    {spot}")));
    }
    if let Some(quote) = quote_of(&t.target).filter(|q| !q.is_empty()) {
        out.push("Quote:".to_string());
        out.extend(quote.lines().map(|l| format!("  | {l}")));
    }
    for m in &t.messages {
        out.push(format!("Comment from {}:", m.author));
        out.extend(m.text.lines().map(|l| format!("  | {l}")));
    }
    out
}

/// The one thread of the caller's scope whose id starts with `prefix`.
async fn by_prefix(prefix: &str) -> Result<CommentThread, (String, i32)> {
    let missing = || ("not found".to_string(), 2);
    let Ok(path) = comments_path(None, None) else {
        return Err(missing());
    };
    let mut matches: Vec<CommentThread> = fetch_threads(&format!("{path}?status=all"))
        .await?
        .into_iter()
        .filter(|t| t.id.starts_with(prefix))
        .collect();
    match matches.len() {
        0 => Err(missing()),
        1 => Ok(matches.remove(0)),
        n => Err((
            format!("'{prefix}' matches {n} comments; use more of the id"),
            1,
        )),
    }
}

/// Fetch one thread, mapping failures to `(message, exit code)` (404 -> 2).
pub async fn fetch_thread(id: &str) -> Result<CommentThread, (String, i32)> {
    preflight().await;
    let result = daemon_get::<CommentThreadResponse>(&format!("/comment-threads/{id}"))
        .await
        .map_err(|e| (e.to_string(), 1))?;
    match result {
        DaemonResult::Ok { data, .. } => Ok(data.thread),
        DaemonResult::Err { status: 404, .. } if !id.is_empty() => by_prefix(id).await,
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

/// What `vst comment show` prints.
pub fn render_output(json: bool, thread: &CommentThread) -> Vec<String> {
    if json {
        return vec![serde_json::to_string_pretty(thread).unwrap_or_else(|_| "{}".into())];
    }
    render_detail(thread)
}

pub async fn run_comment_show(opts: CommentShowOptions) -> Result<(), (String, i32)> {
    let thread = fetch_thread(&opts.id).await?;
    render_output(opts.json, &thread)
        .iter()
        .for_each(|l| println!("{l}"));
    Ok(())
}
