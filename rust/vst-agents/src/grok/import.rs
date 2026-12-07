//! Grok's exported transcript and legacy workspace event log.

use std::{
    collections::HashMap,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::Stdio,
    sync::OnceLock,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use vst_types::{NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, Role};

use crate::{
    native_history_importer::{
        NativeHistoryChange, NativeHistoryImporter, NativeImportRequest, NativeImportResult,
        SealNativeHistory,
    },
    plugin::base_event,
};

fn grok_home() -> PathBuf {
    std::env::var_os("GROK_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::home::home_dir().join(".grok"))
}

fn is_file(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_file())
}

fn is_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
}

/// The legacy layout uses bucket directories. Skip symlinks, invalid summaries,
/// and unreadable candidates, and keep walking the other buckets.
pub fn find_updates_jsonl(home: &Path, id: &str) -> Option<PathBuf> {
    uuid::Uuid::parse_str(id).ok()?;
    let root = home.join("sessions");
    if !is_dir(&root) {
        return None;
    }
    let mut pending = vec![root];
    while let Some(dir) = pending.pop() {
        if !is_dir(&dir) {
            continue;
        }
        let Ok(entries) = dir.read_dir() else {
            continue;
        };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let path = entry.path();
            if entry.file_name() == id {
                let updates = path.join("updates.jsonl");
                if is_file(&updates)
                    && load_summary(&path, id)
                    && std::fs::File::open(&updates).is_ok()
                {
                    return Some(updates);
                }
            } else {
                pending.push(path);
            }
        }
    }
    None
}

fn load_summary(dir: &Path, id: &str) -> bool {
    let path = dir.join("summary.json");
    if !is_file(&path) {
        return false;
    }
    let Some(summary) = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return false;
    };
    summary.pointer("/info/id").and_then(Value::as_str) == Some(id)
        && summary
            .pointer("/info/cwd")
            .and_then(Value::as_str)
            .is_some_and(|cwd| Path::new(cwd).is_absolute())
}

#[derive(Default)]
struct Turn {
    user: String,
    assistant: String,
    prompt_index: Option<u64>,
    first_line: usize,
}

fn read_legacy(path: &Path, native_id: &str) -> Option<(Vec<Turn>, usize)> {
    if !is_file(path) || !load_summary(path.parent()?, native_id) {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut turns: Vec<Turn> = Vec::new();
    let mut turn = Turn::default();
    let mut count = 0;
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line).ok()? != 0 {
        let event = serde_json::from_slice::<Value>(&line);
        // A writer may have flushed part of its last record. Keep the
        // watermark before it so the next import can consume the whole row.
        if event.is_err() && !line.ends_with(b"\n") {
            break;
        }
        count += 1;
        line.clear();
        let Ok(event) = event else {
            continue;
        };
        if event.pointer("/params/sessionId").and_then(Value::as_str) != Some(native_id) {
            continue;
        }
        let update = &event["params"]["update"];
        let method = event["method"].as_str();
        match update["sessionUpdate"].as_str() {
            Some("rewind_marker") if method == Some("_x.ai/session/update") => {
                if let Some(target) = update["target_prompt_index"].as_u64() {
                    turns.retain(|t| t.prompt_index.is_some_and(|index| index < target));
                    turn = Turn::default();
                }
            }
            Some("turn_completed") => {
                finish(&mut turn, &mut turns);
            }
            Some("user_message_chunk")
                if method == Some("session/update")
                    && update.pointer("/_meta/hostTurn").and_then(Value::as_bool) != Some(true)
                    && update
                        .pointer("/_meta/syntheticPrompt")
                        .and_then(Value::as_bool)
                        != Some(true) =>
            {
                let index = update.pointer("/_meta/promptIndex").and_then(Value::as_u64);
                if !turn.assistant.is_empty()
                    || (!turn.user.is_empty() && turn.prompt_index != index)
                {
                    finish(&mut turn, &mut turns);
                }
                turn.prompt_index = index.or_else(|| Some(turns.len() as u64));
                turn.first_line = if turn.first_line == 0 {
                    count
                } else {
                    turn.first_line
                };
                turn.user.push_str(text_chunk(update));
            }
            Some("agent_message_chunk") if !turn.user.is_empty() => {
                turn.assistant.push_str(text_chunk(update));
            }
            _ => {}
        }
    }
    finish(&mut turn, &mut turns);
    Some((turns, count))
}

fn text_chunk(update: &Value) -> &str {
    if update.pointer("/content/type").and_then(Value::as_str) == Some("text") {
        update
            .pointer("/content/text")
            .and_then(Value::as_str)
            .unwrap_or_default()
    } else {
        ""
    }
}

fn finish(turn: &mut Turn, turns: &mut Vec<Turn>) {
    if !turn.user.trim().is_empty() {
        turns.push(std::mem::take(turn));
    }
}

