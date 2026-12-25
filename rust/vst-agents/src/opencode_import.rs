//! At-rest opencode native-store adapter (ports `agent-plugins/opencodeImport.ts`).
//! Reads opencode's own global SQLite DB **read-only** and normalizes its turns
//! into `NormalizedEvent`s. Uses `rusqlite`, not a hand-rolled parser.
//!
//! Two store layouts are read: v2 (`session_v2` + `session_message`, the parts
//! inline in `data.content`) and the older `session` + `message` + `part`.
//! Anything else is reported as [`OpencodeReadError`] and never advances the
//! watermark. Errors and warnings carry ids and counts only, never bodies.

use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Value};
use vst_store::transcript::NativeSkipSpan;
use vst_types::{
    NormalizedEvent, NormalizedEventKind, NormalizedEventProvider, Role, ToolResult, UsageInfo,
};

use crate::native_history_importer::{
    NativeHistoryChange, NativeHistoryImporter, NativeImportRequest, NativeImportResult,
};
use crate::util::{ms_to_iso_8601, new_uuid_v4, now_iso_8601};

fn num(v: Option<&Value>) -> i64 {
    v.and_then(|x| x.as_i64()).unwrap_or(0)
}

fn build_usage(tokens: &Map<String, Value>, model: &str) -> UsageInfo {
    let cache = tokens
        .get("cache")
        .and_then(|c| c.as_object())
        .cloned()
        .unwrap_or_default();
    let input_tokens = num(tokens.get("input"));
    let output_tokens = num(tokens.get("output"));
    let cache_read_tokens = num(cache.get("read"));
    let cache_create_tokens = num(cache.get("write"));
    UsageInfo {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_create_tokens,
        total_tokens: input_tokens + output_tokens + cache_read_tokens + cache_create_tokens,
        context_window: None,
        cost_usd: None,
        model: model.to_string(),
    }
}

/// Why the native store could not be read.
#[derive(Debug, thiserror::Error)]
pub enum OpencodeReadError {
    #[error("opencode store could not be read: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("opencode store has an unknown schema")]
    UnknownSchema,
    #[error("none of the {0} opencode messages could be decoded")]
    Undecodable(usize),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Schema {
    V2,
    Legacy,
}

/// Whether `sql` fits this store. Only a missing table or column means "no";
/// any other failure (locked, corrupt) is returned so the caller retries.
fn fits(db: &Connection, sql: &str) -> rusqlite::Result<bool> {
    match db.prepare(sql) {
        Ok(_) => Ok(true),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("no such table") || msg.contains("no such column") {
                Ok(false)
            } else {
                Err(e)
            }
        }
    }
}

/// Which layouts this store has, judged by the columns actually read here.
fn has_v2(db: &Connection) -> rusqlite::Result<bool> {
    fits(
        db,
        "SELECT id, session_id, type, seq, time_created, data FROM session_message",
    )
}

fn has_legacy(db: &Connection) -> rusqlite::Result<bool> {
    Ok(
        fits(db, "SELECT id, session_id, time_created, data FROM message")?
            && fits(db, "SELECT id, message_id, time_created, data FROM part")?,
    )
}

/// The layout holding this chat's turns; `None` when the chat has none. 1.x
/// also had a `session_message` table (bookkeeping rows only), so v2 is chosen
/// only when it holds a user or assistant row.
fn chat_schema(db: &Connection, chat_id: &str) -> Result<Option<Schema>, OpencodeReadError> {
    let (v2, legacy) = (has_v2(db)?, has_legacy(db)?);
    if !v2 && !legacy {
        return Err(OpencodeReadError::UnknownSchema);
    }
    let found = |sql: &str| db.query_row(sql, [chat_id], |_| Ok(())).optional();
    if v2
        && found(
            "SELECT 1 FROM session_message WHERE session_id = ?1 \
             AND type IN ('user', 'assistant') LIMIT 1",
        )?
        .is_some()
    {
        return Ok(Some(Schema::V2));
    }
    if legacy && found("SELECT 1 FROM message WHERE session_id = ?1 LIMIT 1")?.is_some() {
        return Ok(Some(Schema::Legacy));
    }
    Ok(None)
}

struct NativeMessage {
    id: String,
    time_created: i64,
    body: Body,
}

