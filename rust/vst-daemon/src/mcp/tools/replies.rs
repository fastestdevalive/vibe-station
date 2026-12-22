//! `read_replies`: a bounded long-poll over a Rich Chat transcript, or the last
//! screenfuls of a Terminal agent.

use std::time::Duration;

use serde_json::{json, Value};
use tokio::time::Instant;
use vst_agents::skill_resolution::flatten_skill_text;
use vst_mcp::tools::{ReadRepliesArgs, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS};
use vst_routes::sessions::mcp_gate::{self, Target};
use vst_routes::sessions::{TranscriptQuery, TranscriptResponse};
use vst_types::{Channel, LifecycleState, NormalizedEvent, NormalizedEventKind};

use super::{Ctx, Outcome, Secrets};

const POLL: Duration = Duration::from_millis(400);
/// A Terminal agent takes a moment to show as busy after a paste.
const TERMINAL_MIN_WAIT: Duration = Duration::from_secs(3);
const TERMINAL_LINES: usize = 200;
/// Messages returned when no cursor is given.
const LATEST_MESSAGES: usize = 20;
/// Characters returned in one result; the oldest are dropped.
const MAX_CHARS: usize = 40_000;

const UNREADABLE: &str = "Couldn't read this agent's replies.";

/// The cursor covering `events`: one past the highest sequence number, so `0`
/// means "nothing seen" (sequence numbers start at 0).
pub(super) fn cursor_after(events: &[NormalizedEvent]) -> Option<i64> {
    events
        .iter()
        .filter_map(|e| e.log_seq)
        .max()
        .map(|seq| seq.saturating_add(1))
}

struct Message {
    role: &'static str,
    text: String,
    at: String,
    /// Set for streamed assistant text, so its pieces join up.
    turn: Option<String>,
}

pub(super) async fn read_replies(ctx: &Ctx, args: ReadRepliesArgs, secrets: &Secrets) -> Outcome {
    let t = mcp_gate::target(&ctx.deps.sessions, &args.agent_id).await?;
    let wait = Duration::from_secs(u64::from(
        args.wait_seconds
            .unwrap_or(DEFAULT_WAIT_SECONDS)
            .min(MAX_WAIT_SECONDS),
    ));
    if t.channel() == Channel::Json {
        rich_chat(ctx, &args.agent_id, args.after, wait, secrets).await
    } else {
        terminal(ctx, &args.agent_id, wait, secrets).await
    }
}

/// Events from the cursor `after` on (all pages), or the latest turns without
/// one.
async fn events(ctx: &Ctx, id: &str, after: Option<i64>) -> Result<Vec<NormalizedEvent>, String> {
    let sessions = &ctx.deps.sessions;
    let Some(cursor) = after else {
        return sessions
            .get_session_transcript_tail(id, LATEST_MESSAGES as i64)
            .await
            .map(|page| page.events)
            .map_err(|_| UNREADABLE.to_string());
    };
    // `since` is exclusive; a cursor is one past the last row seen.
    let mut since = cursor.saturating_sub(1);
    let mut out = Vec::new();
    loop {
        let query = TranscriptQuery {
            since: Some(since.to_string()),
            ..Default::default()
        };
        let page = match sessions.get_session_transcript(id, query).await {
            Ok(TranscriptResponse::Since(page)) => page,
            _ => return Err(UNREADABLE.to_string()),
        };
        let last = page.events.iter().filter_map(|e| e.log_seq).max();
        let more = page.has_more;
        out.extend(page.events);
        match last.max(page.next_seq) {
            Some(next) if more && next > since => since = next,
            _ => return Ok(out),
        }
    }
}

/// Only what the user and the agent said, plus errors.
fn messages(events: &[NormalizedEvent]) -> Vec<Message> {
    let mut out: Vec<Message> = Vec::new();
    // A tool call since the last text: the next piece is a new paragraph.
    let mut after_tool = false;
    for e in events {
        if e.superseded == Some(true) || e.cancelled == Some(true) || e.silent == Some(true) {
            continue;
        }
        let role = match e.kind {
            NormalizedEventKind::User => "user",
            NormalizedEventKind::Text => "assistant",
            NormalizedEventKind::Error => "error",
            NormalizedEventKind::ToolUse | NormalizedEventKind::ToolResult => {
                after_tool = true;
                continue;
            }
            _ => continue,
        };
        let Some(text) = e.text.as_deref().filter(|t| !t.is_empty()) else {
            continue;
        };
        let turn = (e.kind == NormalizedEventKind::Text)
            .then(|| e.turn_id.clone())
            .flatten();
        // User rows are stored with skill escaping.
        let text = if e.kind == NormalizedEventKind::User {
            flatten_skill_text(text)
        } else {
            text.to_string()
        };
        let new_paragraph = std::mem::take(&mut after_tool);
        match out.last_mut() {
            Some(last) if turn.is_some() && last.turn == turn => {
                if new_paragraph {
                    last.text.push_str("\n\n");
                }
                last.text.push_str(&text);
            }
            _ => out.push(Message {
                role,
                text,
                at: e.ts.clone(),
                turn,
            }),
        }
    }
    out
}

