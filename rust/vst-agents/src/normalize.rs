//! Pure `session/update` → [`NormalizedEvent`] mapping — ports
//! `daemon/src/services/acp/normalize.ts`. No state, no I/O. Per-CLI quirks
//! are handled by an optional [`AcpEnrichHook`] the plugin supplies, never by
//! branching on `provider` in here (docs/PLUGINS.md § Agent plugin / Gotcha #2).
//!
//! `AcpTransport` streams the raw ACP `SessionUpdate` (see
//! `acp_transport.rs`'s doc comment on why that split exists); this module is
//! what turns those into `vst_types::NormalizedEvent`s.
//!
//! The only update kinds that render nothing are those the daemon has no use
//! for (`user_message_chunk` is daemon-owned; `session_info_update`,
//! `config_option_update`, `usage_update` are not rendered) — they count as
//! "handled", not an error.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use agent_client_protocol::schema::v1 as acp;
use agent_client_protocol::schema::v1::{
    AudioContent, AvailableCommand, AvailableCommandInput, Content, ContentBlock, ContentChunk,
    CurrentModeUpdate, Diff, EmbeddedResource, ImageContent, Plan, ResourceLink, SessionUpdate,
    TextContent, ToolCall, ToolCallContent, ToolCallLocation, ToolCallStatus, ToolCallUpdate,
    ToolKind, UnstructuredCommandInput,
};
use vst_types::{
    AcpToolKind, ContentBlockType, NormalizedContentBlock, NormalizedEvent, NormalizedEventKind,
    NormalizedEventProvider, PlanEntryRecord, PlanEntryState, PlanPriority, Role, ToolDiff,
    ToolLocation, ToolStatus, UsageInfo, MAX_PLAN_ENTRIES, MAX_PLAN_ENTRY_CHARS,
};

/// Map ACP plan entries to wire records: control chars -> space, trim, drop
/// empties, truncate on a char boundary, keep at most `MAX_PLAN_ENTRIES`.
/// Unknown status -> `Unknown`, unknown priority -> `None` (never an error).
pub fn plan_entry_records(entries: &[acp::PlanEntry]) -> Vec<PlanEntryRecord> {
    entries
        .iter()
        .filter_map(|e| {
            let cleaned: String = e
                .content
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
            let trimmed = cleaned.trim();
            if trimmed.is_empty() {
                return None;
            }
            let content: String = trimmed.chars().take(MAX_PLAN_ENTRY_CHARS).collect();
            let status = match e.status {
                acp::PlanEntryStatus::Pending => PlanEntryState::Pending,
                acp::PlanEntryStatus::InProgress => PlanEntryState::InProgress,
                acp::PlanEntryStatus::Completed => PlanEntryState::Completed,
                _ => PlanEntryState::Unknown,
            };
            let priority = match e.priority {
                acp::PlanEntryPriority::High => Some(PlanPriority::High),
                acp::PlanEntryPriority::Medium => Some(PlanPriority::Medium),
                acp::PlanEntryPriority::Low => Some(PlanPriority::Low),
                _ => None,
            };
            Some(PlanEntryRecord {
                content,
                status,
                priority,
            })
        })
        .take(MAX_PLAN_ENTRIES)
        .collect()
}

/// `"Plan updated · {done} of {total}"`; `None` for an empty plan.
pub fn plan_summary_text(entries: &[PlanEntryRecord]) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    let done = entries
        .iter()
        .filter(|e| e.status == PlanEntryState::Completed)
        .count();
    Some(format!("Plan updated · {done} of {}", entries.len()))
}

/// Per-plugin enrichment hook: given the raw update and the event this module
/// already produced, optionally return a REPLACEMENT event (e.g. mapping a
/// claude-specific `plan` update onto a richer `status`). Return `None` to
/// accept the default mapping unchanged.
pub type AcpEnrichHook =
    dyn Fn(&SessionUpdate, &NormalizedEvent) -> Option<NormalizedEvent> + Send + Sync;

static EVENT_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Generate a unique id for a normalized event (the TS uses `randomUUID()`).
fn event_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let n = EVENT_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{nanos:x}-{n:x}")
}

