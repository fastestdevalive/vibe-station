//! At-rest muse native-store adapter (Decision 18).
//! Reads a muse session `.jsonl` (`~/.local/share/muse/sessions/<yyyy>/<mm>/<dd>/<uuid>/session.jsonl`)
//! read-only and normalizes its COMPLETE terminal turns into `NormalizedEvent`s.
//!
//! A session file is an append-only JSONL of versioned records. User turns are
//! marked by `runtime.user_intent.accepted` (`payload.model_messages[].content`),
//! assistant text by `runtime.session` frames with `kind=run` and
//! `event.kind=assistant_message_committed` (`event.text`), and tool rows by
//! `run:assistant_tool_calls_committed` (`event.tool_calls[{call_id,name,args}]`)
//! / `run:tool_result_batch_committed` (`event.results[{tool_call_id,text}]`);
//! usage comes from `run:model_completed` (`event.usage`). Frames wrapped in a
//! `retained_frame` are unwrapped (`children[0].record_json` is a JSON string).
//!
//! A turn (from its user-intent frame) is only emitted once COMPLETE —
//! it carries a `model_completed` frame with `finish_reason: "stop"`, or a
//! later user turn / `session.end` frame follows it — so an in-flight
//! terminal turn never imports (and never loses) its assistant half, and a
//! finished turn in a still-open terminal session imports on toggle. The
//! watermark is the decimal 1-based physical line count through the last
//! complete turn; a partial final line (no trailing newline) is left for the
//! next import. The parse is line-by-line, tolerant (unparseable lines are
//! skipped, never fatal), and bounded (files >512 MB and lines >8 MB are
//! skipped, per the omp importer precedent).

use std::path::{Path, PathBuf};

use serde_json::Value;
use vst_types::{
    NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, Role, ToolResult, UsageInfo,
};

use crate::native_history_importer::{
    NativeHistoryImporter, NativeImportRequest, NativeImportResult,
};
use crate::util::{ms_to_iso_8601, new_uuid_v4};

/// Refuse files larger than this (streams ~normal size; a runaway export is
/// a memory cliff if inlined). Mirrors `omp_import::OMP_IMPORT_MAX_BYTES`.
pub const MUSE_IMPORT_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// Skip any single line larger than this without indexing it.
pub const MUSE_IMPORT_MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

/// One retained-store line, unwrapped: 1-based physical line number plus the
/// byte span and the inner record's `recorded_at` (only what pass 1 needs).
struct Frame {
    line: usize,
    offset: u64,
    len: usize,
    recorded_at_us: Option<i64>,
}

/// Unwrap one raw line into its record `Value`: the line itself, or (for a
/// `retained_frame`) the JSON string in `children[0].record_json`.
fn unwrap_frame(line: &[u8]) -> Option<Value> {
    let v: Value = serde_json::from_slice(line).ok()?;
    if v.get("retained_frame").is_some() {
        let rj = v
            .get("children")
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
            .and_then(|c| c.get("record_json"))
            .and_then(|s| s.as_str())?;
        serde_json::from_str(rj).ok()
    } else {
        Some(v)
    }
}

/// Read every line's `recorded_at` + byte span, counting ALL physical lines
/// (including unparseable/oversize ones) so the returned total is the stable
/// 1-based line count the watermark is expressed in. A final fragment without
/// a trailing newline (muse mid-write) is left for the next import — not
/// counted. None on an unreadable file.
fn build_frames(path: &Path) -> Option<(Vec<Frame>, usize)> {
    use std::io::{BufRead, BufReader};
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut frames = Vec::new();
    let mut offset: u64 = 0;
    let mut line: usize = 0;
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf).ok()?;
        if n == 0 {
            break;
        }
        // A final fragment without a trailing newline is an in-progress write.
        if !buf.ends_with(b"\n") {
            break;
        }
        line += 1;
        let len = buf.len();
        if len <= MUSE_IMPORT_MAX_LINE_BYTES {
            if let Some(v) = unwrap_frame(&buf[..len - 1]) {
                frames.push(Frame {
                    line,
                    offset,
                    len,
                    recorded_at_us: v.get("recorded_at").and_then(|x| x.as_i64()),
                });
            }
        }
        offset += len as u64;
    }
    Some((frames, line))
}

