//! Behavior contract for `normalize::normalize_session_update` — ports
//! `daemon/src/__tests__/acpNormalize.test.ts` (1.T3).
//!
//! Pure `session/update` → `NormalizedEvent` mapping. Per-CLI quirks go
//! through the optional enrich hook, never by branching on `provider` inside
//! `normalize.rs` (Gotcha #2). No state, no I/O.

use agent_client_protocol::schema::v1::{
    AvailableCommand, AvailableCommandInput, AvailableCommandsUpdate, Content, ContentBlock,
    ContentChunk, CurrentModeUpdate, Diff, ImageContent, Plan, PlanEntry, PlanEntryPriority,
    PlanEntryStatus, SessionUpdate, TextContent, ToolCall, ToolCallContent, ToolCallStatus,
    ToolCallUpdate, ToolCallUpdateFields, UnstructuredCommandInput,
};
use vst_agents::normalize::normalize_session_update;
use vst_types::{NormalizedEvent, NormalizedEventKind, NormalizedEventProvider};

const SID: &str = "sess1";
const PROVIDER: NormalizedEventProvider = NormalizedEventProvider::Claude;

fn norm(update: SessionUpdate) -> Option<NormalizedEvent> {
    normalize_session_update(&update, SID, PROVIDER, None)
}

#[test]
fn maps_agent_message_chunk_to_text_event() {
    let ev = norm(SessionUpdate::AgentMessageChunk(ContentChunk::new(
        ContentBlock::Text(TextContent::new("hi")),
    )));
    let ev = ev.expect("a text chunk should map to a text event");
    assert_eq!(ev.kind, NormalizedEventKind::Text);
    assert_eq!(ev.text.as_deref(), Some("hi"));
    assert_eq!(ev.role, Some(vst_types::Role::Assistant));
}

#[test]
fn message_chunk_keeps_the_harness_message_id() {
    let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new("hi")));
    let ev = norm(SessionUpdate::AgentMessageChunk(
        chunk.clone().message_id("msg-1"),
    ))
    .unwrap();
    assert_eq!(
        serde_json::to_value(&ev).unwrap()["nativeMessageId"],
        "msg-1"
    );

    let ev = norm(SessionUpdate::AgentMessageChunk(chunk)).unwrap();
    assert!(serde_json::to_value(&ev)
        .unwrap()
        .get("nativeMessageId")
        .is_none());
}

#[test]
fn maps_agent_thought_chunk_to_thinking_event() {
    let ev = norm(SessionUpdate::AgentThoughtChunk(ContentChunk::new(
        ContentBlock::Text(TextContent::new("hmm")),
    )));
    let ev = ev.expect("a thought chunk should map to a thinking event");
    assert_eq!(ev.kind, NormalizedEventKind::Thinking);
}

#[test]
fn drops_user_message_chunk() {
    let ev = norm(SessionUpdate::UserMessageChunk(ContentChunk::new(
        ContentBlock::Text(TextContent::new("hi")),
    )));
    assert!(
        ev.is_none(),
        "user_message_chunk is daemon-owned; must be dropped"
    );
}

#[test]
fn maps_tool_call_then_tool_call_update_same_tool_id() {
    let tool_use = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-1", "Bash").raw_input(serde_json::json!({ "command": "ls" })),
    ))
    .expect("tool_call maps to tool_use");
    assert_eq!(tool_use.kind, NormalizedEventKind::ToolUse);
    assert_eq!(tool_use.tool_id.as_deref(), Some("tc-1"));
    assert_eq!(
        tool_use
            .tool_input
            .as_ref()
            .and_then(|v| v.get("command").and_then(|c| c.as_str())),
        Some("ls")
    );

    let tool_result = norm(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
        "tc-1",
        ToolCallUpdateFields::new()
            .status(ToolCallStatus::Completed)
            .content(vec![ToolCallContent::Content(Content::new(
                ContentBlock::Text(TextContent::new("file1\nfile2")),
            ))]),
    )))
    .expect("tool_call_update maps to tool_result");
    assert_eq!(tool_result.kind, NormalizedEventKind::ToolResult);
    assert_eq!(tool_result.tool_id.as_deref(), Some("tc-1"));
    assert!(tool_result
        .tool_result
        .as_ref()
        .and_then(|t| t.content.as_deref())
        .unwrap_or_default()
        .contains("file1"));
}

