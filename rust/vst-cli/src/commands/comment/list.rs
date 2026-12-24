//! `vst comment list [--all] [--worktree <id> | --project <id>] [--json]`

use vst_types::rest::comment_threads::CommentThreadListResponse;
use vst_types::CommentThread;

use super::{
    anchor_label, comments_path, describe_error_with, exit_code_for, parse_flags, place_label,
};
use crate::client::{daemon_get, DaemonResult};
use crate::output::format_table;
use crate::preflight::preflight;

#[derive(Clone, Debug, PartialEq)]
pub struct CommentListOptions {
    /// `/worktrees/:id/comment-threads` or `/projects/:id/comment-threads`.
    pub path: String,
    /// Resolved threads too.
    pub all: bool,
    pub json: bool,
}

pub fn parse_comment_list_options(args: &[String]) -> Result<CommentListOptions, String> {
    let f = parse_flags(args)?;
    if !f.positional.is_empty() {
        return Err(
            "Usage: vst comment list [--all] [--worktree <id> | --project <id>] [--json]".into(),
        );
    }
    Ok(CommentListOptions {
        path: comments_path(f.worktree, f.project)?,
        all: f.all,
        json: f.json,
    })
}

/// Request path with the status filter (the daemon's default is `open`).
pub fn request_path(opts: &CommentListOptions) -> String {
    if opts.all {
        format!("{}?status=all", opts.path)
    } else {
        opts.path.clone()
    }
}

fn one_line(s: &str, max: usize) -> String {
    let flat: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if flat.chars().count() > max {
        let cut: String = flat.chars().take(max.saturating_sub(1)).collect();
        format!("{cut}…")
    } else {
        flat
    }
}

/// Table lines: id, number, anchor, `file:lines`, first comment.
pub fn render_table(threads: &[CommentThread]) -> Vec<String> {
    let rows: Vec<Vec<String>> = threads
        .iter()
        .map(|t| {
            vec![
                t.id.clone(),
                t.number.to_string(),
                anchor_label(t).to_string(),
                one_line(&place_label(t), 60),
                one_line(t.messages.first().map_or("", |m| &m.text), 60),
            ]
        })
        .collect();
    format_table(&["ID", "#", "ANCHOR", "WHERE", "COMMENT"], &rows)
}

/// What `vst comment list` prints: the JSON array with `--json`, else a table
/// (or a one-line notice when there are none).
pub fn render_output(json: bool, threads: &[CommentThread]) -> Vec<String> {
    if json {
        return vec![serde_json::to_string_pretty(threads).unwrap_or_else(|_| "[]".into())];
    }
    if threads.is_empty() {
        return vec!["No comments.".to_string()];
    }
    render_table(threads)
}

/// Fetch a threads list, mapping failures to the CLI's `(message, exit code)`.
pub async fn fetch_threads(path: &str) -> Result<Vec<CommentThread>, (String, i32)> {
    preflight().await;
    let result = daemon_get::<CommentThreadListResponse>(path)
        .await
        .map_err(|e| (e.to_string(), 1))?;
    match result {
        DaemonResult::Ok { data, .. } => Ok(data.threads),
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

pub async fn run_comment_list(opts: CommentListOptions) -> Result<(), (String, i32)> {
    let threads = fetch_threads(&request_path(&opts)).await?;
    render_output(opts.json, &threads)
        .iter()
        .for_each(|l| println!("{l}"));
    Ok(())
}
