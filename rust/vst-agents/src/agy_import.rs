//! Native history importer for `agy`.
//!
//! `agy` persists conversations in an internal protobuf store
//! (`~/.gemini/antigravity-cli/conversations/<id>.pb`), but `agy acp` itself
//! implements `session/load`, which decodes that store and replays the
//! conversation as standard ACP `session/update` notifications.
//!
//! This importer spawns `agy --settings <AGY_ASK_SETTINGS> acp` (read-only:
//! never `--dangerously-skip-permissions`), sends `initialize` + `session/load`
//! for the session's `agent_chat_id`, collects the replayed `session/update`s,
//! and maps them into `NormalizedEvent`s via [`normalize_session_update`]. The
//! daemon's `import_reconciled_transaction` deduplicates against any turns
//! already in `messages.db`.

use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    ContentBlock, ContentChunk, SessionUpdate, ToolCall, ToolCallStatus,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use vst_types::{NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, Role, ToolResult};

use crate::agy::{resolve_agy_binary, AGY_ASK_SETTINGS};
use crate::context::effective_path;
use crate::native_history_importer::{
    NativeHistoryChange, NativeHistoryImporter, NativeImportRequest, NativeImportResult,
};
use crate::normalize::{normalize_session_update, text_from_tool_call_content, tool_status_from};
use crate::util::{new_uuid_v4, now_iso_8601};

/// Bounded wait for `agy acp` `initialize` + `session/load` replay.
const AGY_IMPORT_TIMEOUT: Duration = Duration::from_secs(20);
/// Cap single JSON-RPC line length and total stdout bytes to bound memory.
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 16 * 1024 * 1024;

const SYSTEM_PROMPT_MARKER: &str = "# vibe-station Agent Skill";
pub(crate) const USER_TASK_MARKER: &str = "<!-- vst:user-task -->";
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
        let updates = load_updates_via_acp_blocking(chat_id, Path::new(&req.cwd))?;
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

fn load_updates_via_acp_blocking(agent_chat_id: &str, cwd: &Path) -> Option<Vec<SessionUpdate>> {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.block_on(load_updates_via_acp(agent_chat_id, cwd)),
        Err(_) => {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()?;
            rt.block_on(load_updates_via_acp(agent_chat_id, cwd))
        }
    }
}

/// Spawn `agy --settings <AGY_ASK_SETTINGS> acp`, send `initialize` +
/// `session/load`, and return all replayed `session/update` payloads.
/// `kill_on_drop(true)` ensures the child is killed on timeout or early return.
async fn load_updates_via_acp(agent_chat_id: &str, cwd: &Path) -> Option<Vec<SessionUpdate>> {
    let bin = resolve_agy_binary();
    let mut cmd = Command::new(&bin);
    cmd.args(["--settings", AGY_ASK_SETTINGS, "acp"])
        .env("PATH", effective_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if cwd.is_dir() {
        cmd.current_dir(cwd);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            tracing::warn!(binary = %bin, error = %err, "[agy-import] failed to spawn agy acp");
            return None;
        }
    };
    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let mut reader = BufReader::new(stdout);

    let fut = async {
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {}
            }
        });
        write_rpc(&mut stdin, &init_req).await?;
        let init_resp =
            read_until_response(&mut reader, &mut stdin, 1, None, &mut Vec::new()).await?;
        if let Some(false) = init_resp
            .pointer("/result/agentCapabilities/loadSession")
            .and_then(Value::as_bool)
        {
            tracing::warn!("[agy-import] agy acp reported loadSession=false");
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
        write_rpc(&mut stdin, &load_req).await?;
        let mut updates = Vec::new();
        read_until_response(
            &mut reader,
            &mut stdin,
            2,
            Some(agent_chat_id),
            &mut updates,
        )
        .await?;
        Some(updates)
    };

    match tokio::time::timeout(AGY_IMPORT_TIMEOUT, fut).await {
        Ok(res) => res,
        Err(_) => {
            tracing::warn!(
                timeout_secs = AGY_IMPORT_TIMEOUT.as_secs(),
                "[agy-import] timed out waiting for agy acp session/load"
            );
            None
        }
    }
}