#[test]
fn in_progress_tool_call_update_has_no_tool_result() {
    let ev = norm(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
        "tc-1",
        ToolCallUpdateFields::new().status(ToolCallStatus::InProgress),
    )))
    .expect("an in-progress update still emits an event");
    assert_eq!(ev.kind, NormalizedEventKind::ToolResult);
    assert_eq!(ev.tool_status, Some(vst_types::ToolStatus::InProgress));
    assert!(ev.tool_result.is_none());
}

#[test]
fn agent_message_chunk_with_non_text_block_populates_blocks() {
    let ev = norm(SessionUpdate::AgentMessageChunk(ContentChunk::new(
        ContentBlock::Image(ImageContent::new("abc123", "image/png")),
    )))
    .expect("image chunk maps to a text-kind event with blocks");
    assert_eq!(ev.kind, NormalizedEventKind::Text);
    assert!(ev.text.is_none());
    let blocks = ev.blocks.expect("blocks populated");
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].r#type, vst_types::ContentBlockType::Image);
    assert_eq!(blocks[0].mime_type.as_deref(), Some("image/png"));
    assert_eq!(blocks[0].data.as_deref(), Some("abc123"));
}

#[test]
fn tool_call_with_diff_content_populates_tool_diffs() {
    let ev = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-2", "Edit").content(vec![ToolCallContent::Diff(
            Diff::new("/a.ts", "new").old_text("old"),
        )]),
    ))
    .expect("tool_call with a diff maps to tool_use");
    let diffs = ev.tool_diffs.expect("toolDiffs populated");
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].path, "/a.ts");
    assert_eq!(diffs[0].old_text.as_deref(), Some("old"));
    assert_eq!(diffs[0].new_text, "new");
}

#[test]
fn tool_call_with_write_tool_input_populates_tool_diffs_with_empty_old_text() {
    let ev = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-3", "Write").raw_input(
            serde_json::json!({ "file_path": "/src/index.ts", "content": "console.log('hello');" }),
        ),
    ))
    .expect("tool_call with a write-shaped input maps to tool_use");
    let diffs = ev
        .tool_diffs
        .expect("toolDiffs populated from raw_input fallback");
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].path, "/src/index.ts");
    assert_eq!(diffs[0].old_text.as_deref(), Some(""));
    assert_eq!(diffs[0].new_text, "console.log('hello');");
}

#[test]
fn tool_call_edit_kind_without_edit_shaped_input_is_treated_as_a_write() {
    // Some ACP agents send `kind: "edit"` with a create/write-shaped raw
    // input (no old_string/oldText/edits) instead of a claude-style write
    // tool name — the TS fallback treats that as a write too.
    let ev = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-4", "apply_patch")
            .kind(agent_client_protocol::schema::v1::ToolKind::Edit)
            .raw_input(serde_json::json!({ "path": "/b.ts", "text": "whole file" })),
    ))
    .expect("tool_call maps to tool_use");
    let diffs = ev.tool_diffs.expect("toolDiffs populated");
    assert_eq!(diffs[0].path, "/b.ts");
    assert_eq!(diffs[0].old_text.as_deref(), Some(""));
    assert_eq!(diffs[0].new_text, "whole file");
}

#[test]
fn tool_call_edit_kind_with_old_string_input_is_not_treated_as_a_write() {
    // `kind: "edit"` with an edit-shaped input (has old_string/new_string)
    // must NOT be reinterpreted by the write fallback — the `hasEdit` guard
    // exists precisely to keep real edits from being misdetected as writes.
    let ev = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-5", "apply_patch")
            .kind(agent_client_protocol::schema::v1::ToolKind::Edit)
            .raw_input(
                serde_json::json!({ "file_path": "/c.ts", "old_string": "a", "new_string": "b" }),
            ),
    ))
    .expect("tool_call maps to tool_use");
    assert!(
        ev.tool_diffs.is_none(),
        "an edit-kind tool call with edit-shaped input must not synthesize a write diff"
    );
}

#[test]
fn current_mode_update_maps_to_mode_update() {
    let ev = norm(SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new(
        "build",
    )))
    .expect("current_mode_update maps to mode_update");
    assert_eq!(ev.kind, NormalizedEventKind::ModeUpdate);
    assert_eq!(ev.mode_id.as_deref(), Some("build"));
}

