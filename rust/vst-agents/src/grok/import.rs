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

use agent_client_protocol::schema::v1::SessionUpdate;

use super::grok_home;
use crate::normalize::normalize_session_update;

fn is_file(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_file())
}

fn is_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
}

/// The legacy layout uses bucket directories. Skip symlinks, invalid summaries,
/// and unreadable candidates, and keep walking the other buckets.
pub fn find_updates_jsonl(home: &Path, id: &str) -> Option<PathBuf> {
    find_in_session_dirs(home, id, |dir| {
        let updates = dir.join("updates.jsonl");
        (is_file(&updates) && load_summary(dir, id) && std::fs::File::open(&updates).is_ok())
            .then_some(updates)
    })
}

/// The first result `pick` gives for a directory named `id` under `sessions/`.
fn find_in_session_dirs<T>(home: &Path, id: &str, pick: impl Fn(&Path) -> Option<T>) -> Option<T> {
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
                if let Some(found) = pick(&path) {
                    return Some(found);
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
    /// The reply text alone; with `user`, it is what the turn's digest covers.
    assistant: String,
    /// The reply in order, tool calls included. Empty when the source has no
    /// tool records (`grok export`): the reply is then `assistant`.
    pieces: Vec<Piece>,
    prompt_index: Option<u64>,
    first_line: usize,
    /// A tool call since the last assistant chunk: the next one starts a paragraph.
    after_tool: bool,
}

enum Piece {
    Text(String),
    /// A raw ACP `tool_call` / `tool_call_update`, normalized on import exactly
    /// as the live Rich Chat path normalizes it.
    Tool(Value),
}

impl Turn {
    fn push_text(&mut self, text: &str) {
        match self.pieces.last_mut() {
            Some(Piece::Text(last)) => last.push_str(text),
            _ => self.pieces.push(Piece::Text(text.to_owned())),
        }
    }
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
            Some(kind @ ("tool_call" | "tool_call_update"))
                if method == Some("session/update") && !turn.user.is_empty() =>
            {
                if kind == "tool_call" {
                    turn.after_tool = true;
                }
                turn.pieces.push(Piece::Tool(update.clone()));
            }
            Some("agent_message_chunk") if !turn.user.is_empty() => {
                let text = text_chunk(update);
                if !text.is_empty() && std::mem::take(&mut turn.after_tool) {
                    if !turn.assistant.is_empty() {
                        turn.assistant.push_str("\n\n");
                    }
                }
                turn.assistant.push_str(text);
                turn.push_text(text);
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

/// Whether grok already has this session, with or without history: the TUI
/// writes the directory and summary at start, `updates.jsonl` only on the first
/// prompt. A fresh `--session-id` launch is refused for such an id.
pub(super) fn native_session_exists(id: &str) -> bool {
    session_exists_in(&grok_home(), id)
}

fn session_exists_in(home: &Path, id: &str) -> bool {
    native_database(home, id)
        || find_in_session_dirs(home, id, |dir| load_summary(dir, id).then_some(())).is_some()
}

/// Bound on one `grok export` run. It starts the vendor binary and reads a
/// whole conversation, so it gets far more than a cold start needs; but an
/// import or seal waits for it on the Terminal/Rich Chat toggle, so it is
/// bounded well below a request timeout.
const EXPORT_TIMEOUT: Duration = Duration::from_secs(12);

/// Ask the vendor CLI to read its own SQLite format. This also sees committed
/// WAL rows and the current conversation after Rewind.
///
/// Blocks on the runtime: call it from `spawn_blocking`, as the importer's
/// callers do, never from an async task.
fn export(req: &NativeImportRequest) -> Option<Vec<Turn>> {
    const MAX_EXPORT_BYTES: u64 = 16 * 1024 * 1024;
    let runtime = tokio::runtime::Handle::try_current().ok()?;
    runtime.block_on(async {
        tokio::time::timeout(EXPORT_TIMEOUT, async {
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

#[derive(Clone, Copy, PartialEq)]
enum Section {
    User,
    Assistant,
    /// The `## Tools` bullet list inside a reply; not part of the reply text.
    Tools,
}

fn parse_export(markdown: &str) -> Option<Vec<Turn>> {
    let mut turns = Vec::new();
    let mut turn = Turn::default();
    let mut section = None;
    let mut fence: Option<(char, usize)> = None;
    let mut after_tools = false;
    let mut lines = markdown.lines();
    while let Some(line) = lines.next() {
        if fence.is_none() {
            match line {
                "## User" => {
                    finish(&mut turn, &mut turns);
                    section = Some(Section::User);
                    after_tools = false;
                    continue;
                }
                "## Assistant" if matches!(section, Some(Section::User | Section::Tools)) => {
                    after_tools = section == Some(Section::Tools);
                    section = Some(Section::Assistant);
                    continue;
                }
                // Only a heading followed by the bullet list is the vendor's.
                "## Tools"
                    if section == Some(Section::Assistant)
                        && lines
                            .clone()
                            .find(|next| !next.trim().is_empty())
                            .is_some_and(|next| next.starts_with("- ")) =>
                {
                    section = Some(Section::Tools);
                    continue;
                }
                _ => {}
            }
        }
        // Tool commands are arbitrary text: no fence tracking in that list.
        if section == Some(Section::Tools) {
            continue;
        }
        if after_tools {
            if line.trim().is_empty() {
                continue;
            }
            after_tools = false;
            if !turn.assistant.trim().is_empty() {
                turn.assistant.truncate(turn.assistant.trim_end().len());
                turn.assistant.push_str("\n\n");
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
        let text = match section {
            Some(Section::User) => &mut turn.user,
            Some(Section::Assistant) => &mut turn.assistant,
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
    /// Live turns a failed seal could not place in `turns`: when the native
    /// history shows them they are already in the chat.
    #[serde(default)]
    pending: Vec<PendingTurn>,
}

#[derive(Serialize, Deserialize)]
struct PendingTurn {
    digest: String,
    turn_id: String,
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
    let previous = previous_cursor(req);
    let dedupe_content = previous.is_none()
        && req.agent_chat_id != super::terminal::initial_chat_id(&req.session_id);
    let (prior_turns, mut pending) = previous
        .map(|cursor| (cursor.turns, cursor.pending))
        .unwrap_or_default();
    let mut prior = prior_turns.into_iter();
    let legacy_line = old.parse::<usize>().unwrap_or(0);
    let mut prefix = true;
    let mut superseded_turn_ids = Vec::new();
    let mut cursor = Cursor {
        native_id: req.agent_chat_id.clone(),
        turns: Vec::new(),
        pending: Vec::new(),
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
            } else if let Some(at) = pending.iter().position(|entry| entry.digest == digest) {
                Some(pending.remove(at).turn_id)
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
    // A successful seal accounts for every native turn itself.
    if !seal {
        cursor.pending = pending;
    }
    Some(NativeHistoryChange {
        result: NativeImportResult {
            events,
            next_watermark: serde_json::to_string(&cursor).ok()?,
        },
        superseded_turn_ids,
        dedupe_content,
    })
}

/// Whitespace is ignored: the live transcript glues the chunks around a tool
/// call, the native history separates them.
fn digest(user: &str, assistant: &str) -> Option<String> {
    let squash = |text: &str| text.split_whitespace().collect::<String>();
    let pair = serde_json::to_vec(&(squash(user), squash(assistant))).ok()?;
    Some(hex::encode(Sha256::digest(pair)))
}

fn previous_cursor(req: &NativeImportRequest) -> Option<Cursor> {
    serde_json::from_str::<Cursor>(req.watermark.as_deref()?)
        .ok()
        .filter(|cursor| cursor.native_id == req.agent_chat_id)
}

fn seal_history(req: &NativeImportRequest, transcript: &[NormalizedEvent]) -> Option<String> {
    seal_change(req, read(req, true), transcript)
}

fn seal_change(
    req: &NativeImportRequest,
    change: Option<NativeHistoryChange>,
    transcript: &[NormalizedEvent],
) -> Option<String> {
    // Unreadable history, or a rewind the next import still has to apply.
    let Some(change) = change.filter(|change| change.superseded_turn_ids.is_empty()) else {
        return pending_cursor(req, transcript);
    };
    let mut cursor: Cursor = serde_json::from_str(&change.result.next_watermark).ok()?;
    link_transcript(&mut cursor, transcript)?;
    serde_json::to_string(&cursor).ok()
}

/// The previous cursor, its `turns` untouched, plus the live turns it does not
/// cover. `None` (keep the watermark) when there is nothing to remember.
fn pending_cursor(req: &NativeImportRequest, transcript: &[NormalizedEvent]) -> Option<String> {
    let mut cursor = previous_cursor(req).unwrap_or_else(|| Cursor {
        native_id: req.agent_chat_id.clone(),
        turns: Vec::new(),
        pending: Vec::new(),
    });
    // Sealed turns that never got linked already cover one live turn each.
    let mut unlinked: Vec<&str> = cursor
        .turns
        .iter()
        .filter(|turn| turn.imported_id.is_none())
        .map(|turn| turn.digest.as_str())
        .collect();
    let mut pending = Vec::new();
    for (turn_id, digest) in live_turns(transcript)? {
        if cursor
            .turns
            .iter()
            .any(|turn| turn.imported_id.as_deref() == Some(turn_id))
        {
            continue;
        }
        if let Some(at) = unlinked.iter().position(|seen| *seen == digest) {
            unlinked.swap_remove(at);
            continue;
        }
        pending.push(PendingTurn {
            digest,
            turn_id: turn_id.to_owned(),
        });
    }
    if pending.is_empty() {
        return None;
    }
    cursor.pending = pending;
    serde_json::to_string(&cursor).ok()
}

/// `(turn_id, digest)` of each turn with a user message since the last session
/// break, in transcript order.
fn live_turns(transcript: &[NormalizedEvent]) -> Option<Vec<(&str, String)>> {
    let mut order: Vec<&str> = Vec::new();
    let mut live: HashMap<&str, (Option<&str>, String)> = HashMap::new();
    for event in transcript {
        if event.kind == NormalizedEventKind::SessionBreak {
            order.clear();
            live.clear();
        }
        let (Some(key), Some(text)) = (event.turn_id.as_deref(), event.text.as_deref()) else {
            continue;
        };
        let turn = live.entry(key).or_insert_with(|| {
            order.push(key);
            Default::default()
        });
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
    order
        .into_iter()
        .filter_map(|id| {
            let (user, assistant) = live.remove(id)?;
            Some(digest(user?, &assistant).map(|digest| (id, digest)))
        })
        .collect()
}

fn link_transcript(cursor: &mut Cursor, transcript: &[NormalizedEvent]) -> Option<()> {
    let mut native_counts = HashMap::new();
    for turn in &cursor.turns {
        *native_counts.entry(turn.digest.clone()).or_insert(0) += 1;
    }

    let mut matches: HashMap<String, Option<&str>> = HashMap::new();
    for (id, digest) in live_turns(transcript)? {
        matches
            .entry(digest)
            .and_modify(|candidate| *candidate = None)
            .or_insert(Some(id));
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

/// One turn's rows: the user message, then the reply's text and tool rows in
/// order. A tool record that does not parse as ACP is skipped.
fn append_turn(events: &mut Vec<NormalizedEvent>, turn: &Turn, session_id: &str, id: &str) {
    let text_event = |role, kind, text: &str| {
        let mut event = base_event(session_id, NormalizedEventProvider::Grok, kind);
        event.id = crate::util::new_uuid_v4();
        event.ts = crate::util::now_iso_8601();
        event.turn_id = Some(id.to_owned());
        event.role = Some(role);
        event.text = Some(text.trim().to_owned());
        event
    };
    if !turn.user.trim().is_empty() {
        events.push(text_event(
            Role::User,
            NormalizedEventKind::User,
            &turn.user,
        ));
    }
    let whole_reply = [Piece::Text(turn.assistant.clone())];
    let pieces = if turn.pieces.is_empty() {
        &whole_reply[..]
    } else {
        &turn.pieces[..]
    };
    for piece in pieces {
        let event = match piece {
            Piece::Text(text) if text.trim().is_empty() => continue,
            Piece::Text(text) => text_event(Role::Assistant, NormalizedEventKind::Text, text),
            Piece::Tool(update) => {
                let Ok(update) = serde_json::from_value::<SessionUpdate>(update.clone()) else {
                    continue;
                };
                let Some(mut event) = normalize_session_update(
                    &update,
                    session_id,
                    NormalizedEventProvider::Grok,
                    None,
                ) else {
                    continue;
                };
                event.turn_id = Some(id.to_owned());
                event
            }
        };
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