/// Parse the frame at `idx` fully (pass 2 reads only turns past the watermark).
fn parse_at(frames: &[Frame], idx: usize, path: &Path) -> Option<(Value, i64)> {
    use std::io::{Read, Seek, SeekFrom};
    let f = &frames[idx];
    let mut file = std::fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(f.offset)).ok()?;
    let mut buf = vec![0u8; f.len];
    file.read_exact(&mut buf).ok()?;
    let v = unwrap_frame(&buf[..buf.len() - 1])?;
    let ts_us = f.recorded_at_us.unwrap_or(0);
    Some((v, ts_us))
}

/// Where the native store for `agent_chat_id` lives (Decision 18): the same
/// `find_muse_session_file` walk `capture_chat_id` uses (`muse.rs`), so the
/// importer and the identity probes never disagree about the path.
pub(crate) fn muse_native_store_path(
    agent_chat_id: &str,
    account_dir: Option<&Path>,
) -> Option<PathBuf> {
    crate::muse::find_muse_session_file(
        &crate::muse::muse_sessions_root(account_dir),
        agent_chat_id,
    )
}

/// Event construction (mirrors `omp_import::mk`).
fn mk(
    session_id: &str,
    turn_id: &str,
    kind: NormalizedEventKind,
    fill: impl FnOnce(&mut NormalizedEvent),
) -> NormalizedEvent {
    let mut ev = NormalizedEvent {
        id: new_uuid_v4(),
        session_id: session_id.to_string(),
        ts: crate::util::now_iso_8601(),
        provider: NormalizedEventProvider::Muse,
        kind,
        turn_id: Some(turn_id.to_string()),
        ..Default::default()
    };
    fill(&mut ev);
    ev
}

/// User-turn text of one `runtime.user_intent.accepted` frame: the joined
/// `model_messages[].content` (empty when absent — never a fake user turn).
fn user_text(v: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(msgs) = v
        .get("payload")
        .and_then(|p| p.get("model_messages"))
        .and_then(|m| m.as_array())
    {
        for m in msgs {
            if let Some(c) = m.get("content").and_then(|c| c.as_str()) {
                if !c.is_empty() {
                    parts.push(c.to_string());
                }
            }
        }
    }
    parts.join("\n\n")
}