/// Gap 1 — single-block mapper for `agent_message_chunk`/`agent_thought_chunk`.
/// Text-only content is unchanged: `{ text }`, no `blocks` field, matching the
/// TS exactly.
fn to_normalized_block(block: &ContentBlock) -> Option<NormalizedContentBlock> {
    match block {
        ContentBlock::Text(TextContent { text, .. }) => Some(NormalizedContentBlock {
            r#type: ContentBlockType::Text,
            text: Some(text.clone()),
            mime_type: None,
            data: None,
            uri: None,
            name: None,
        }),
        ContentBlock::Image(ImageContent {
            mime_type, data, ..
        }) => Some(NormalizedContentBlock {
            r#type: ContentBlockType::Image,
            text: None,
            mime_type: Some(mime_type.clone()),
            data: Some(data.clone()),
            uri: None,
            name: None,
        }),
        ContentBlock::Audio(AudioContent {
            mime_type, data, ..
        }) => Some(NormalizedContentBlock {
            r#type: ContentBlockType::Audio,
            text: None,
            mime_type: Some(mime_type.clone()),
            data: Some(data.clone()),
            uri: None,
            name: None,
        }),
        ContentBlock::ResourceLink(ResourceLink {
            uri,
            name,
            mime_type,
            ..
        }) => Some(NormalizedContentBlock {
            r#type: ContentBlockType::ResourceLink,
            text: None,
            mime_type: mime_type.clone(),
            data: None,
            uri: Some(uri.clone()),
            name: Some(name.clone()),
        }),
        ContentBlock::Resource(EmbeddedResource { resource, .. }) => {
            // TS reads the nested resource's `uri` and optional `mimeType`.
            let (uri, mime_type) = match resource {
                agent_client_protocol::schema::v1::EmbeddedResourceResource::TextResourceContents(
                    t,
                ) => (Some(t.uri.clone()), t.mime_type.clone()),
                agent_client_protocol::schema::v1::EmbeddedResourceResource::BlobResourceContents(
                    b,
                ) => (Some(b.uri.clone()), b.mime_type.clone()),
                _ => (None, None),
            };
            Some(NormalizedContentBlock {
                r#type: ContentBlockType::Resource,
                text: None,
                mime_type,
                data: None,
                uri,
                name: None,
            })
        }
        _ => None,
    }
}

/// `contentFromChunk`: returns `(text, blocks)` where exactly one is `Some` for
/// a mappable block and both are `None` when the block maps to nothing.
fn content_from_chunk(
    block: &ContentBlock,
) -> (Option<String>, Option<Vec<NormalizedContentBlock>>) {
    match to_normalized_block(block) {
        Some(mapped) if mapped.r#type == ContentBlockType::Text => (mapped.text, None),
        Some(mapped) => (None, Some(vec![mapped])),
        None => (None, None),
    }
}

/// Unwrap one `ToolCallContent` entry: `{type:"content",content}` → the inner
/// `ContentBlock`; other entries are returned as-is.
fn unwrap_tool_call_content(entry: &ToolCallContent) -> Option<&ContentBlock> {
    match entry {
        ToolCallContent::Content(Content { content, .. }) => Some(content),
        _ => None,
    }
}

/// A 1-based line start an agent attached to a `Diff` via `_meta`
/// (`oldStart` / `newStart`). Anything that is not an integer in `1..=u32::MAX`
/// is ignored. A diff that carries starts is treated as already positioned
/// (`vst_diff::trim_tool_diffs` leaves it untouched).
fn meta_line_start(
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
    key: &str,
) -> Option<u32> {
    let n = meta?.get(key)?.as_u64()?;
    u32::try_from(n).ok().filter(|n| *n >= 1)
}

/// Extract `{type:"diff"}` entries from a `tool_call`/`tool_call_update.content`
/// array.
fn tool_diffs_from_content(content: &[ToolCallContent]) -> Option<Vec<ToolDiff>> {
    let diffs: Vec<ToolDiff> = content
        .iter()
        .filter_map(|entry| match entry {
            ToolCallContent::Diff(Diff {
                path,
                old_text,
                new_text,
                meta,
                ..
            }) => {
                let starts = meta_line_start(meta.as_ref(), "oldStart")
                    .zip(meta_line_start(meta.as_ref(), "newStart"));
                Some(ToolDiff {
                    path: path.to_string_lossy().into_owned(),
                    old_text: old_text.clone(),
                    new_text: new_text.clone(),
                    // Both starts or neither: a lone one would number one side wrong.
                    old_start: starts.map(|(old, _)| old),
                    new_start: starts.map(|(_, new)| new),
                })
            }
            _ => None,
        })
        .collect();
    if diffs.is_empty() {
        return None;
    }
    // A whole-file diff (opencode v2 sends the full file as old/new on every
    // edit) becomes one diff per changed hunk. Small snippets are untouched by
    // the size gate, so claude's edits pass through byte-identically.
    let mut diffs = diffs;
    vst_diff::trim_tool_diffs(&mut diffs);
    Some(diffs)
}

