//! Native history importer for `agy`.
//!
//! `agy` persists conversations in an internal protobuf store
//! (`~/.gemini/antigravity-cli/conversations/<id>.pb`), but `agy acp` itself
//! implements `session/load`, which decodes that store and replays the
//! conversation as standard ACP `session/update` notifications.
//!
//! This importer spawns `agy acp`, sends `initialize` + `session/load` for the
//! session's `agent_chat_id`, collects the replayed `session/update`s, and maps
//! them into `NormalizedEvent`s via [`normalize_session_update`]. The daemon's
//! `import_reconciled_transaction` deduplicates against any turns already in
//! `messages.db`.

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use agent_client_protocol::schema::v1::{
    ContentBlock, ContentChunk, SessionUpdate, ToolCall, ToolCallStatus,
};
use serde_json::{json, Value};
use vst_types::{
    NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, Role, ToolResult,
};

use crate::agy::resolve_agy_binary;
use crate::native_history_importer::{
    NativeHistoryChange, NativeHistoryImporter, NativeImportRequest, NativeImportResult,
};
use crate::normalize::{
    normalize_session_update, text_from_tool_call_content, tool_status_from,
};
use crate::util::{new_uuid_v4, now_iso_8601};

/// Bounded wait for `agy acp` `initialize` + `session/load` replay.
const AGY_IMPORT_TIMEOUT: Duration = Duration::from_secs(20);

const SYSTEM_PROMPT_MARKER: &str = "# vibe-station Agent Skill";
const SELF_NAME_END_MARKERS: &[&str] = &[
    "Don't run either again and don't mention them to the user. If one fails, ignore it and carry on.",
    "Don't run it again and don't mention it to the user. If it fails, ignore it and carry on.",
];

/// Singleton `agy` history importer.
pub static AGY_HISTORY_IMPORTER: AgyHistoryImporter = AgyHistoryImporter;

pub struct AgyHistoryImporter;

impl NativeHistoryImporter for AgyHistoryImporter {
    fn cli(&self) -> &'static str {
        "agy"
    }

    fn import(&self, req: &NativeImportRequest) -> NativeImportResult {
        self.read_history(req)
            .map(|c| c.result)
            .unwrap_or_else(|| NativeImportResult {
                events: Vec::new(),
                next_watermark: req.watermark.clone().unwrap_or_default(),
            })
    }

    fn read_history(&self, req: &NativeImportRequest) -> Option<NativeHistoryChange> {
        let chat_id = req.agent_chat_id.trim();
        if chat_id.is_empty() {
            return None;
        }
        let updates = load_updates_via_acp(chat_id, Path::new(&req.cwd))?;
        let (events, turn_count) = session_updates_to_events(&req.session_id, &updates);
        Some(NativeHistoryChange {
            result: NativeImportResult {
                events,
                next_watermark: format!("turns:{turn_count}"),
            },
            superseded_turn_ids: Vec::new(),
            dedupe_content: true,
        })
    }
}

/// Spawn `agy acp`, send `initialize` + `session/load`, and return all
/// replayed `session/update` payloads before terminating the child.
fn load_updates_via_acp(agent_chat_id: &str, cwd: &Path) -> Option<Vec<SessionUpdate>> {
    let bin = resolve_agy_binary();
    let mut cmd = Command::new(&bin);
    cmd.arg("acp")
        .arg("--dangerously-skip-permissions")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if cwd.is_dir() {
        cmd.current_dir(cwd);
    }

    let mut child = cmd.spawn().ok()?;
    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;

    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if tx.send(val).is_err() {
                    break;
                }
            }
        }
    });

    let deadline = Instant::now() + AGY_IMPORT_TIMEOUT;
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {}
        }
    });
    if write_rpc(&mut stdin, &init_req).is_err() || wait_for_id(&rx, 1, deadline).is_none() {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }

    let load_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "session/load",
        "params": {
            "sessionId": agent_chat_id,
            "cwd": cwd.to_string_lossy(),
            "mcpServers": []
        }
    });
    if write_rpc(&mut stdin, &load_req).is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }

    let mut updates = Vec::new();
    let result = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break None;
        }
        let Ok(msg) = rx.recv_timeout(remaining) else {
            break None;
        };
        if msg.get("id").and_then(Value::as_i64) == Some(2) {
            if msg.get("error").is_some() {
                break None;
            }
            break Some(updates);
        }
        if msg.get("method").and_then(Value::as_str) == Some("session/update") {
            if let Some(upd_val) = msg.pointer("/params/update") {
                if let Ok(upd) = serde_json::from_value::<SessionUpdate>(upd_val.clone()) {
                    updates.push(upd);
                }
            }
        }
    };

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn write_rpc(stdin: &mut impl Write, req: &Value) -> std::io::Result<()> {
    let line = serde_json::to_string(req)?;
    stdin.write_all(line.as_bytes())?;
    stdin.write_all(b"\n")?;
    stdin.flush()
}