async fn write_rpc(stdin: &mut ChildStdin, req: &Value) -> Option<()> {
    let mut line = serde_json::to_string(req).ok()?;
    line.push('\n');
    stdin.write_all(line.as_bytes()).await.ok()?;
    stdin.flush().await.ok()
}

async fn read_until_response(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    stdin: &mut ChildStdin,
    target_id: i64,
    session_id_filter: Option<&str>,
    updates: &mut Vec<SessionUpdate>,
) -> Option<Value> {
    let mut total_bytes: usize = 0;
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await.ok()?;
        if n == 0 {
            tracing::warn!(
                target_id,
                "[agy-import] agy acp stdout reached EOF before response"
            );
            return None;
        }
        if n > MAX_LINE_BYTES {
            tracing::warn!(bytes = n, "[agy-import] stdout line exceeded cap; aborting");
            return None;
        }
        total_bytes = total_bytes.saturating_add(n);
        if total_bytes > MAX_TOTAL_BYTES {
            tracing::warn!(
                total_bytes,
                "[agy-import] total stdout exceeded cap; aborting"
            );
            return None;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            tracing::debug!("[agy-import] skipping non-JSON line from agy acp");
            continue;
        };

        let method = msg.get("method").and_then(Value::as_str);
        // JSON-RPC 2.0 response: no `method`, has `id`, and has `result` or `error`.
        if method.is_none()
            && msg.get("id").and_then(Value::as_i64) == Some(target_id)
            && (msg.get("result").is_some() || msg.get("error").is_some())
        {
            if let Some(err) = msg.get("error") {
                let code = err.get("code").and_then(Value::as_i64);
                let message = err.get("message").and_then(Value::as_str);
                tracing::warn!(
                    target_id,
                    ?code,
                    ?message,
                    "[agy-import] RPC error from agy acp"
                );
                return None;
            }
            return Some(msg);
        }

        // Server-to-client request (has both `id` and `method`): reply -32601 so agy acp never stalls.
        if let (Some(req_id), Some(m)) = (msg.get("id"), method) {
            tracing::debug!(
                method = m,
                "[agy-import] replying -32601 to server request during import"
            );
            let err_reply = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32601, "message": "Method not found during history import" }
            });
            let _ = write_rpc(stdin, &err_reply).await;
            continue;
        }

        // Notification `session/update`.
        if method == Some("session/update") {
            if let Some(expected_sid) = session_id_filter {
                let sid = msg.pointer("/params/sessionId").and_then(Value::as_str);
                if sid != Some(expected_sid) {
                    continue;
                }
            }
            if let Some(upd_val) = msg.pointer("/params/update") {
                match serde_json::from_value::<SessionUpdate>(upd_val.clone()) {
                    Ok(upd) => updates.push(upd),
                    Err(err) => {
                        let tag = upd_val.get("sessionUpdate").and_then(Value::as_str);
                        tracing::debug!(?tag, error = %err, "[agy-import] failed to parse SessionUpdate");
                    }
                }
            }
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
    let mut turn_has_events = false;
    let mut in_user_chunks = false;
    let mut pending_user = String::new();
    let mut pending_thinking = String::new();
    let mut pending_assistant = String::new();
    let mut pending_assistant_id: Option<String> = None;
    let mut emitted_tool_results: HashSet<String> = HashSet::new();

    let flush_user = |events: &mut Vec<NormalizedEvent>,
                      pending_user: &mut String,
                      turn_idx: usize,
                      turn_has_events: &mut bool| {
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
        *turn_has_events = true;
    };

    let flush_thinking = |events: &mut Vec<NormalizedEvent>,
                          pending_thinking: &mut String,
                          turn_idx: usize,
                          turn_has_events: &mut bool| {
        if pending_thinking.is_empty() {
            return;
        }
        let mut ev = make_event(session_id, NormalizedEventKind::Thinking, turn_idx);
        ev.role = Some(Role::Assistant);
        ev.text = Some(std::mem::take(pending_thinking));
        events.push(ev);
        *turn_has_events = true;
    };

    let flush_assistant = |events: &mut Vec<NormalizedEvent>,
                           pending_assistant: &mut String,
                           pending_assistant_id: &mut Option<String>,
                           turn_idx: usize,
                           turn_has_events: &mut bool| {
        if pending_assistant.is_empty() {
            return;
        }
        let mut ev = make_event(session_id, NormalizedEventKind::Text, turn_idx);
        ev.role = Some(Role::Assistant);
        ev.text = Some(std::mem::take(pending_assistant));
        ev.native_message_id = pending_assistant_id.take();
        events.push(ev);
        *turn_has_events = true;
    };

    for update in updates {
        match update {
            SessionUpdate::UserMessageChunk(ContentChunk { content, .. }) => {
                if !in_user_chunks {
                    flush_thinking(
                        &mut events,
                        &mut pending_thinking,
                        turn_idx,
                        &mut turn_has_events,
                    );
                    flush_assistant(
                        &mut events,
                        &mut pending_assistant,
                        &mut pending_assistant_id,
                        turn_idx,
                        &mut turn_has_events,
                    );
                    if turn_has_events {
                        turn_idx += 1;
                        turn_has_events = false;
                    }
                    in_user_chunks = true;
                }
                if let ContentBlock::Text(t) = content {
                    pending_user.push_str(&t.text);
                }
            }
            SessionUpdate::AgentThoughtChunk(ContentChunk { content, .. }) => {
                in_user_chunks = false;
                flush_user(
                    &mut events,
                    &mut pending_user,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_assistant(
                    &mut events,
                    &mut pending_assistant,
                    &mut pending_assistant_id,
                    turn_idx,
                    &mut turn_has_events,
                );
                if let ContentBlock::Text(t) = content {
                    pending_thinking.push_str(&t.text);
                } else {
                    flush_thinking(
                        &mut events,
                        &mut pending_thinking,
                        turn_idx,
                        &mut turn_has_events,
                    );
                    if let Some(mut ev) = normalize_session_update(
                        update,
                        session_id,
                        NormalizedEventProvider::Agy,
                        None,
                    ) {
                        ev.turn_id = Some(format!("agy-import-{turn_idx}"));
                        events.push(ev);
                        turn_has_events = true;
                    }
                }
            }
            SessionUpdate::AgentMessageChunk(ContentChunk {
                content,
                message_id,
                ..
            }) => {
                in_user_chunks = false;
                flush_user(
                    &mut events,
                    &mut pending_user,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_thinking(
                    &mut events,
                    &mut pending_thinking,
                    turn_idx,
                    &mut turn_has_events,
                );
                if let ContentBlock::Text(t) = content {
                    pending_assistant.push_str(&t.text);
                    // Chunks are merged into one row: the last id wins.
                    if let Some(id) = message_id {
                        pending_assistant_id = Some(id.0.to_string());
                    }
                } else {
                    flush_assistant(
                        &mut events,
                        &mut pending_assistant,
                        &mut pending_assistant_id,
                        turn_idx,
                        &mut turn_has_events,
                    );
                    if let Some(mut ev) = normalize_session_update(
                        update,
                        session_id,
                        NormalizedEventProvider::Agy,
                        None,
                    ) {
                        ev.turn_id = Some(format!("agy-import-{turn_idx}"));
                        events.push(ev);
                        turn_has_events = true;
                    }
                }
            }
            SessionUpdate::ToolCall(tc) => {
                in_user_chunks = false;
                flush_user(
                    &mut events,
                    &mut pending_user,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_thinking(
                    &mut events,
                    &mut pending_thinking,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_assistant(
                    &mut events,
                    &mut pending_assistant,
                    &mut pending_assistant_id,
                    turn_idx,
                    &mut turn_has_events,
                );
                if let Some(mut ev) =
                    normalize_session_update(update, session_id, NormalizedEventProvider::Agy, None)
                {
                    ev.turn_id = Some(format!("agy-import-{turn_idx}"));
                    events.push(ev);
                    turn_has_events = true;
                }
                if let Some(result_ev) = tool_result_from_completed_call(session_id, tc, turn_idx) {
                    if emitted_tool_results.insert(tc.tool_call_id.to_string()) {
                        events.push(result_ev);
                        turn_has_events = true;
                    }
                }
            }
            SessionUpdate::ToolCallUpdate(tcu) => {
                in_user_chunks = false;
                flush_user(
                    &mut events,
                    &mut pending_user,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_thinking(
                    &mut events,
                    &mut pending_thinking,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_assistant(
                    &mut events,
                    &mut pending_assistant,
                    &mut pending_assistant_id,
                    turn_idx,
                    &mut turn_has_events,
                );
                if emitted_tool_results.contains(&tcu.tool_call_id.to_string()) {
                    continue;
                }
                if let Some(mut ev) =
                    normalize_session_update(update, session_id, NormalizedEventProvider::Agy, None)
                {
                    ev.turn_id = Some(format!("agy-import-{turn_idx}"));
                    if ev.kind == NormalizedEventKind::ToolResult {
                        emitted_tool_results.insert(tcu.tool_call_id.to_string());
                    }
                    events.push(ev);
                    turn_has_events = true;
                }
            }
            SessionUpdate::Plan(_) => {
                in_user_chunks = false;
                flush_user(
                    &mut events,
                    &mut pending_user,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_thinking(
                    &mut events,
                    &mut pending_thinking,
                    turn_idx,
                    &mut turn_has_events,
                );
                flush_assistant(
                    &mut events,
                    &mut pending_assistant,
                    &mut pending_assistant_id,
                    turn_idx,
                    &mut turn_has_events,
                );
                if let Some(mut ev) =
                    normalize_session_update(update, session_id, NormalizedEventProvider::Agy, None)
                {
                    ev.turn_id = Some(format!("agy-import-{turn_idx}"));
                    events.push(ev);
                    turn_has_events = true;
                }
            }
            _ => {}
        }
    }

    flush_user(
        &mut events,
        &mut pending_user,
        turn_idx,
        &mut turn_has_events,
    );
    flush_thinking(
        &mut events,
        &mut pending_thinking,
        turn_idx,
        &mut turn_has_events,
    );
    flush_assistant(
        &mut events,
        &mut pending_assistant,
        &mut pending_assistant_id,
        turn_idx,
        &mut turn_has_events,
    );

    let turn_count = if turn_has_events {
        turn_idx + 1
    } else {
        turn_idx
    };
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

fn make_event(session_id: &str, kind: NormalizedEventKind, turn_idx: usize) -> NormalizedEvent {
    let mut ev = NormalizedEvent::default();
    ev.id = new_uuid_v4();
    ev.session_id = session_id.to_string();
    ev.ts = now_iso_8601();
    ev.provider = NormalizedEventProvider::Agy;
    ev.kind = kind;
    ev.turn_id = Some(format!("agy-import-{turn_idx}"));
    ev
}

/// Strip the vst L1/L2/L3 (+ optional self-name) prompt prepended by
/// `compose_launch_prompt` when a terminal session starts with an initial task.
fn strip_vst_system_prompt(text: &str) -> String {
    if !text.starts_with(SYSTEM_PROMPT_MARKER) {
        return text.to_string();
    }
    if let Some(pos) = text.rfind(USER_TASK_MARKER) {
        let rest = &text[pos + USER_TASK_MARKER.len()..];
        return rest.trim_start_matches('\n').to_string();
    }
    for marker in SELF_NAME_END_MARKERS {
        if let Some(pos) = text.rfind(marker) {
            let rest = &text[pos + marker.len()..];
            return rest.trim_start_matches('\n').to_string();
        }
    }
    text.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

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
            // Duplicate ToolCallUpdate for same toolCallId must not emit a second ToolResult.
            serde_json::from_value(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_1",
                "status": "completed",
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
            events[3]
                .tool_result
                .as_ref()
                .and_then(|r| r.content.as_deref()),
            Some("hi\n")
        );
        assert_eq!(events[4].kind, NormalizedEventKind::Text);
        assert_eq!(events[4].text.as_deref(), Some("Done"));
        assert_eq!(events[5].kind, NormalizedEventKind::User);
        assert_eq!(events[5].turn_id.as_deref(), Some("agy-import-1"));
        assert_eq!(events[6].kind, NormalizedEventKind::Text);
    }

    #[test]
    fn maps_failed_tool_call_and_skips_empty_user_chunks() {
        let updates: Vec<SessionUpdate> = vec![
            serde_json::from_value(json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "   \n" }
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "Do thing" }
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_fail",
                "title": "bad cmd",
                "kind": "execute",
                "status": "failed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "boom" } }]
            }))
            .unwrap(),
        ];

        let (events, turns) = session_updates_to_events("s1", &updates);
        assert_eq!(turns, 1);
        assert_eq!(events[0].turn_id.as_deref(), Some("agy-import-0"));
        assert_eq!(events[2].kind, NormalizedEventKind::ToolResult);
        assert_eq!(
            events[2].tool_result.as_ref().and_then(|r| r.is_error),
            Some(true)
        );
    }

    #[test]
    fn strips_vst_system_prompt_including_self_name_off() {
        let with_task_marker = format!(
            "# vibe-station Agent Skill\n\n## Context\n...\n{USER_TASK_MARKER}\nFix the bug"
        );
        assert_eq!(strip_vst_system_prompt(&with_task_marker), "Fix the bug");

        let only_system = format!("# vibe-station Agent Skill\n\n{USER_TASK_MARKER}\n");
        assert_eq!(strip_vst_system_prompt(&only_system), "");

        for marker in SELF_NAME_END_MARKERS {
            let combined = format!("# vibe-station Agent Skill\n\n...\n{marker}\n\nFix the bug");
            assert_eq!(strip_vst_system_prompt(&combined), "Fix the bug");
        }
        assert_eq!(strip_vst_system_prompt("Plain prompt"), "Plain prompt");
    }

    #[test]
    fn load_updates_via_acp_handles_server_requests_and_filtering() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-agy.py");
        std::fs::write(
            &script,
            r#"#!/usr/bin/env python3
import json, sys

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    if m == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":{"agentCapabilities":{"loadSession":True}}}) + "\n")
        sys.stdout.flush()
    elif m == "session/load":
        # Server-initiated request with id=2 must NOT be confused with response id=2!
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":2,"method":"fs/ping","params":{}}) + "\n")
        sys.stdout.flush()
        reply = json.loads(sys.stdin.readline())
        assert reply["id"] == 2 and reply["error"]["code"] == -32601
        # Update for another sessionId must be filtered out.
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"NOPE"}}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"chat-1","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"Hi"}}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"chat-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello"}}}}) + "\n")
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":{"sessionId":"chat-1"}}) + "\n")
        sys.stdout.flush()
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let prev = std::env::var_os("AGY_BIN");
        std::env::set_var("AGY_BIN", &script);
        let res = AGY_HISTORY_IMPORTER.read_history(&NativeImportRequest {
            session_id: "s1".into(),
            agent_chat_id: "chat-1".into(),
            cwd: dir.path().to_string_lossy().into_owned(),
            watermark: None,
            account_dir: None,
        });
        match prev {
            Some(v) => std::env::set_var("AGY_BIN", v),
            None => std::env::remove_var("AGY_BIN"),
        }

        let change = res.expect("expected imported history");
        assert_eq!(change.result.next_watermark, "turns:1");
        assert_eq!(change.result.events.len(), 2);
        assert_eq!(change.result.events[0].text.as_deref(), Some("Hi"));
        assert_eq!(change.result.events[1].text.as_deref(), Some("Hello"));
    }
}