#[test]
fn available_commands_update_strips_one_leading_slash() {
    let ev = norm(SessionUpdate::AvailableCommandsUpdate(
        AvailableCommandsUpdate::new(vec![AvailableCommand::new("/plan", "Plan mode")]),
    ))
    .expect("available_commands_update maps to commands_update");
    assert_eq!(ev.kind, NormalizedEventKind::CommandsUpdate);
    let cmds = ev.commands.expect("commands populated");
    // Catalog names are BARE — downstream prepends its own "/".
    assert_eq!(cmds.len(), 1);
    assert_eq!(cmds[0].name, "plan");
    assert_eq!(cmds[0].description, "Plan mode");
}

#[test]
fn available_commands_update_preserves_hint_as_argument_hint() {
    let ev = norm(SessionUpdate::AvailableCommandsUpdate(
        AvailableCommandsUpdate::new(vec![
            AvailableCommand::new("code-review", "Review the diff").input(
                AvailableCommandInput::Unstructured(UnstructuredCommandInput::new(
                    "[effort] [target]",
                )),
            ),
            AvailableCommand::new("/plan", "Plan mode"),
        ]),
    ))
    .expect("available_commands_update maps to commands_update");
    let cmds = ev.commands.expect("commands populated");
    assert_eq!(cmds.len(), 2);
    assert_eq!(cmds[0].name, "code-review");
    assert_eq!(cmds[0].description, "Review the diff");
    assert_eq!(cmds[0].argument_hint.as_deref(), Some("[effort] [target]"));
    assert_eq!(cmds[1].name, "plan");
    assert_eq!(cmds[1].description, "Plan mode");
}

fn entry(content: &str, prio: PlanEntryPriority, st: PlanEntryStatus) -> PlanEntry {
    PlanEntry::new(content, prio, st)
}

#[test]
fn maps_plan_to_plan_event() {
    use vst_types::{PlanEntryState, PlanPriority};
    let ev = norm(SessionUpdate::Plan(Plan::new(vec![
        entry(
            "step 1",
            PlanEntryPriority::High,
            PlanEntryStatus::Completed,
        ),
        entry(
            "step 2",
            PlanEntryPriority::Medium,
            PlanEntryStatus::InProgress,
        ),
        entry("step 3", PlanEntryPriority::Low, PlanEntryStatus::Pending),
    ])))
    .expect("plan maps to a plan event");
    assert_eq!(ev.kind, NormalizedEventKind::Plan);
    assert_eq!(ev.text.as_deref(), Some("Plan updated · 1 of 3"));
    let entries = ev.plan_entries.expect("entries set");
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].content, "step 1");
    assert_eq!(entries[0].status, PlanEntryState::Completed);
    assert_eq!(entries[0].priority, Some(PlanPriority::High));
    assert_eq!(entries[1].status, PlanEntryState::InProgress);
    assert_eq!(entries[2].priority, Some(PlanPriority::Low));
}

#[test]
fn plan_entries_are_sanitised_and_capped() {
    use vst_types::{MAX_PLAN_ENTRIES, MAX_PLAN_ENTRY_CHARS};
    let long = "é".repeat(MAX_PLAN_ENTRY_CHARS + 50);
    let ev = norm(SessionUpdate::Plan(Plan::new(vec![
        entry(
            "  a\tb\nc\u{7}d  ",
            PlanEntryPriority::Medium,
            PlanEntryStatus::Pending,
        ),
        entry(
            "   \n ",
            PlanEntryPriority::Medium,
            PlanEntryStatus::Pending,
        ),
        entry(&long, PlanEntryPriority::Medium, PlanEntryStatus::Pending),
    ])))
    .unwrap();
    let entries = ev.plan_entries.unwrap();
    assert_eq!(entries.len(), 2, "blank entry dropped");
    assert_eq!(entries[0].content, "a b c d");
    assert_eq!(entries[1].content.chars().count(), MAX_PLAN_ENTRY_CHARS);

    let many: Vec<PlanEntry> = (0..MAX_PLAN_ENTRIES + 25)
        .map(|i| {
            entry(
                &format!("e{i}"),
                PlanEntryPriority::Low,
                PlanEntryStatus::Pending,
            )
        })
        .collect();
    let ev = norm(SessionUpdate::Plan(Plan::new(many))).unwrap();
    assert_eq!(ev.plan_entries.unwrap().len(), MAX_PLAN_ENTRIES);
}