const WRITE_TOOL_NAMES: &[&str] = &[
    "write",
    "writefile",
    "write_file",
    "writetofile",
    "write_to_file",
    "create_file",
    "new_file",
];

/// True iff `name` (lowercased, non-alphanumeric stripped) names a
/// "write a whole file" tool — either an exact match in [`WRITE_TOOL_NAMES`]
/// or a `write_*`/`*_write` shape.
pub(crate) fn is_write_tool_name(name: &str) -> bool {
    let lower: String = name
        .chars()
        .filter_map(|c| {
            let l = c.to_ascii_lowercase();
            (l.is_ascii_lowercase() || l.is_ascii_digit() || l == '_').then_some(l)
        })
        .collect();
    WRITE_TOOL_NAMES.contains(&lower.as_str())
        || lower.starts_with("write_")
        || lower.ends_with("_write")
}

/// Fallback tool-diff extraction from a tool's raw/refined `input` object
/// (rather than its `content` array) — some ACP-speaking agents (not
/// claude-code) never emit a `{type:"diff"}` content entry for a full-file
/// write, only the raw tool call input. Ports `toolDiffsFromInput`.
fn tool_diffs_from_input(
    title: Option<&str>,
    input: Option<&serde_json::Value>,
    kind: Option<&ToolKind>,
    locations: Option<&[ToolLocation]>,
) -> Option<Vec<ToolDiff>> {
    let obj = input?.as_object()?;
    let name = title.unwrap_or("");
    let has_edit = matches!(obj.get("old_string"), Some(serde_json::Value::String(_)))
        || matches!(obj.get("oldText"), Some(serde_json::Value::String(_)))
        || matches!(obj.get("edits"), Some(serde_json::Value::Array(_)));
    let is_write = is_write_tool_name(name) || (matches!(kind, Some(ToolKind::Edit)) && !has_edit);
    if !is_write {
        return None;
    }

    let path = [
        "file_path",
        "filePath",
        "path",
        "TargetFile",
        "targetFile",
        "target_file",
        "file",
        "filename",
    ]
    .iter()
    .find_map(|key| match obj.get(*key) {
        Some(serde_json::Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        _ => None,
    })
    .or_else(|| {
        locations
            .and_then(|locs| locs.first())
            .map(|l| l.path.clone())
    })?;

    let content = [
        "content",
        "CodeContent",
        "codeContent",
        "code_content",
        "contents",
        "text",
        "file_content",
        "fileContent",
    ]
    .iter()
    .find_map(|key| match obj.get(*key) {
        Some(serde_json::Value::String(s)) => Some(s.clone()),
        _ => None,
    })?;

    Some(vec![ToolDiff {
        path,
        old_text: Some(String::new()),
        new_text: content,
        old_start: None,
        new_start: None,
    }])
}

/// Extract text blocks from a `tool_call`/`tool_call_update.content` array
/// (existing behavior).
pub(crate) fn text_from_tool_call_content(content: &[ToolCallContent]) -> Option<String> {
    let parts: Vec<String> = content
        .iter()
        .filter_map(unwrap_tool_call_content)
        .filter_map(|block| content_from_chunk(block).0)
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

/// `tool_call`/`tool_call_update.locations` → `toolLocations`.
fn tool_locations_from(raw: &[ToolCallLocation]) -> Option<Vec<ToolLocation>> {
    if raw.is_empty() {
        return None;
    }
    Some(
        raw.iter()
            .map(|loc| ToolLocation {
                path: loc.path.to_string_lossy().into_owned(),
                line: loc.line.map(i64::from),
            })
            .collect(),
    )
}

/// ACP `ToolKind` → `AcpToolKind`, or `None` for the catch-all `other` / future
/// kinds.
fn tool_kind_from(kind: &ToolKind) -> Option<AcpToolKind> {
    match kind {
        ToolKind::Read => Some(AcpToolKind::Read),
        ToolKind::Edit => Some(AcpToolKind::Edit),
        ToolKind::Delete => Some(AcpToolKind::Delete),
        ToolKind::Move => Some(AcpToolKind::Move),
        ToolKind::Search => Some(AcpToolKind::Search),
        ToolKind::Execute => Some(AcpToolKind::Execute),
        ToolKind::Think => Some(AcpToolKind::Think),
        ToolKind::Fetch => Some(AcpToolKind::Fetch),
        ToolKind::SwitchMode => Some(AcpToolKind::SwitchMode),
        ToolKind::Other | _ => None,
    }
}

/// ACP `ToolCallStatus` → `ToolStatus`, or `None` when not one of the four.
pub(crate) fn tool_status_from(status: &ToolCallStatus) -> Option<ToolStatus> {
    match status {
        ToolCallStatus::Pending => Some(ToolStatus::Pending),
        ToolCallStatus::InProgress => Some(ToolStatus::InProgress),
        ToolCallStatus::Completed => Some(ToolStatus::Completed),
        ToolCallStatus::Failed => Some(ToolStatus::Failed),
        _ => None,
    }
}

/// True iff the raw_input value is "empty" (null, or an object with no keys) —
/// the TS's `refinedInput` guard.
fn is_empty_input(value: &serde_json::Value) -> bool {
    matches!(value, serde_json::Value::Null)
        || matches!(value, serde_json::Value::Object(m) if m.is_empty())
}

/// Map ONE `session/update` payload into zero-or-one `NormalizedEvent`. Returns
/// `None` for update kinds this daemon has nothing useful to render.
pub fn normalize_session_update(
    update: &SessionUpdate,
    session_id: &str,
    provider: NormalizedEventProvider,
    enrich: Option<&AcpEnrichHook>,
) -> Option<NormalizedEvent> {
    let stamp = |kind: NormalizedEventKind, extra: NormalizedEvent| {
        let mut ev = extra;
        ev.id = event_id();
        ev.session_id = session_id.to_string();
        ev.ts = crate::util::now_iso_8601();
        ev.provider = provider;
        ev.kind = kind;
        ev
    };
    let base: Option<NormalizedEvent>;

    match update {
        SessionUpdate::AgentMessageChunk(ContentChunk {
            content,
            message_id,
            ..
        }) => {
            let (text, blocks) = content_from_chunk(content);
            if text.is_none() && blocks.is_none() {
                return None;
            }
            let mut ev = NormalizedEvent::default();
            ev.role = Some(Role::Assistant);
            ev.text = text;
            ev.blocks = blocks;
            ev.native_message_id = message_id.as_ref().map(|id| id.0.to_string());
            base = Some(stamp(NormalizedEventKind::Text, ev));
        }
        SessionUpdate::AgentThoughtChunk(ContentChunk { content, .. }) => {
            let (text, blocks) = content_from_chunk(content);
            if text.is_none() && blocks.is_none() {
                return None;
            }
            let mut ev = NormalizedEvent::default();
            ev.role = Some(Role::Assistant);
            ev.text = text;
            ev.blocks = blocks;
            base = Some(stamp(NormalizedEventKind::Thinking, ev));
        }
        SessionUpdate::UserMessageChunk(_) => {
            // Daemon-owned in the existing model — the daemon already
            // synthesizes `user` events at enqueue time, so an agent-echoed
            // user chunk is redundant. Skip it rather than double-rendering.
            return None;
        }
        SessionUpdate::ToolCall(ToolCall {
            tool_call_id,
            title,
            kind,
            status,
            content,
            locations,
            raw_input,
            ..
        }) => {
            let tool_name = if !title.is_empty() {
                Some(title.clone())
            } else {
                None
            };
            let tool_locations = tool_locations_from(locations);
            let mut ev = NormalizedEvent::default();
            ev.role = Some(Role::Assistant);
            ev.tool_id = Some(tool_call_id.to_string());
            ev.tool_name = tool_name.clone();
            ev.tool_input = raw_input.clone();
            ev.tool_locations = tool_locations.clone();
            ev.tool_kind = tool_kind_from(kind);
            ev.tool_diffs = tool_diffs_from_content(content).or_else(|| {
                tool_diffs_from_input(
                    tool_name.as_deref(),
                    raw_input.as_ref(),
                    Some(kind),
                    tool_locations.as_deref(),
                )
            });
            ev.tool_status = tool_status_from(status);
            base = Some(stamp(NormalizedEventKind::ToolUse, ev));
        }
        SessionUpdate::ToolCallUpdate(ToolCallUpdate {
            tool_call_id,
            fields,
            ..
        }) => {
            let status =
                tool_status_from(fields.status.as_ref().unwrap_or(&ToolCallStatus::Pending));
            let text = text_from_tool_call_content(fields.content.as_deref().unwrap_or_default());
            // Propagate rawInput from refinement events; a non-empty object is
            // the refined input, otherwise leave it unset.
            let refined_input = fields.raw_input.clone().filter(|v| !is_empty_input(v));
            let tool_result = fields.content.as_ref().map(|_| vst_types::ToolResult {
                content: text.clone(),
                is_error: Some(fields.status.as_ref() == Some(&ToolCallStatus::Failed)),
            });
            let tool_locations =
                tool_locations_from(fields.locations.as_deref().unwrap_or_default());
            let mut ev = NormalizedEvent::default();
            ev.tool_id = Some(tool_call_id.to_string());
            ev.tool_input = refined_input.clone();
            ev.tool_result = tool_result;
            ev.tool_status = status;
            ev.tool_diffs = tool_diffs_from_content(fields.content.as_deref().unwrap_or_default())
                .or_else(|| {
                    refined_input.as_ref().and_then(|input| {
                        tool_diffs_from_input(
                            fields.title.as_deref(),
                            Some(input),
                            fields.kind.as_ref(),
                            tool_locations.as_deref(),
                        )
                    })
                });
            ev.tool_locations = tool_locations;
            ev.tool_kind = fields.kind.as_ref().and_then(tool_kind_from);
            base = Some(stamp(NormalizedEventKind::ToolResult, ev));
        }
        SessionUpdate::CurrentModeUpdate(CurrentModeUpdate {
            current_mode_id, ..
        }) => {
            let mut ev = NormalizedEvent::default();
            ev.mode_id = Some(current_mode_id.to_string());
            base = Some(stamp(NormalizedEventKind::ModeUpdate, ev));
        }
        SessionUpdate::AvailableCommandsUpdate(update) => {
            let commands: Vec<vst_types::Command> = update
                .available_commands
                .iter()
                .map(map_available_command)
                .collect();
            let mut ev = NormalizedEvent::default();
            ev.commands = Some(commands);
            base = Some(stamp(NormalizedEventKind::CommandsUpdate, ev));
        }
        SessionUpdate::Plan(Plan { entries, .. }) => {
            let records = plan_entry_records(entries);
            let mut ev = NormalizedEvent::default();
            ev.text = plan_summary_text(&records);
            ev.plan_entries = Some(records);
            base = Some(stamp(NormalizedEventKind::Plan, ev));
        }
        SessionUpdate::UsageUpdate(u) => {
            // Mid-turn context-window snapshot: `used` = tokens in context,
            // `size` = window. Cost only when reported in USD.
            let mut ev = NormalizedEvent::default();
            ev.usage = Some(UsageInfo {
                total_tokens: u.used as i64,
                context_window: (u.size > 0).then_some(u.size as i64),
                cost_usd: u
                    .cost
                    .as_ref()
                    .filter(|c| c.currency == "USD")
                    .map(|c| c.amount),
                ..Default::default()
            });
            base = Some(stamp(NormalizedEventKind::Usage, ev));
        }
        SessionUpdate::SessionInfoUpdate(_) | SessionUpdate::ConfigOptionUpdate(_) => return None,
        // `#[non_exhaustive]` — unknown future update kinds are dropped, not
        // thrown, matching the TS default arm.
        _ => return None,
    }

    let base = base?;
    let enriched = enrich.and_then(|hook| hook(update, &base));
    Some(enriched.unwrap_or(base))
}

fn map_available_command(command: &AvailableCommand) -> vst_types::Command {
    // Strip ONE leading "/" here — the single choke point where an ACP command
    // entry is built. Names flow downstream into a catalog of BARE names
    // (matchLongestName prepends its own "/").
    let raw_name = command.name.clone();
    let name = raw_name.strip_prefix('/').unwrap_or(&raw_name).to_string();
    let argument_hint = match &command.input {
        Some(AvailableCommandInput::Unstructured(UnstructuredCommandInput { hint, .. })) => {
            Some(hint.clone())
        }
        _ => None,
    };
    vst_types::Command {
        name,
        description: command.description.clone(),
        argument_hint,
        group: None,
    }
}