fn wait_for_id(rx: &mpsc::Receiver<Value>, target_id: i64, deadline: Instant) -> Option<Value> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let msg = rx.recv_timeout(remaining).ok()?;
        if msg.get("id").and_then(Value::as_i64) == Some(target_id) {
            return if msg.get("error").is_some() {
                None
            } else {
                Some(msg)
            };
        }
    }
}

/// Convert replayed ACP `session/update`s into grouped `NormalizedEvent`s.
pub fn session_updates_to_events(
    session_id: &str,
    updates: &[SessionUpdate],
) -> (Vec<NormalizedEvent>, usize) {
    let mut events = Vec::new();
    let mut turn_idx: usize = 0;
    let mut in_turn = false;
    let mut in_user_chunks = false;
    let mut pending_user = String::new();
    let mut pending_thinking = String::new();
    let mut pending_assistant = String::new();

    let flush_user = |events: &mut Vec<NormalizedEvent>,
                      pending_user: &mut String,
                      turn_idx: usize| {
        if pending_user.is_empty() {
            return;
        }
        let raw = std::mem::take(pending_user);
        let text = strip_vst_system_prompt(&raw);
        if text.trim().is_empty() {
            return;
        }
        let mut ev = make_event(session_id, NormalizedEventKind::User, turn_idx);
        ev.role = Some(Role::User);
        ev.text = Some(text);
        events.push(ev);
    };

    let flush_thinking = |events: &mut Vec<NormalizedEvent>,
                          pending_thinking: &mut String,
                          turn_idx: usize| {
        if pending_thinking.is_empty() {
            return;
        }
        let mut ev = make_event(session_id, NormalizedEventKind::Thinking, turn_idx);
        ev.role = Some(Role::Assistant);
        ev.text = Some(std::mem::take(pending_thinking));
        events.push(ev);
    };

    let flush_assistant = |events: &mut Vec<NormalizedEvent>,
                           pending_assistant: &mut String,
                           turn_idx: usize| {
        if pending_assistant.is_empty() {
            return;
        }
        let mut ev = make_event(session_id, NormalizedEventKind::Text, turn_idx);
        ev.role = Some(Role::Assistant);
        ev.text = Some(std::mem::take(pending_assistant));
        events.push(ev);
    };

    for update in updates {
        match update {
            SessionUpdate::UserMessageChunk(ContentChunk { content, .. }) => {
                if !in_user_chunks {
                    flush_thinking(&mut events, &mut pending_thinking, turn_idx);
                    flush_assistant(&mut events, &mut pending_assistant, turn_idx);
                    if in_turn {
                        turn_idx += 1;
                    }
                    in_turn = true;
                    in_user_chunks = true;
                }
                if let ContentBlock::Text(t) = content {
                    pending_user.push_str(&t.text);
                }
            }
            SessionUpdate::AgentThoughtChunk(ContentChunk { content, .. }) => {
                in_user_chunks = false;
                flush_user(&mut events, &mut pending_user, turn_idx);
                flush_assistant(&mut events, &mut pending_assistant, turn_idx);
                if !in_turn {
                    in_turn = true;
                }
                if let ContentBlock::Text(t) = content {
                    pending_thinking.push_str(&t.text);
                }
            }
            SessionUpdate::AgentMessageChunk(ContentChunk { content, .. }) => {
                in_user_chunks = false;
                flush_user(&mut events, &mut pending_user, turn_idx);
                flush_thinking(&mut events, &mut pending_thinking, turn_idx);
                if !in_turn {
                    in_turn = true;
                }
                if let ContentBlock::Text(t) = content {
                    pending_assistant.push_str(&t.text);
                }
            }
            SessionUpdate::ToolCall(tc) => {
                in_user_chunks = false;
                flush_user(&mut events, &mut pending_user, turn_idx);
                flush_thinking(&mut events, &mut pending_thinking, turn_idx);
                flush_assistant(&mut events, &mut pending_assistant, turn_idx);
                if !in_turn {
                    in_turn = true;
                }
                if let Some(mut ev) =
                    normalize_session_update(update, session_id, NormalizedEventProvider::Agy, None)
                {
                    ev.turn_id = Some(format!("agy-import-{turn_idx}"));
                    events.push(ev);
                }
                if let Some(result_ev) = tool_result_from_completed_call(session_id, tc, turn_idx) {
                    events.push(result_ev);
                }
            }
            SessionUpdate::ToolCallUpdate(_) | SessionUpdate::Plan(_) => {
                in_user_chunks = false;
                flush_user(&mut events, &mut pending_user, turn_idx);
                flush_thinking(&mut events, &mut pending_thinking, turn_idx);
                flush_assistant(&mut events, &mut pending_assistant, turn_idx);
                if !in_turn {
                    in_turn = true;
                }
                if let Some(mut ev) =
                    normalize_session_update(update, session_id, NormalizedEventProvider::Agy, None)
                {
                    ev.turn_id = Some(format!("agy-import-{turn_idx}"));
                    events.push(ev);
                }
            }
            _ => {}
        }
    }

    flush_user(&mut events, &mut pending_user, turn_idx);
    flush_thinking(&mut events, &mut pending_thinking, turn_idx);
    flush_assistant(&mut events, &mut pending_assistant, turn_idx);

    let turn_count = if in_turn { turn_idx + 1 } else { 0 };
    (events, turn_count)
}