/// Redact, then keep the newest [`MAX_CHARS`] characters.
fn cap(mut messages: Vec<Message>, secrets: &Secrets) -> (Vec<Value>, bool) {
    let mut room = MAX_CHARS;
    let mut truncated = false;
    let mut out = Vec::new();
    while let Some(m) = messages.pop() {
        let text = secrets.redact(&m.text);
        let len = text.chars().count();
        if len > room {
            truncated = true;
            if out.is_empty() {
                let tail: String = text.chars().skip(len - room).collect();
                out.push(json!({ "role": m.role, "text": tail, "at": m.at }));
            }
            break;
        }
        room -= len;
        out.push(json!({ "role": m.role, "text": text, "at": m.at }));
    }
    out.reverse();
    (out, truncated)
}

fn busy_state(state: LifecycleState) -> bool {
    matches!(state, LifecycleState::Working | LifecycleState::NotStarted)
}

fn result(
    t: &Target,
    waiting: bool,
    messages: Vec<Value>,
    cursor: Option<String>,
    truncated: bool,
) -> Value {
    let mut out = json!({
        "state": t.session.lifecycle.state,
        "waitingForApproval": waiting,
        "messages": messages,
        "truncated": truncated,
    });
    if let Some(cursor) = cursor {
        out["cursor"] = Value::String(cursor);
    }
    out
}

async fn rich_chat(
    ctx: &Ctx,
    id: &str,
    after: Option<String>,
    wait: Duration,
    secrets: &Secrets,
) -> Outcome {
    let after = after
        .map(|c| c.parse::<u32>().map(i64::from))
        .transpose()
        .map_err(|_| "Invalid cursor.".to_string())?;
    let started = Instant::now();
    let mut was_busy = false;
    loop {
        // Re-read each time: the agent can be archived or hidden while we wait.
        let t = mcp_gate::target(&ctx.deps.sessions, id).await?;
        let settled = ctx
            .deps
            .sessions
            .json_registry
            .get(id)
            .map_or(true, |a| a.is_settled());
        let state = t.session.lifecycle.state;
        let exited = settled && matches!(state, LifecycleState::Exited | LifecycleState::Done);
        let busy = !exited && (!settled || busy_state(state));
        let waiting = mcp_gate::waiting_for_approval(&ctx.deps.sessions, &t).await;
        // Read after the state, so a turn that just ended is complete.
        let events = events(ctx, id, after).await?;
        let replied = events.iter().any(|e| {
            matches!(
                e.kind,
                NormalizedEventKind::Text | NormalizedEventKind::Error
            )
        });
        let done = waiting
            || exited
            || (!busy && (replied || was_busy || after.is_none()))
            || started.elapsed() >= wait;
        if done {
            let cursor = cursor_after(&events).max(after).unwrap_or(0);
            let mut found = messages(&events);
            if after.is_none() && found.len() > LATEST_MESSAGES {
                found.drain(..found.len() - LATEST_MESSAGES);
            }
            let (found, truncated) = cap(found, secrets);
            return Ok(result(
                &t,
                waiting,
                found,
                Some(cursor.to_string()),
                truncated,
            ));
        }
        was_busy |= busy;
        tokio::time::sleep(POLL).await;
    }
}

async fn terminal(ctx: &Ctx, id: &str, wait: Duration, secrets: &Secrets) -> Outcome {
    let started = Instant::now();
    let wait = wait.max(TERMINAL_MIN_WAIT);
    loop {
        let t = mcp_gate::target(&ctx.deps.sessions, id).await?;
        let waiting = mcp_gate::waiting_for_approval(&ctx.deps.sessions, &t).await;
        let elapsed = started.elapsed();
        let done = elapsed >= wait
            || (elapsed >= TERMINAL_MIN_WAIT
                && (waiting || !busy_state(t.session.lifecycle.state)));
        if !done {
            tokio::time::sleep(POLL).await;
            continue;
        }
        let output = ctx
            .deps
            .sessions
            .session_output(id, Some("200"))
            .await
            .map_err(|_| UNREADABLE.to_string())?
            .output;
        let lines: Vec<&str> = output.trim_end().lines().collect();
        let text = lines[lines.len().saturating_sub(TERMINAL_LINES)..].join("\n");
        let found = if text.is_empty() {
            Vec::new()
        } else {
            vec![Message {
                role: "assistant",
                text,
                at: t.session.lifecycle.last_transition_at.clone(),
                turn: None,
            }]
        };
        let (found, truncated) = cap(found, secrets);
        return Ok(result(&t, waiting, found, None, truncated));
    }
}

#[cfg(test)]
mod tests {
    use super::messages;
    use vst_types::{NormalizedEvent, NormalizedEventKind as Kind};

    fn event(kind: Kind, text: &str) -> NormalizedEvent {
        NormalizedEvent {
            kind,
            text: Some(text.to_string()),
            turn_id: Some("t1".to_string()),
            ..NormalizedEvent::default()
        }
    }

    #[test]
    fn chunks_join_tool_calls_split_and_user_rows_read_as_typed() {
        let silent = NormalizedEvent {
            silent: Some(true),
            ..event(Kind::User, "notice")
        };
        let events = [
            silent,
            event(Kind::User, "{/review x} a\\{b"),
            event(Kind::Text, "Loo"),
            event(Kind::Text, "king."),
            event(Kind::ToolUse, ""),
            event(Kind::ToolResult, ""),
            event(Kind::Text, "Done."),
        ];
        let got: Vec<String> = messages(&events).into_iter().map(|m| m.text).collect();
        assert_eq!(got, ["/review x a{b", "Looking.\n\nDone."]);
    }
}