enum Body {
    User {
        created: Option<i64>,
        text: String,
    },
    Assistant {
        created: Option<i64>,
        parts: Vec<Part>,
        tokens: Option<Map<String, Value>>,
        model: String,
    },
    /// Bookkeeping rows (`idle`, `agent-switched`, `system`, …).
    Other,
    /// `user` starts its own turn, so its replies don't join the previous one.
    /// An unreadable row of the older layout has no known role and counts as one.
    Undecodable {
        user: bool,
    },
}

enum Part {
    Text(String),
    Reasoning(String),
    Tool {
        name: Option<String>,
        call_id: Option<String>,
        input: Value,
        /// Present once the call finished.
        result: Option<ToolResult>,
    },
}

fn object(data: Option<&str>) -> Option<Map<String, Value>> {
    match serde_json::from_str(data?).ok()? {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

fn string(o: &Map<String, Value>, key: &str) -> Option<String> {
    o.get(key).and_then(Value::as_str).map(str::to_string)
}

fn created_ms(o: &Map<String, Value>) -> Option<i64> {
    o.get("time")?.get("created")?.as_i64()
}

fn finished_status(state: &Map<String, Value>) -> Option<bool> {
    match state.get("status").and_then(Value::as_str) {
        Some("completed") => Some(false),
        Some("error") => Some(true),
        _ => None,
    }
}

fn json_text(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Null) | None => None,
        Some(other) => serde_json::to_string(other).ok(),
    }
}

/// One `part` row (older layout) or `content` item (v2).
fn decode_part(p: &Map<String, Value>, schema: Schema) -> Option<Part> {
    match p.get("type").and_then(Value::as_str)? {
        "text" => string(p, "text").map(Part::Text),
        "reasoning" => string(p, "text").map(Part::Reasoning),
        "tool" => {
            let state = p
                .get("state")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let result = finished_status(&state).map(|is_error| {
                let content = match schema {
                    Schema::Legacy => json_text(state.get("output").or_else(|| state.get("error"))),
                    Schema::V2 => {
                        let text: Vec<&str> = state
                            .get("content")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|c| c.get("text").and_then(Value::as_str))
                            .collect();
                        if text.is_empty() {
                            json_text(state.get("error").and_then(|e| e.get("message")))
                        } else {
                            Some(text.join("\n"))
                        }
                    }
                };
                ToolResult {
                    content,
                    is_error: Some(is_error),
                }
            });
            let (name_key, id_key) = match schema {
                Schema::Legacy => ("tool", "callID"),
                Schema::V2 => ("name", "id"),
            };
            Some(Part::Tool {
                name: string(p, name_key),
                call_id: string(p, id_key),
                input: state.get("input").cloned().unwrap_or(Value::Null),
                result,
            })
        }
        _ => None,
    }
}