/// Emit every event for one turn (frames from its user-intent frame up to —
/// not including — the next user turn). Frames arrive in file order.
/// `ts_us` per frame stamps the events (recorded_at µs → ISO millis).
fn emit_turn(
    turn: &[(Value, i64)],
    session_id: &str,
    turn_id: &str,
    out: &mut Vec<NormalizedEvent>,
) {
    for (v, ts_us) in turn {
        let ts = ms_to_iso_8601(ts_us / 1000);
        match v.get("payload_type").and_then(|t| t.as_str()) {
            Some("runtime.user_intent.accepted") => {
                let text = user_text(v);
                if !text.trim().is_empty() {
                    out.push(mk(session_id, turn_id, NormalizedEventKind::User, |e| {
                        e.ts = ts.clone();
                        e.role = Some(Role::User);
                        e.text = Some(crate::skill_tokens::escape_skill_text(&text));
                    }));
                }
            }
            Some("runtime.session") => {
                let pay = v.get("payload");
                let ev = pay.and_then(|p| p.get("event"));
                match (
                    pay.and_then(|p| p.get("kind")).and_then(|k| k.as_str()),
                    ev.and_then(|e| e.get("kind")).and_then(|k| k.as_str()),
                ) {
                    (Some("run"), Some("assistant_message_committed")) => {
                        let text = ev
                            .and_then(|e| e.get("text"))
                            .and_then(|t| t.as_str())
                            .unwrap_or("");
                        if !text.trim().is_empty() {
                            out.push(mk(session_id, turn_id, NormalizedEventKind::Text, |e| {
                                e.ts = ts.clone();
                                e.role = Some(Role::Assistant);
                                e.text = Some(text.to_string());
                            }));
                        }
                    }
                    (Some("run"), Some("assistant_tool_calls_committed")) => {
                        if let Some(calls) = ev
                            .and_then(|e| e.get("tool_calls"))
                            .and_then(|c| c.as_array())
                        {
                            for c in calls {
                                let tool_id = c
                                    .get("call_id")
                                    .or_else(|| c.get("id"))
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let tool_name = c
                                    .get("name")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let input = c.get("args").cloned().unwrap_or(Value::Null);
                                out.push(mk(
                                    session_id,
                                    turn_id,
                                    NormalizedEventKind::ToolUse,
                                    |e| {
                                        e.ts = ts.clone();
                                        e.role = Some(Role::Assistant);
                                        e.tool_id = Some(tool_id.clone());
                                        e.tool_name = Some(tool_name.clone());
                                        e.tool_input = Some(input.clone());
                                    },
                                ));
                            }
                        }
                    }
                    (Some("run"), Some("tool_result_batch_committed")) => {
                        if let Some(results) =
                            ev.and_then(|e| e.get("results")).and_then(|r| r.as_array())
                        {
                            for r in results {
                                let tool_id = r
                                    .get("tool_call_id")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let content = r
                                    .get("text")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                out.push(mk(
                                    session_id,
                                    turn_id,
                                    NormalizedEventKind::ToolResult,
                                    |e| {
                                        e.ts = ts.clone();
                                        e.tool_id = Some(tool_id);
                                        e.tool_result = Some(ToolResult {
                                            content: Some(content),
                                            is_error: None,
                                        });
                                    },
                                ));
                            }
                        }
                    }
                    (Some("run"), Some("model_completed")) => {
                        if let Some(u) = ev.and_then(|e| e.get("usage")) {
                            let input_tokens =
                                u.get("input_tokens").and_then(|x| x.as_i64()).unwrap_or(0);
                            let output_tokens =
                                u.get("output_tokens").and_then(|x| x.as_i64()).unwrap_or(0);
                            let total_tokens = u
                                .get("total_tokens")
                                .and_then(|x| x.as_i64())
                                .unwrap_or(input_tokens + output_tokens);
                            if total_tokens > 0 {
                                let usage = UsageInfo {
                                    input_tokens,
                                    output_tokens,
                                    cache_read_tokens: u
                                        .get("cache_read_tokens")
                                        .and_then(|x| x.as_i64())
                                        .unwrap_or(0),
                                    cache_create_tokens: u
                                        .get("cache_write_tokens")
                                        .and_then(|x| x.as_i64())
                                        .unwrap_or(0),
                                    total_tokens,
                                    context_window: None,
                                    cost_usd: None,
                                    model: String::new(),
                                };
                                out.push(mk(
                                    session_id,
                                    turn_id,
                                    NormalizedEventKind::Usage,
                                    |e| {
                                        e.ts = ts.clone();
                                        e.usage = Some(usage);
                                    },
                                ));
                            }
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

/// Import muse history from a session `.jsonl`. Returns `(events,
/// next_watermark)` where the watermark is the decimal 1-based line count
/// through the last complete turn. A missing/unreadable/oversize file yields
/// empty events and the unchanged watermark (incoming, or `""`); `None`
/// belongs only to `current_cursor()`. Import-once: re-importing with the
/// returned watermark yields zero new events (5.T3).
pub fn import_muse_history(
    path: &Path,
    session_id: &str,
    watermark: Option<&str>,
) -> (Vec<NormalizedEvent>, String) {
    let input_wm = watermark.unwrap_or("").to_string();
    let size_ok = std::fs::metadata(path)
        .map(|m| m.len() <= MUSE_IMPORT_MAX_BYTES)
        .unwrap_or(false);
    if !size_ok {
        tracing::warn!(
            path = %path.display(),
            "muse history file missing or exceeds {} bytes; skipping import",
            MUSE_IMPORT_MAX_BYTES
        );
        return (Vec::new(), input_wm);
    }
    let Some((frames, total_lines)) = build_frames(path) else {
        return (Vec::new(), input_wm);
    };
    if frames.is_empty() {
        return (Vec::new(), input_wm);
    }

    // Watermark start: the decimal 1-based line count consumed so far; an
    // absent/unparseable watermark imports from the top of the file.
    let wm_value: usize = watermark.and_then(|w| w.parse().ok()).unwrap_or(0);

    // Parse only the frames past the watermark.
    let mut parsed: Vec<(usize, Value, i64)> = Vec::new();
    for pos in 0..frames.len() {
        if frames[pos].line <= wm_value {
            continue;
        }
        if let Some((v, ts_us)) = parse_at(&frames, pos, path) {
            parsed.push((pos, v, ts_us));
        }
    }

    // Group into turns: a turn starts at `runtime.user_intent.accepted` and
    // completes when a later user turn or a `session.end` follows it.
    let is_user = |v: &Value| {
        v.get("payload_type").and_then(|t| t.as_str()) == Some("runtime.user_intent.accepted")
    };
    let is_end = |v: &Value| v.get("payload_type").and_then(|t| t.as_str()) == Some("session.end");
    // A finished model call closes its turn even while the terminal session
    // stays open (no later user frame, no `session.end` yet): the fixture's
    // `model_completed` carries `finish_reason: "stop"`; an intermediate
    // tool-loop completion does not.
    let is_model_stop = |v: &Value| {
        let pay = v.get("payload");
        v.get("payload_type").and_then(|t| t.as_str()) == Some("runtime.session")
            && pay.and_then(|p| p.get("kind")).and_then(|k| k.as_str()) == Some("run")
            && pay
                .and_then(|p| p.get("event"))
                .and_then(|e| e.get("kind"))
                .and_then(|k| k.as_str())
                == Some("model_completed")
            && pay
                .and_then(|p| p.get("event"))
                .and_then(|e| e.get("finish_reason"))
                .and_then(|r| r.as_str())
                == Some("stop")
    };

    let mut events: Vec<NormalizedEvent> = Vec::new();
    let mut first_incomplete: Option<usize> = None; // frame pos of the held turn's user frame
    let mut i = 0;
    while i < parsed.len() {
        if !is_user(&parsed[i].1) {
            i += 1; // preamble bookkeeping (started, metadata, …) — no event
            continue;
        }
        // Find the next user turn / session.end.
        let mut j = i + 1;
        let mut complete = false;
        while j < parsed.len() {
            if is_user(&parsed[j].1) || is_end(&parsed[j].1) {
                complete = true;
                break;
            }
            j += 1;
        }
        let turn: Vec<(Value, i64)> = parsed[i..j]
            .iter()
            .map(|(_, v, ts)| (v.clone(), *ts))
            .collect();
        let turn_id = format!("line-{}", frames[parsed[i].0].line);
        if complete || turn.iter().any(|(v, _)| is_model_stop(v)) {
            emit_turn(&turn, session_id, &turn_id, &mut events);
        } else {
            first_incomplete = Some(parsed[i].0);
            break;
        }
        i = j;
    }

    // Watermark: the 1-based line count through the last complete turn. The
    // held turn at the tail is not imported and nothing past it is sealed.
    let next_watermark = match first_incomplete {
        Some(user_pos) => (frames[user_pos].line - 1).to_string(),
        None => total_lines.to_string(),
    };
    (events, next_watermark)
}

/// The file's line count — the cursor to seal the watermark when leaving
/// Rich Chat (json→tty seals so ACP-written turns are never re-imported).
/// None when the file is missing/oversize/unreadable.
pub fn muse_current_cursor(path: &Path) -> Option<String> {
    let size_ok = std::fs::metadata(path)
        .map(|m| m.len() <= MUSE_IMPORT_MAX_BYTES)
        .unwrap_or(false);
    if !size_ok {
        return None;
    }
    let (_, total_lines) = build_frames(path)?;
    Some(total_lines.to_string())
}

/// The shared muse importer: resolves the conversation via
/// `muse::find_muse_session_file` and runs the import.
pub struct MuseHistoryImporter;

impl NativeHistoryImporter for MuseHistoryImporter {
    fn cli(&self) -> &'static str {
        "muse"
    }

    fn import(&self, req: &NativeImportRequest) -> NativeImportResult {
        let Some(path) = muse_native_store_path(&req.agent_chat_id, req.account_dir.as_deref())
        else {
            return NativeImportResult {
                events: Vec::new(),
                next_watermark: req.watermark.clone().unwrap_or_default(),
            };
        };
        let (events, next_watermark) =
            import_muse_history(&path, &req.session_id, req.watermark.as_deref());
        NativeImportResult {
            events,
            next_watermark,
        }
    }

    fn current_cursor(&self, req: &NativeImportRequest) -> Option<String> {
        let path = muse_native_store_path(&req.agent_chat_id, req.account_dir.as_deref())?;
        muse_current_cursor(&path)
    }
}

/// The shared default muse importer.
pub fn muse_history_importer() -> &'static dyn NativeHistoryImporter {
    static IMPORTER: std::sync::OnceLock<MuseHistoryImporter> = std::sync::OnceLock::new();
    IMPORTER.get_or_init(|| MuseHistoryImporter)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_session(dir: &Path, name: &str, lines: &[Value]) -> PathBuf {
        let path = dir.join(name);
        let body: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
        std::fs::write(&path, body.join("\n") + "\n").unwrap();
        path
    }

    fn user_frame(id: &str, text: &str) -> Value {
        serde_json::json!({
            "id": id, "recorded_at": 1796693200000000i64,
            "payload_type": "runtime.user_intent.accepted",
            "payload": { "model_messages": [{ "content": text }] }
        })
    }

    fn assistant_frame(id: &str, text: &str) -> Value {
        serde_json::json!({
            "id": id, "recorded_at": 1796693201000000i64,
            "payload_type": "runtime.session",
            "payload": { "kind": "run", "event": { "kind": "assistant_message_committed", "text": text } }
        })
    }

    fn end_frame(id: &str) -> Value {
        serde_json::json!({
            "id": id, "recorded_at": 1796693202000000i64,
            "payload_type": "session.end", "payload": {}
        })
    }

    #[test]
    fn import_yields_user_and_assistant_turns() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_session(
            dir.path(),
            "session.jsonl",
            &[
                user_frame("u1", "hello"),
                assistant_frame("a1", "hi"),
                end_frame("e1"),
            ],
        );
        let (events, wm) = import_muse_history(&path, "s", None);
        assert_eq!(events.len(), 2, "user + assistant: {events:?}");
        assert_eq!(events[0].kind, NormalizedEventKind::User);
        assert_eq!(events[0].text.as_deref(), Some("hello"));
        assert_eq!(events[1].kind, NormalizedEventKind::Text);
        assert_eq!(events[1].text.as_deref(), Some("hi"));
        assert_eq!(wm, "3");
        // Import-once: re-import with the watermark yields zero new events.
        let (again, wm2) = import_muse_history(&path, "s", Some(&wm));
        assert!(again.is_empty(), "re-import must be a no-op: {again:?}");
        assert_eq!(wm2, wm);
    }

    #[test]
    fn model_stop_completes_the_last_turn_of_an_open_session() {
        // No later user frame and no `session.end`: a `model_completed`
        // stop still closes the turn, so toggling away from a live terminal
        // imports its finished last turn instead of holding it forever.
        let dir = tempfile::tempdir().unwrap();
        let path = write_session(
            dir.path(),
            "session.jsonl",
            &[
                user_frame("u1", "hello"),
                assistant_frame("a1", "hi"),
                serde_json::json!({
                    "id": "m1", "recorded_at": 1796693201500000i64,
                    "payload_type": "runtime.session",
                    "payload": { "kind": "run", "event": { "kind": "model_completed",
                        "finish_reason": "stop",
                        "usage": { "input_tokens": 3, "output_tokens": 1 } } }
                }),
            ],
        );
        let (events, wm) = import_muse_history(&path, "s", None);
        assert_eq!(events.len(), 3, "user + assistant + usage: {events:?}");
        assert_eq!(wm, "3");
        let (again, _) = import_muse_history(&path, "s", Some(&wm));
        assert!(again.is_empty(), "re-import must be a no-op: {again:?}");
    }

    #[test]
    fn intermediate_model_completion_does_not_close_a_turn() {
        // A tool-loop `model_completed` (no `finish_reason: "stop"`) leaves
        // the turn in flight: held whole, watermark stays before it.
        let dir = tempfile::tempdir().unwrap();
        let path = write_session(
            dir.path(),
            "session.jsonl",
            &[
                user_frame("u1", "hello"),
                serde_json::json!({
                    "id": "m1", "recorded_at": 1796693201500000i64,
                    "payload_type": "runtime.session",
                    "payload": { "kind": "run", "event": { "kind": "model_completed",
                        "finish_reason": "tool_calls" } }
                }),
            ],
        );
        let (events, wm) = import_muse_history(&path, "s", None);
        assert!(events.is_empty(), "in-flight turn held: {events:?}");
        assert_eq!(wm, "0");
    }

    #[test]
    fn fixture_yields_user_plus_assistant_turns() {
        // 5.T3: the checked-in fixture (two turns, tool rows, usage) imports
        // user + assistant turns, and re-import with the returned watermark
        // yields zero new events.
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/muse/session.jsonl");
        let (events, wm) = import_muse_history(&path, "s", None);
        let kinds: Vec<NormalizedEventKind> = events.iter().map(|e| e.kind).collect();
        assert_eq!(
            kinds,
            vec![
                NormalizedEventKind::User,
                NormalizedEventKind::ToolUse,
                NormalizedEventKind::ToolResult,
                NormalizedEventKind::Text,
                NormalizedEventKind::Usage,
                NormalizedEventKind::User,
                NormalizedEventKind::Text,
            ],
            "fixture event shape: {events:?}"
        );
        assert_eq!(
            events[0].text.as_deref(),
            Some("Read the file /tmp/known.txt and reply with its contents.")
        );
        assert_eq!(events[3].text.as_deref(), Some("known-contents"));
        assert_eq!(
            events[5].text.as_deref(),
            Some("Now reply with one word: ok")
        );
        assert_eq!(events[6].text.as_deref(), Some("ok"));
        let (again, _) = import_muse_history(&path, "s", Some(&wm));
        assert!(again.is_empty(), "re-import must be a no-op: {again:?}");
    }

    #[test]
    fn incomplete_turn_is_held_and_watermark_stays() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_session(
            dir.path(),
            "session.jsonl",
            &[
                user_frame("u1", "hello"),
                end_frame("e1"),
                user_frame("u2", "still working"),
            ],
        );
        let (events, wm) = import_muse_history(&path, "s", None);
        assert_eq!(events.len(), 1, "only the complete first turn: {events:?}");
        assert_eq!(wm, "2");
    }

    #[test]
    fn partial_final_line_is_left_for_the_next_import() {
        // 5.T3: a trailing fragment without a newline is not counted — the
        // watermark stops after the last complete line, so a later import
        // after the newline lands picks the line up.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        std::fs::write(
            &path,
            "{\"id\":\"u1\",\"recorded_at\":1796693200000000,\"payload_type\":\"runtime.user_intent.accepted\",\"payload\":{\"model_messages\":[{\"content\":\"hi\"}]}}\n{\"id\":\"a1\",\"recorded_at\":1796693201000000,\"payload_type\":\"runtime.session\",\"payload\":{\"kind\":\"run\",\"event\":{\"kind\":\"assistant_message_committed\",\"text\":\"yo\"}}}\n{\"id\":\"e1\",\"recorded_at\":1796693202000000,\"payload_type\":\"session.end\",\"payload\":{}}\n{\"id\":\"u2\",\"recorded_at\":1796693203000000,\"payload_type\":\"runtime.user_intent.accepted\",\"payload\":{\"model_messages\":[{\"content\":\"next",
        )
        .unwrap();
        let (events, wm) = import_muse_history(&path, "s", None);
        assert_eq!(events.len(), 2, "first turn only: {events:?}");
        assert_eq!(wm, "3");
        // Complete the fragment + finish the turn; the prior watermark must
        // pick the new turn up exactly once.
        let mut full = std::fs::read_to_string(&path).unwrap();
        full.push_str("\"}]}}\n");
        full.push_str(concat!(
            "{\"id\":\"a2\",\"recorded_at\":1796693204000000,",
            "\"payload_type\":\"runtime.session\",\"payload\":{\"kind\":\"run\",",
            "\"event\":{\"kind\":\"assistant_message_committed\",\"text\":\"again\"}}}\n",
            "{\"id\":\"e2\",\"recorded_at\":1796693205000000,",
            "\"payload_type\":\"session.end\",\"payload\":{}}\n",
        ));
        std::fs::write(&path, &full).unwrap();
        let (events, wm) = import_muse_history(&path, "s", Some(&wm));
        assert_eq!(events.len(), 2, "second turn only: {events:?}");
        assert_eq!(wm, "6");
    }

    #[test]
    fn tool_rows_map_to_tool_use_and_tool_result() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_session(
            dir.path(),
            "session.jsonl",
            &[
                user_frame("u1", "read it"),
                serde_json::json!({
                    "id": "t1", "recorded_at": 1796693200500000i64,
                    "payload_type": "runtime.session",
                    "payload": { "kind": "run", "event": { "kind": "assistant_tool_calls_committed",
                        "tool_calls": [{ "call_id": "c1", "name": "read_file", "args": { "path": "/x" } }] } }
                }),
                serde_json::json!({
                    "id": "r1", "recorded_at": 1796693200600000i64,
                    "payload_type": "runtime.session",
                    "payload": { "kind": "run", "event": { "kind": "tool_result_batch_committed",
                        "results": [{ "tool_call_id": "c1", "text": "data" }] } }
                }),
                end_frame("e1"),
            ],
        );
        let (events, _) = import_muse_history(&path, "s", None);
        let kinds: Vec<NormalizedEventKind> = events.iter().map(|e| e.kind).collect();
        assert_eq!(
            kinds,
            vec![
                NormalizedEventKind::User,
                NormalizedEventKind::ToolUse,
                NormalizedEventKind::ToolResult
            ]
        );
        let tu = events
            .iter()
            .find(|e| e.kind == NormalizedEventKind::ToolUse)
            .unwrap();
        assert_eq!(tu.tool_id.as_deref(), Some("c1"));
        assert_eq!(tu.tool_name.as_deref(), Some("read_file"));
        let tr = events
            .iter()
            .find(|e| e.kind == NormalizedEventKind::ToolResult)
            .unwrap();
        assert_eq!(
            tr.tool_result.as_ref().and_then(|r| r.content.as_deref()),
            Some("data")
        );
    }

    #[test]
    fn missing_file_yields_empty_and_echoes_watermark() {
        // 5.T3: missing file → empty events + unchanged watermark from
        // `import()`; `None` only from `current_cursor()`.
        let dir = tempfile::tempdir().unwrap();
        let (events, wm) = import_muse_history(&dir.path().join("nope.jsonl"), "s", Some("2"));
        assert!(events.is_empty());
        assert_eq!(wm, "2");
        assert!(muse_current_cursor(&dir.path().join("nope.jsonl")).is_none());
        let (events, wm) = import_muse_history(&dir.path().join("nope.jsonl"), "s", None);
        assert!(events.is_empty());
        assert_eq!(wm, "");
    }

    #[test]
    fn retained_frame_unwraps_to_inner_record() {
        let inner = user_frame("u1", "wrapped");
        let outer = serde_json::json!({
            "retained_frame": "session_permission_transaction",
            "children": [{ "record_json": inner.to_string() }]
        });
        let dir = tempfile::tempdir().unwrap();
        let path = write_session(
            dir.path(),
            "session.jsonl",
            &[outer, assistant_frame("a1", "ok"), end_frame("e1")],
        );
        let (events, _) = import_muse_history(&path, "s", None);
        assert_eq!(events.len(), 2, "wrapped user + assistant: {events:?}");
        assert_eq!(events[0].text.as_deref(), Some("wrapped"));
    }

    #[test]
    fn corrupt_lines_are_skipped_never_fatal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        std::fs::write(
            &path,
            "not json\n{\"id\":\"u1\",\"recorded_at\":1796693200000000,\"payload_type\":\"runtime.user_intent.accepted\",\"payload\":{\"model_messages\":[{\"content\":\"hi\"}]}}\n{\"id\":\"a1\",\"recorded_at\":1796693201000000,\"payload_type\":\"runtime.session\",\"payload\":{\"kind\":\"run\",\"event\":{\"kind\":\"assistant_message_committed\",\"text\":\"yo\"}}}\n{\"id\":\"e1\",\"recorded_at\":1796693202000000,\"payload_type\":\"session.end\",\"payload\":{}}\n",
        )
        .unwrap();
        let (events, _) = import_muse_history(&path, "s", None);
        assert_eq!(
            events.len(),
            2,
            "corrupt line skipped, turn imports: {events:?}"
        );
    }
}