fn native_database(home: &Path, id: &str) -> bool {
    if uuid::Uuid::parse_str(id).is_err() {
        return false;
    }
    let host = home.join("agent-host");
    let sessions = host.join("sessions");
    let dir = sessions.join(id);
    is_dir(&host) && is_dir(&sessions) && is_dir(&dir) && is_file(&dir.join("session.sqlite"))
}

pub(super) fn native_history_exists(id: &str) -> bool {
    let home = grok_home();
    native_database(&home, id) || find_updates_jsonl(&home, id).is_some()
}

/// Ask the vendor CLI to read its own SQLite format. This also sees committed
/// WAL rows and the current conversation after Rewind.
fn export(req: &NativeImportRequest) -> Option<Vec<Turn>> {
    const MAX_EXPORT_BYTES: u64 = 16 * 1024 * 1024;
    let runtime = tokio::runtime::Handle::try_current().ok()?;
    runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(12), async {
            let mut child = tokio::process::Command::new("grok")
                .args(["export", &req.agent_chat_id])
                .current_dir(&req.cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .ok()?;
            let mut stdout = Vec::new();
            child
                .stdout
                .take()?
                .take(MAX_EXPORT_BYTES + 1)
                .read_to_end(&mut stdout)
                .await
                .ok()?;
            if stdout.len() as u64 > MAX_EXPORT_BYTES || !child.wait().await.ok()?.success() {
                return None;
            }
            parse_export(std::str::from_utf8(&stdout).ok()?)
        })
        .await
        .ok()?
    })
}

fn parse_export(markdown: &str) -> Option<Vec<Turn>> {
    let mut turns = Vec::new();
    let mut turn = Turn::default();
    let mut role = None;
    let mut fence: Option<(char, usize)> = None;
    for line in markdown.lines() {
        if fence.is_none() {
            match line {
                "## User" => {
                    finish(&mut turn, &mut turns);
                    role = Some(Role::User);
                    continue;
                }
                "## Assistant" if role == Some(Role::User) => {
                    role = Some(Role::Assistant);
                    continue;
                }
                _ => {}
            }
        }
        let trimmed = line.trim_start();
        if let Some(marker @ ('`' | '~')) = trimmed.chars().next() {
            let length = trimmed.chars().take_while(|c| *c == marker).count();
            if length >= 3 {
                match fence {
                    None => fence = Some((marker, length)),
                    Some((open, size))
                        if open == marker
                            && length >= size
                            && trimmed[length..].trim().is_empty() =>
                    {
                        fence = None
                    }
                    _ => {}
                }
            }
        }
        let text = match role {
            Some(Role::User) => &mut turn.user,
            Some(Role::Assistant) => &mut turn.assistant,
            _ if line.trim().is_empty() => continue,
            _ => return None,
        };
        text.push_str(line);
        text.push('\n');
    }
    finish(&mut turn, &mut turns);
    Some(turns)
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    native_id: String,
    turns: Vec<CursorTurn>,
}

#[derive(Serialize, Deserialize)]
struct CursorTurn {
    digest: String,
    imported_id: Option<String>,
}

fn read(req: &NativeImportRequest, seal: bool) -> Option<NativeHistoryChange> {
    let home = grok_home();
    let (turns, lines) = if native_database(&home, &req.agent_chat_id) {
        (export(req)?, None)
    } else {
        let path = find_updates_jsonl(&home, &req.agent_chat_id)?;
        let (turns, count) = read_legacy(&path, &req.agent_chat_id)?;
        (turns, Some(count))
    };
    reconcile(req, turns, lines, seal)
}

fn reconcile(
    req: &NativeImportRequest,
    turns: Vec<Turn>,
    lines: Option<usize>,
    seal: bool,
) -> Option<NativeHistoryChange> {
    let old = req.watermark.as_deref().unwrap_or("");
    let previous = serde_json::from_str::<Cursor>(old)
        .ok()
        .filter(|cursor| cursor.native_id == req.agent_chat_id);
    let dedupe_content = previous.is_none()
        && req.agent_chat_id != super::terminal::initial_chat_id(&req.session_id);
    let mut prior = previous.into_iter().flat_map(|cursor| cursor.turns);
    let legacy_line = old.parse::<usize>().unwrap_or(0);
    let mut prefix = true;
    let mut superseded_turn_ids = Vec::new();
    let mut cursor = Cursor {
        native_id: req.agent_chat_id.clone(),
        turns: Vec::new(),
    };
    let mut events = Vec::new();
    for turn in turns {
        let digest = digest(&turn.user, &turn.assistant)?;
        let before = prior.next();
        let same = prefix && before.as_ref().is_some_and(|entry| entry.digest == digest);
        let imported_id = if same {
            before.and_then(|entry| entry.imported_id)
        } else {
            prefix = false;
            superseded_turn_ids.extend(before.and_then(|entry| entry.imported_id));
            if seal || (lines.is_some() && turn.first_line <= legacy_line) {
                None
            } else {
                let id = crate::util::new_uuid_v4();
                append_turn(&mut events, &turn, &req.session_id, &id);
                Some(id)
            }
        };
        cursor.turns.push(CursorTurn {
            digest,
            imported_id,
        });
    }
    superseded_turn_ids.extend(prior.filter_map(|entry| entry.imported_id));
    Some(NativeHistoryChange {
        result: NativeImportResult {
            events,
            next_watermark: serde_json::to_string(&cursor).ok()?,
        },
        superseded_turn_ids,
        dedupe_content,
    })
}