#[test]
fn empty_plan_maps_to_cleared_plan_event() {
    let ev = norm(SessionUpdate::Plan(Plan::new(vec![]))).expect("empty plan maps to plan");
    assert_eq!(ev.kind, NormalizedEventKind::Plan);
    assert_eq!(ev.plan_entries, Some(vec![]));
    assert_eq!(ev.text, None);
}

#[test]
fn plan_decoded_from_wire_json_maps_to_a_plan_event() {
    use vst_types::PlanEntryState;
    // Wire shapes a future adapter may send decode through serde; build the
    // update from JSON so the enum fallbacks are exercised end to end.
    let raw = serde_json::json!({
        "sessionUpdate": "plan",
        "entries": [
            { "content": "x", "priority": "medium", "status": "pending" },
        ]
    });
    let update: SessionUpdate = serde_json::from_value(raw).expect("plan decodes");
    let ev = norm(update).unwrap();
    assert_eq!(ev.plan_entries.unwrap()[0].status, PlanEntryState::Pending);
}

#[test]
fn unknown_update_kind_is_dropped_not_thrown() {
    // SessionInfoUpdate / ConfigOptionUpdate are not rendered.
    use agent_client_protocol::schema::v1::SessionInfoUpdate;
    let ev = norm(SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new()));
    assert!(ev.is_none(), "unmapped update kinds are dropped");
}

#[test]
fn usage_update_maps_to_usage_event_with_window_and_usd_cost() {
    use agent_client_protocol::schema::v1::{Cost, UsageUpdate};
    let ev = norm(SessionUpdate::UsageUpdate(
        UsageUpdate::new(12_000, 200_000).cost(Cost::new(0.5, "USD")),
    ))
    .expect("usage update is mapped");
    assert_eq!(ev.kind, NormalizedEventKind::Usage);
    let u = ev.usage.expect("usage set");
    assert_eq!(u.total_tokens, 12_000);
    assert_eq!(u.context_window, Some(200_000));
    assert_eq!(u.cost_usd, Some(0.5));

    let ev = norm(SessionUpdate::UsageUpdate(
        UsageUpdate::new(1, 2).cost(Cost::new(0.5, "EUR")),
    ))
    .unwrap();
    assert_eq!(ev.usage.unwrap().cost_usd, None, "non-USD cost is dropped");
}

#[test]
fn usage_update_with_zero_size_has_no_window() {
    use agent_client_protocol::schema::v1::UsageUpdate;
    let ev = norm(SessionUpdate::UsageUpdate(UsageUpdate::new(5_000, 0)))
        .expect("usage update is mapped");
    let u = ev.usage.expect("usage set");
    assert_eq!(u.total_tokens, 5_000);
    assert_eq!(
        u.context_window, None,
        "size 0 means unknown, not a 0 window"
    );
}

#[test]
fn the_enrich_hook_can_replace_the_default_mapping() {
    let ev = normalize_session_update(
        &SessionUpdate::Plan(Plan::new(vec![])),
        SID,
        PROVIDER,
        Some(&|_raw, base| {
            let mut replaced = base.clone();
            replaced.text = Some("overridden".to_string());
            Some(replaced)
        }),
    );
    assert_eq!(
        ev.expect("enrich hook should produce an event")
            .text
            .as_deref(),
        Some("overridden")
    );
}

#[test]
fn normalized_event_ts_is_iso8601() {
    // 1.T3 — every normalized event ts must parse via RFC3339 (ISO-8601), not
    // the old "<secs>.<ms>Z" epoch-seconds format.
    let ev = norm(SessionUpdate::AgentMessageChunk(ContentChunk::new(
        ContentBlock::Text(TextContent::new("hi")),
    )))
    .expect("a text chunk should map to a text event");
    assert!(
        chrono::DateTime::parse_from_rfc3339(&ev.ts).is_ok(),
        "ts not ISO-8601: {}",
        ev.ts
    );
    assert!(ev.ts.ends_with('Z'), "ts must end with Z: {}", ev.ts);
}

/// A 60-line file, each line padded so the whole file clears the trim threshold.
fn big_file(tag: &str) -> String {
    (1..=60)
        .map(|i| format!("{tag} line {i:03} ........................................\n"))
        .collect()
}