fn decode_v2(kind: &str, data: Option<&str>) -> Body {
    if kind != "user" && kind != "assistant" {
        return Body::Other;
    }
    let undecodable = Body::Undecodable {
        user: kind == "user",
    };
    let Some(o) = object(data) else {
        return undecodable;
    };
    if kind == "user" {
        return match string(&o, "text") {
            Some(text) => Body::User {
                created: created_ms(&o),
                text,
            },
            None => undecodable,
        };
    }
    let Some(content) = o.get("content").and_then(Value::as_array) else {
        return undecodable;
    };
    Body::Assistant {
        created: created_ms(&o),
        parts: content
            .iter()
            .filter_map(Value::as_object)
            .filter_map(|p| decode_part(p, Schema::V2))
            .collect(),
        tokens: o.get("tokens").and_then(Value::as_object).cloned(),
        model: o
            .get("model")
            .and_then(|m| m.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    }
}

fn read_v2(
    db: &Connection,
    chat_id: &str,
    since: i64,
) -> Result<Vec<NativeMessage>, OpencodeReadError> {
    let mut stmt = db.prepare(
        "SELECT id, type, data, time_created FROM session_message \
         WHERE session_id = ?1 AND time_created > ?2 ORDER BY seq ASC",
    )?;
    let rows = stmt.query_map(params![chat_id, since], |r| {
        let kind: String = r.get(1)?;
        let data: Option<String> = r.get(2)?;
        Ok(NativeMessage {
            id: r.get(0)?,
            time_created: r.get(3)?,
            body: decode_v2(&kind, data.as_deref()),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn read_legacy(
    db: &Connection,
    chat_id: &str,
    since: i64,
) -> Result<Vec<NativeMessage>, OpencodeReadError> {
    let mut msg_stmt = db.prepare(
        "SELECT id, data, time_created FROM message \
         WHERE session_id = ?1 AND time_created > ?2 ORDER BY time_created ASC, id ASC",
    )?;
    let mut part_stmt = db
        .prepare("SELECT data FROM part WHERE message_id = ?1 ORDER BY time_created ASC, id ASC")?;
    let rows = msg_stmt
        .query_map(params![chat_id, since], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut out = Vec::new();
    for (id, data, time_created) in rows {
        let parts: Vec<Part> = part_stmt
            .query_map([&id], |r| r.get::<_, Option<String>>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .iter()
            .filter_map(|d| object(d.as_deref()))
            .filter_map(|p| decode_part(&p, Schema::Legacy))
            .collect();
        let body = match object(data.as_deref()) {
            None => Body::Undecodable { user: true },
            Some(md) => match md.get("role").and_then(Value::as_str) {
                Some("user") => Body::User {
                    created: created_ms(&md),
                    text: parts
                        .iter()
                        .filter_map(|p| match p {
                            Part::Text(t) => Some(t.as_str()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                },
                Some("assistant") => Body::Assistant {
                    created: created_ms(&md),
                    parts,
                    tokens: md.get("tokens").and_then(Value::as_object).cloned(),
                    model: string(&md, "modelID").unwrap_or_default(),
                },
                _ => Body::Other,
            },
        };
        out.push(NativeMessage {
            id,
            time_created,
            body,
        });
    }
    Ok(out)
}

/// Import opencode history from an open (read-only) SQLite connection.
/// Returns (events, nextWatermark).
pub fn import_opencode_history(
    db: &Connection,
    session_id: &str,
    agent_chat_id: &str,
    watermark: Option<&str>,
) -> Result<(Vec<NormalizedEvent>, String), OpencodeReadError> {
    import_outside(db, session_id, agent_chat_id, watermark, &[])
}

/// Whether a message time falls inside a span Rich Chat wrote.
fn skipped(time_created: i64, skip: &[NativeSkipSpan]) -> bool {
    skip.iter().any(|span| {
        span.from
            .parse()
            .is_ok_and(|from: i64| time_created >= from)
            && span
                .to
                .as_deref()
                .and_then(|to| to.parse().ok())
                .map_or(true, |to: i64| time_created <= to)
    })
}

/// [`import_opencode_history`] without the messages in `skip`. The returned
/// watermark still covers them.
fn import_outside(
    db: &Connection,
    session_id: &str,
    agent_chat_id: &str,
    watermark: Option<&str>,
    skip: &[NativeSkipSpan],
) -> Result<(Vec<NormalizedEvent>, String), OpencodeReadError> {
    let since: i64 = match watermark {
        Some(w) if !w.is_empty() => w.parse::<i64>().unwrap_or(-1),
        _ => -1,
    };
    let messages = match chat_schema(db, agent_chat_id)? {
        Some(Schema::V2) => read_v2(db, agent_chat_id, since)?,
        Some(Schema::Legacy) => read_legacy(db, agent_chat_id, since)?,
        None => Vec::new(),
    };

    // A few bad rows are skipped; rows that are ALL unreadable mean the format
    // changed, and advancing past them would lose those turns for good.
    let undecodable = messages
        .iter()
        .filter(|m| matches!(m.body, Body::Undecodable { .. }))
        .count();
    let decoded = messages
        .iter()
        .any(|m| matches!(m.body, Body::User { .. } | Body::Assistant { .. }));
    if undecodable > 0 {
        if !decoded {
            return Err(OpencodeReadError::Undecodable(undecodable));
        }
        tracing::warn!(session_id, undecodable, "opencode import: skipped messages");
    }

    let next_watermark = match messages.iter().map(|m| m.time_created).max() {
        Some(t) => t.max(since).to_string(),
        None => watermark.unwrap_or_default().to_string(),
    };

    let marker = marker_comment(&crate::plugin::prompt_verification_needle(session_id));
    let mut events: Vec<NormalizedEvent> = Vec::new();
    let mut turn_id: Option<String> = None;
    for msg in messages {
        if skipped(msg.time_created, skip) {
            continue;
        }
        match msg.body {
            Body::User { created, text } => {
                turn_id = Some(msg.id);
                let text = without_marker(&text, &marker);
                if text.is_empty() {
                    continue;
                }
                let mut ev = event(session_id, created, &turn_id, NormalizedEventKind::User);
                ev.role = Some(Role::User);
                ev.text = Some(crate::skill_tokens::escape_skill_text(text));
                events.push(ev);
            }
            Body::Assistant {
                created,
                parts,
                tokens,
                model,
            } => {
                let new = |kind| {
                    let mut ev = event(session_id, created, &turn_id, kind);
                    ev.role = Some(Role::Assistant);
                    ev
                };
                for part in parts {
                    match part {
                        Part::Text(text) => {
                            let mut ev = new(NormalizedEventKind::Text);
                            ev.text = Some(text);
                            ev.native_message_id = Some(msg.id.clone());
                            events.push(ev);
                        }
                        Part::Reasoning(text) => {
                            let mut ev = new(NormalizedEventKind::Thinking);
                            ev.text = Some(text);
                            events.push(ev);
                        }
                        Part::Tool {
                            name,
                            call_id,
                            input,
                            result,
                        } => {
                            let mut ev = new(NormalizedEventKind::ToolUse);
                            ev.tool_name = name;
                            ev.tool_id = call_id.clone();
                            ev.tool_input = Some(input);
                            events.push(ev);
                            if let Some(result) = result {
                                let mut ev = new(NormalizedEventKind::ToolResult);
                                ev.role = None;
                                ev.tool_id = call_id;
                                ev.tool_result = Some(result);
                                events.push(ev);
                            }
                        }
                    }
                }
                if let Some(tokens) = tokens {
                    let usage = build_usage(&tokens, &model);
                    if usage.total_tokens > 0 {
                        let mut ev = new(NormalizedEventKind::Usage);
                        ev.role = None;
                        ev.usage = Some(usage);
                        ev.model = Some(model).filter(|m| !m.is_empty());
                        events.push(ev);
                    }
                }
            }
            Body::Undecodable { user: true } => turn_id = Some(msg.id),
            Body::Other | Body::Undecodable { user: false } => {}
        }
    }
    Ok((events, next_watermark))
}

fn event(
    session_id: &str,
    created: Option<i64>,
    turn_id: &Option<String>,
    kind: NormalizedEventKind,
) -> NormalizedEvent {
    NormalizedEvent {
        id: new_uuid_v4(),
        session_id: session_id.to_string(),
        ts: created.map_or_else(now_iso_8601, ms_to_iso_8601),
        provider: NormalizedEventProvider::Opencode,
        kind,
        turn_id: turn_id.clone(),
        ..Default::default()
    }
}

/// The newest message time of a chat, as an import watermark.
fn latest_cursor(db: &Connection, chat_id: &str) -> Result<Option<String>, OpencodeReadError> {
    let sql = match chat_schema(db, chat_id)? {
        Some(Schema::V2) => "SELECT max(time_created) FROM session_message WHERE session_id = ?1",
        Some(Schema::Legacy) => "SELECT max(time_created) FROM message WHERE session_id = ?1",
        None => return Ok(None),
    };
    let max: Option<i64> = db.query_row(sql, [chat_id], |r| r.get(0))?;
    Ok(max.map(|t| t.to_string()))
}

/// Which stored chat a terminal launch created.
#[derive(Debug, PartialEq, Eq)]
pub enum LaunchChat {
    NotFound,
    Found(String),
    /// Several chats with user content carry the marker: never guess.
    Ambiguous(usize),
}

/// The launch marker as `compose_launch_prompt` pastes it after the task.
pub(crate) fn marker_comment(needle: &str) -> String {
    format!("<!-- {needle} -->")
}

/// What the user typed: a launch prompt without the marker vst appended to it.
fn without_marker<'a>(text: &'a str, marker: &str) -> &'a str {
    match text.trim_end().strip_suffix(marker) {
        Some(typed) => typed.trim_end(),
        None => text,
    }
}

/// Find the chat whose FIRST user message ends with this launch's prompt marker
/// (`<!-- {needle} -->`, pasted by `compose_launch_prompt`). Subagent and forked
/// chats are ignored, as is anything outside `dirs` (the session's cwd).
///
/// Relaunches that lost the chat id left marker-only chats behind; they hold
/// nothing from the user, so one chat that does wins over them.
pub fn find_launch_chat(
    db: &Connection,
    needle: &str,
    dirs: [&str; 2],
) -> Result<LaunchChat, OpencodeReadError> {
    let v2 = has_v2(db)?
        && fits(
            db,
            "SELECT id, parent_id, fork_session_id, directory FROM session_v2",
        )?;
    let legacy = has_legacy(db)? && fits(db, "SELECT id, parent_id, directory FROM session")?;
    if !v2 && !legacy {
        return Err(OpencodeReadError::UnknownSchema);
    }
    let comment = marker_comment(needle);
    // (chat id, holds nothing but the marker)
    let mut matches: Vec<(String, bool)> = Vec::new();
    let mut consider = |id: String, user_texts: Vec<String>| {
        let Some(first) = user_texts.first() else {
            return;
        };
        if first.trim_end().ends_with(&comment) && !matches.iter().any(|(m, _)| *m == id) {
            let empty = user_texts.len() == 1 && first.trim() == comment;
            matches.push((id, empty));
        }
    };

    if v2 {
        let ids = candidate_ids(
            db,
            "SELECT DISTINCT s.id FROM session_v2 s JOIN session_message m ON m.session_id = s.id \
             WHERE s.parent_id IS NULL AND s.fork_session_id IS NULL \
             AND s.directory IN (?1, ?2) AND m.type = 'user' AND instr(m.data, ?3) > 0",
            dirs,
            needle,
        )?;
        for id in ids {
            let texts = first_two_v2_user_texts(db, &id)?;
            consider(id, texts);
        }
    }
    if legacy {
        // Looks only at each chat's first user message: this runs on every poll.
        let ids = candidate_ids(
            db,
            "SELECT s.id FROM session s WHERE s.parent_id IS NULL AND s.directory IN (?1, ?2) \
             AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = \
                 (SELECT m.id FROM message m WHERE m.session_id = s.id \
                  AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END = 'user' \
                  ORDER BY m.time_created, m.id LIMIT 1) \
                 AND instr(p.data, ?3) > 0)",
            dirs,
            needle,
        )?;
        for id in ids {
            let texts = first_two_legacy_user_texts(db, &id)?;
            consider(id, texts);
        }
    }

    if matches.len() > 1 && matches.iter().any(|(_, empty)| !empty) {
        matches.retain(|(_, empty)| !empty);
    }
    Ok(match matches.len() {
        0 => LaunchChat::NotFound,
        1 => LaunchChat::Found(matches.remove(0).0),
        n => LaunchChat::Ambiguous(n),
    })
}

fn first_two_v2_user_texts(db: &Connection, chat_id: &str) -> rusqlite::Result<Vec<String>> {
    Ok(db
        .prepare(
            "SELECT data FROM session_message WHERE session_id = ?1 AND type = 'user' \
             ORDER BY seq LIMIT 2",
        )?
        .query_map([chat_id], |r| r.get::<_, Option<String>>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .iter()
        .filter_map(|d| string(&object(d.as_deref())?, "text"))
        .collect())
}

fn first_two_legacy_user_texts(db: &Connection, chat_id: &str) -> rusqlite::Result<Vec<String>> {
    let messages = db
        .prepare(
            "SELECT id FROM message WHERE session_id = ?1 \
             AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END = 'user' \
             ORDER BY time_created, id LIMIT 2",
        )?
        .query_map([chat_id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut parts =
        db.prepare("SELECT data FROM part WHERE message_id = ?1 ORDER BY time_created, id")?;
    messages
        .iter()
        .map(|id| {
            let texts: Vec<String> = parts
                .query_map([id], |r| r.get::<_, Option<String>>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .iter()
                .filter_map(|d| object(d.as_deref()))
                .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|p| string(&p, "text"))
                .collect();
            Ok(texts.join("\n"))
        })
        .collect()
}

/// Whether resuming this chat can work: `false` only when a session table we
/// know lacks it (a store with neither can't tell, so `true`).
pub fn chat_exists(db: &Connection, chat_id: &str) -> rusqlite::Result<bool> {
    let mut known = false;
    for table in ["session_v2", "session"] {
        let sql = format!("SELECT 1 FROM {table} WHERE id = ?1");
        if !fits(db, &sql)? {
            continue;
        }
        known = true;
        if db
            .query_row(&sql, [chat_id], |_| Ok(()))
            .optional()?
            .is_some()
        {
            return Ok(true);
        }
    }
    Ok(!known)
}

fn candidate_ids(
    db: &Connection,
    sql: &str,
    dirs: [&str; 2],
    needle: &str,
) -> rusqlite::Result<Vec<String>> {
    db.prepare(sql)?
        .query_map(params![dirs[0], dirs[1], needle], |r| r.get(0))?
        .collect()
}

/// Open the store read-only. `None` when the file is missing or unopenable.
pub(crate) fn open_store(db_path: &str) -> Option<Connection> {
    if !std::path::Path::new(db_path).exists() {
        return None;
    }
    let conn = Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    // opencode writes while we read.
    conn.busy_timeout(Duration::from_secs(2)).ok()?;
    Some(conn)
}

/// `$XDG_DATA_HOME` (else `~/.local/share`)`/opencode/opencode.db`, or
/// `<account dir>/opencode/opencode.db` for a named account (its
/// `XDG_DATA_HOME`, Decision 6).
pub fn opencode_native_store_path(account_dir: Option<&std::path::Path>) -> String {
    let base = match account_dir {
        Some(dir) => dir.to_path_buf(),
        None => crate::opencode_accounts::system_data_dir(),
    };
    base.join("opencode")
        .join("opencode.db")
        .display()
        .to_string()
}

/// An opencode importer built from a test seam (injected db path).
pub struct OpencodeHistoryImporter {
    /// `None` = the System store, resolved per read.
    db_path: Option<String>,
}

impl OpencodeHistoryImporter {
    /// The session's own account store wins over this importer's default.
    fn db_path(&self, req: &NativeImportRequest) -> String {
        match req.account_dir.as_deref() {
            Some(dir) => opencode_native_store_path(Some(dir)),
            None => self
                .db_path
                .clone()
                .unwrap_or_else(|| opencode_native_store_path(None)),
        }
    }

    /// `None` (with a warning) when the store is missing or unreadable.
    fn read(
        &self,
        req: &NativeImportRequest,
        skip: &[NativeSkipSpan],
    ) -> Option<NativeImportResult> {
        let Some(conn) = open_store(&self.db_path(req)) else {
            tracing::warn!(
                session_id = %req.session_id,
                "opencode import: store is missing or cannot be opened"
            );
            return None;
        };
        match import_outside(
            &conn,
            &req.session_id,
            &req.agent_chat_id,
            req.watermark.as_deref(),
            skip,
        ) {
            Ok((events, next_watermark)) => Some(NativeImportResult {
                events,
                next_watermark,
            }),
            Err(err) => {
                tracing::warn!(session_id = %req.session_id, %err, "opencode import failed");
                None
            }
        }
    }
}

impl NativeHistoryImporter for OpencodeHistoryImporter {
    fn cli(&self) -> &'static str {
        "opencode"
    }

    fn import(&self, req: &NativeImportRequest) -> NativeImportResult {
        self.read(req, &[]).unwrap_or_else(|| NativeImportResult {
            events: Vec::new(),
            next_watermark: req.watermark.clone().unwrap_or_default(),
        })
    }

    fn read_history(&self, req: &NativeImportRequest) -> Option<NativeHistoryChange> {
        self.read_history_skipping(req, &[])
    }

    fn read_history_skipping(
        &self,
        req: &NativeImportRequest,
        skip: &[NativeSkipSpan],
    ) -> Option<NativeHistoryChange> {
        Some(NativeHistoryChange {
            result: self.read(req, skip)?,
            superseded_turn_ids: Vec::new(),
            dedupe_content: true,
        })
    }

    /// A locked store is transient, and sealing past it would drop the turns.
    fn retry_failed_import_before_seal(&self) -> bool {
        true
    }

    /// The cursor is a message `time_created` (epoch ms), so the clock serves
    /// even when the store is locked.
    fn position_now(&self) -> Option<String> {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        Some(now.ok()?.as_millis().to_string())
    }

    fn position_of(&self, ts: &str) -> Option<String> {
        let at = chrono::DateTime::parse_from_rfc3339(ts).ok()?;
        Some(at.timestamp_millis().to_string())
    }

    fn current_cursor(&self, req: &NativeImportRequest) -> Option<String> {
        let conn = open_store(&self.db_path(req))?;
        latest_cursor(&conn, &req.agent_chat_id).ok().flatten()
    }
}

/// Create an opencode importer (None → the System store).
pub fn create_opencode_history_importer(db_path: Option<String>) -> OpencodeHistoryImporter {
    OpencodeHistoryImporter { db_path }
}

/// The shared default opencode importer.
pub fn opencode_history_importer() -> &'static dyn NativeHistoryImporter {
    static IMPORTER: std::sync::OnceLock<OpencodeHistoryImporter> = std::sync::OnceLock::new();
    IMPORTER.get_or_init(|| create_opencode_history_importer(None))
}