fn digest(user: &str, assistant: &str) -> Option<String> {
    let pair = serde_json::to_vec(&(user.trim(), assistant.trim())).ok()?;
    Some(hex::encode(Sha256::digest(pair)))
}

fn seal_history(req: &NativeImportRequest, transcript: &[NormalizedEvent]) -> Option<String> {
    let change = read(req, true)?;
    if !change.superseded_turn_ids.is_empty() {
        // Keep the previous cursor so the import can apply the pending rewind.
        return None;
    }
    let mut cursor: Cursor = serde_json::from_str(&change.result.next_watermark).ok()?;
    link_transcript(&mut cursor, transcript)?;
    serde_json::to_string(&cursor).ok()
}

fn link_transcript(cursor: &mut Cursor, transcript: &[NormalizedEvent]) -> Option<()> {
    let mut native_counts = HashMap::new();
    for turn in &cursor.turns {
        *native_counts.entry(turn.digest.clone()).or_insert(0) += 1;
    }

    let mut live: HashMap<&str, (Option<&str>, String)> = HashMap::new();
    for event in transcript {
        if event.kind == NormalizedEventKind::SessionBreak {
            live.clear();
        }
        let (Some(key), Some(text)) = (event.turn_id.as_deref(), event.text.as_deref()) else {
            continue;
        };
        let turn = live.entry(key).or_default();
        match event.kind {
            NormalizedEventKind::User
                if event.silent != Some(true) && event.cancelled != Some(true) =>
            {
                turn.0 = Some(text);
            }
            NormalizedEventKind::Text if event.parent_tool_use_id.is_none() => {
                turn.1.push_str(text);
            }
            _ => {}
        }
    }
    let mut matches: HashMap<String, Option<&str>> = HashMap::new();
    for (id, (user, assistant)) in live {
        if let Some(user) = user {
            matches
                .entry(digest(user, &assistant)?)
                .and_modify(|candidate| *candidate = None)
                .or_insert(Some(id));
        }
    }
    for turn in &mut cursor.turns {
        if turn.imported_id.is_none() && native_counts.get(&turn.digest) == Some(&1) {
            turn.imported_id = matches
                .get(&turn.digest)
                .copied()
                .flatten()
                .map(str::to_owned);
        }
    }
    Some(())
}

fn append_turn(events: &mut Vec<NormalizedEvent>, turn: &Turn, session_id: &str, id: &str) {
    for (role, kind, text) in [
        (Role::User, NormalizedEventKind::User, &turn.user),
        (Role::Assistant, NormalizedEventKind::Text, &turn.assistant),
    ] {
        if text.trim().is_empty() {
            continue;
        }
        let mut event = base_event(session_id, NormalizedEventProvider::Grok, kind);
        event.id = crate::util::new_uuid_v4();
        event.ts = crate::util::now_iso_8601();
        event.turn_id = Some(id.to_owned());
        event.role = Some(role);
        event.text = Some(text.trim().to_owned());
        events.push(event);
    }
}

pub struct GrokHistoryImporter;

impl NativeHistoryImporter for GrokHistoryImporter {
    fn cli(&self) -> &'static str {
        "grok"
    }

    fn import(&self, req: &NativeImportRequest) -> NativeImportResult {
        self.read_history(req)
            .map(|change| change.result)
            .unwrap_or_else(|| NativeImportResult {
                events: Vec::new(),
                next_watermark: req.watermark.clone().unwrap_or_default(),
            })
    }

    fn read_history(&self, req: &NativeImportRequest) -> Option<NativeHistoryChange> {
        read(req, false)
    }

    fn seal_with_transcript(&self) -> Option<SealNativeHistory> {
        Some(seal_history)
    }
}

pub fn grok_history_importer() -> &'static dyn NativeHistoryImporter {
    static IMPORTER: OnceLock<GrokHistoryImporter> = OnceLock::new();
    IMPORTER.get_or_init(|| GrokHistoryImporter)
}

#[cfg(test)]
#[path = "import_tests.rs"]
mod tests;