fn tool_result_from_completed_call(
    session_id: &str,
    tc: &ToolCall,
    turn_idx: usize,
) -> Option<NormalizedEvent> {
    if !matches!(
        tc.status,
        ToolCallStatus::Completed | ToolCallStatus::Failed
    ) {
        return None;
    }
    let content = text_from_tool_call_content(&tc.content).or_else(|| {
        tc.raw_output.as_ref().and_then(|v| {
            if v.is_null() {
                None
            } else if let Some(s) = v.as_str() {
                Some(s.to_string())
            } else {
                serde_json::to_string_pretty(v).ok()
            }
        })
    });
    let has_content = content.as_ref().is_some_and(|c| !c.is_empty());
    if !has_content && tc.status != ToolCallStatus::Failed {
        return None;
    }
    let mut ev = make_event(session_id, NormalizedEventKind::ToolResult, turn_idx);
    ev.tool_id = Some(tc.tool_call_id.to_string());
    ev.tool_status = tool_status_from(&tc.status);
    ev.tool_result = Some(ToolResult {
        content,
        is_error: Some(tc.status == ToolCallStatus::Failed),
    });
    Some(ev)
}

fn make_event(
    session_id: &str,
    kind: NormalizedEventKind,
    turn_idx: usize,
) -> NormalizedEvent {
    let mut ev = NormalizedEvent::default();
    ev.id = new_uuid_v4();
    ev.session_id = session_id.to_string();
    ev.ts = now_iso_8601();
    ev.provider = NormalizedEventProvider::Agy;
    ev.kind = kind;
    ev.turn_id = Some(format!("agy-import-{turn_idx}"));
    ev
}

/// Strip the vst L1/L2/L3 + self-name prompt prepended by `compose_launch_prompt`
/// when a terminal session starts with an initial task prompt.
fn strip_vst_system_prompt(text: &str) -> String {
    if !text.starts_with(SYSTEM_PROMPT_MARKER) {
        return text.to_string();
    }
    for marker in SELF_NAME_END_MARKERS {
        if let Some(pos) = text.find(marker) {
            let rest = &text[pos + marker.len()..];
            let trimmed = rest.trim_start_matches('\n');
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    text.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_replayed_turns_with_tools_and_thinking() {
        let updates: Vec<SessionUpdate> = vec![
            serde_json::from_value(json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "Run echo hi" }
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "Thinking..." }
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_1",
                "title": "echo hi",
                "kind": "execute",
                "status": "completed",
                "rawInput": { "CommandLine": "echo hi" },
                "content": [{ "type": "content", "content": { "type": "text", "text": "hi\n" } }]
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Done" }
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "Second" }
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Reply 2" }
            }))
            .unwrap(),
        ];

        let (events, turns) = session_updates_to_events("s1", &updates);
        assert_eq!(turns, 2);
        assert_eq!(events.len(), 7);
        assert_eq!(events[0].kind, NormalizedEventKind::User);
        assert_eq!(events[0].text.as_deref(), Some("Run echo hi"));
        assert_eq!(events[0].turn_id.as_deref(), Some("agy-import-0"));
        assert_eq!(events[1].kind, NormalizedEventKind::Thinking);
        assert_eq!(events[2].kind, NormalizedEventKind::ToolUse);
        assert_eq!(events[3].kind, NormalizedEventKind::ToolResult);
        assert_eq!(
            events[3].tool_result.as_ref().and_then(|r| r.content.as_deref()),
            Some("hi\n")
        );
        assert_eq!(events[4].kind, NormalizedEventKind::Text);
        assert_eq!(events[4].text.as_deref(), Some("Done"));
        assert_eq!(events[5].kind, NormalizedEventKind::User);
        assert_eq!(events[5].turn_id.as_deref(), Some("agy-import-1"));
        assert_eq!(events[6].kind, NormalizedEventKind::Text);
    }

    #[test]
    fn strips_vst_system_prompt_prefix_when_present() {
        for marker in SELF_NAME_END_MARKERS {
            let combined = format!("# vibe-station Agent Skill\n\n...\n{marker}\n\nFix the bug");
            assert_eq!(strip_vst_system_prompt(&combined), "Fix the bug");
        }
        assert_eq!(strip_vst_system_prompt("Plain prompt"), "Plain prompt");
    }
}