#[test]
fn whole_file_diff_on_tool_call_is_trimmed_to_hunks_with_real_line_numbers() {
    let old = big_file("before");
    let new = old
        .replace("before line 020 ", "after line 020  ")
        .replace("before line 050 ", "after line 050  ");
    let ev = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-big", "Edit").content(vec![ToolCallContent::Diff(
            Diff::new("/big.ts", new).old_text(old),
        )]),
    ))
    .expect("tool_call with a whole-file diff maps to tool_use");
    let diffs = ev.tool_diffs.expect("toolDiffs populated");

    assert_eq!(diffs.len(), 2, "two changed regions => two hunks");
    assert_eq!(diffs[0].old_start, Some(17));
    assert_eq!(diffs[0].new_start, Some(17));
    assert_eq!(diffs[1].old_start, Some(47));
    assert_eq!(diffs[1].new_start, Some(47));
    // Hunk-sized payloads, not the whole file.
    assert!(diffs.iter().all(|d| d.new_text.len() < 1024));
    assert!(diffs[0].new_text.contains("after line 020"));
    assert!(!diffs[0].new_text.contains("before line 001"));
}

#[test]
fn whole_file_diff_on_tool_call_update_is_trimmed_too() {
    let old = big_file("before");
    let new = old.replace("before line 030 ", "after line 030  ");
    let ev = norm(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
        "tc-big",
        ToolCallUpdateFields::new().content(vec![ToolCallContent::Diff(
            Diff::new("/big.ts", new).old_text(old),
        )]),
    )))
    .expect("tool_call_update with a whole-file diff maps to tool_result");
    let diffs = ev.tool_diffs.expect("toolDiffs populated");

    assert_eq!(diffs.len(), 1, "one changed region => one hunk");
    assert_eq!(diffs[0].old_start, Some(27));
    assert_eq!(diffs[0].new_start, Some(27));
    assert!(diffs[0].new_text.len() < 1024);
}

#[test]
fn small_snippet_diff_is_untouched_by_the_trim() {
    let ev = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-small", "Edit").content(vec![ToolCallContent::Diff(
            Diff::new("/a.ts", "new").old_text("old"),
        )]),
    ))
    .expect("tool_call with a small diff maps to tool_use");
    let diffs = ev.tool_diffs.expect("toolDiffs populated");
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].old_text.as_deref(), Some("old"));
    assert_eq!(diffs[0].old_start, None);
    assert_eq!(diffs[0].new_start, None);
}

fn diff_with_meta(meta: serde_json::Value) -> Vec<vst_types::ToolDiff> {
    let meta = meta.as_object().cloned();
    norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-meta", "Edit").content(vec![ToolCallContent::Diff(
            Diff::new("/m.txt", "new").old_text("old").meta(meta),
        )]),
    ))
    .expect("tool_use")
    .tool_diffs
    .expect("toolDiffs populated")
}

#[test]
fn diff_meta_line_starts_are_carried_and_not_retrimmed() {
    let diffs = diff_with_meta(serde_json::json!({"oldStart": 7, "newStart": 9}));
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0].old_start, Some(7));
    assert_eq!(diffs[0].new_start, Some(9));
    assert_eq!(diffs[0].old_text.as_deref(), Some("old"));
    assert_eq!(diffs[0].new_text, "new");
}

#[test]
fn diff_without_meta_has_no_line_starts() {
    let ev = norm(SessionUpdate::ToolCall(
        ToolCall::new("tc-nometa", "Edit").content(vec![ToolCallContent::Diff(
            Diff::new("/m.txt", "new").old_text("old"),
        )]),
    ))
    .expect("tool_use");
    let diffs = ev.tool_diffs.expect("toolDiffs populated");
    assert_eq!((diffs[0].old_start, diffs[0].new_start), (None, None));
}

#[test]
fn malformed_diff_meta_is_ignored() {
    for meta in [
        serde_json::json!({"oldStart": 0, "newStart": 0}),
        serde_json::json!({"oldStart": -3, "newStart": 1.5}),
        serde_json::json!({"oldStart": "4", "newStart": null}),
        serde_json::json!({"oldStart": 4_294_967_296_u64, "newStart": true}),
        serde_json::json!({"other": 1}),
        serde_json::json!({"newStart": 9}),
        serde_json::json!({"oldStart": 4}),
        serde_json::json!({"oldStart": 4, "newStart": 0}),
    ] {
        let diffs = diff_with_meta(meta.clone());
        assert_eq!(
            (diffs[0].old_start, diffs[0].new_start),
            (None, None),
            "{meta}"
        );
    }
}
