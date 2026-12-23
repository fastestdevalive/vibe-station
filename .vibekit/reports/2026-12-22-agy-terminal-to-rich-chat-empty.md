# Why Switching an AGY Terminal Agent to Rich Chat Left It Empty

## 1. What the Problem Is

When switching an `agy` session from Terminal (`tmux`) to Rich Chat (`json`) via `PATCH /api/sessions/:id/channel`:

1. `AgyPlugin::refresh_chat_id_on_toggle` **did** recover the `agy` conversation UUID from `~/.vibe-station/agy-logs/<sessionId>.log` (`Streaming conversation <uuid>` / `Created conversation <uuid>`) and saved it to `session.agent_chat_id`.
2. Next, `patch_session_channel` called `res.agent.import_native_history().await` to backfill terminal-phase turns into the session's `messages.db`.
3. However, `AgyPlugin` (`rust/vst-agents/src/agy.rs`) did **not** implement `native_history_importer()` (it inherited the default `None`). As a result:
   - `import_native_history()` returned `None` immediately without writing any rows.
   - `messages.db` stayed empty, so Rich Chat opened blank.
   - Even after sending a new message in Rich Chat, `AcpConnection` deliberately ignores `session/update` notifications replayed during `session/load` (only attaching its `out_of_band` sink *after* `session/load` completes), so the earlier terminal turns never appeared in the UI.

## 2. How We Missed It

- **Deferred on the `agy acp` migration:** When `agy` Rich Chat was re-enabled on native `agy acp` (commit `06184aa75`), `native_history_importer` was explicitly deferred because `agy` persists conversations in an internal binary protobuf format (`~/.gemini/antigravity-cli/conversations/<id>.pb`) with no parser in `vibe-station`.
- **Tests encoded the absence:** `registry_plugins::agy_is_identical_rich_chat_default_tmux`, `native_history_import::importer_registry_gate`, and `modes_and_open::test_modes_supported_clis_and_models` all asserted `native_history_importer().is_none()` / `!agy.imports_native_history`, so CI stayed green.
- **ID bridging vs. transcript transfer:** `agy` *did* have conversation ID bridging (`--log-file` + `refresh_chat_id_on_toggle` + `agy acp` `session/load`), which kept the agent's own memory intact across the toggle, but without a `NativeHistoryImporter` the Rich Chat UI had nothing in `messages.db` to render.

## 3. How It Can Be Fixed Reliably

Instead of reverse-engineering `agy`'s undocumented `.pb` files, **`agy acp` itself already implements `session/load`**, which decodes the `.pb` store using `agy`'s own parser and replays the full conversation as standard ACP `session/update` notifications (`user_message_chunk`, `agent_thought_chunk`, `agent_message_chunk`, `tool_call`, etc.) before returning the `session/load` response.

### Implemented Fix

- Added `rust/vst-agents/src/agy_import.rs` (`AGY_HISTORY_IMPORTER`, implementing `NativeHistoryImporter`):
  - Spawns `agy acp --dangerously-skip-permissions` (respecting `AGY_BIN` and `req.cwd`), sends `initialize` + `session/load` for `req.agent_chat_id` with a 20s bounded timeout, collects all replayed `session/update`s, and terminates the child process.
  - Groups updates into turns, coalesces consecutive text/thinking/user chunks, strips any prepended `# vibe-station Agent Skill` launch prompt from `UserMessageChunk`, maps `ToolCall` / `ToolCallUpdate` via `normalize_session_update`, and emits matching `ToolResult` events for completed/failed `ToolCall`s that carry output inline.
  - Relies on `vst-store`'s `import_reconciled_transaction` (`dedupe_content: true`, `tool_id` + content-fingerprint deduplication) so repeated `tty ↔ json` toggles never duplicate turns already in `messages.db`.
- Wired `AgyPlugin::native_history_importer()` in `rust/vst-agents/src/agy.rs` to return `Some(&AGY_HISTORY_IMPORTER)` (which also flips `GET /api/supported-clis` `agy.importsNativeHistory` to `true`).
- Updated unit/integration assertions in `rust/vst-agents/tests/registry_plugins.rs`, `rust/vst-agents/tests/native_history_import.rs`, and `rust/vst-routes/tests/modes_and_open.rs`.

## 4. Verification

- **Unit & route suites:** `cargo test -p vst-agents` (including `agy_import`, `registry_plugins`, `native_history_import`) and `cargo test -p vst-routes` (including `modes_and_open`) pass.
- **Live end-to-end test on an isolated parallel daemon:**
  - Started `vst-daemon` with isolated `HOME=/tmp/vst-parallel-home` and `VST_PORT=19876` (leaving the running Vibe Station daemon and `~/.vibe-station` untouched).
  - Verified `GET /api/supported-clis` reports `agy.importsNativeHistory: true`.
  - Created an `agy` `tmux` session, ran a prompt to completion, and called `PATCH /api/sessions/:id/channel` with `{"channel": "json"}`.
  - Confirmed `200 OK` with `{"ok": true, "channel": "json", "historyImported": true}` and verified `messages.db` contained the stripped `user` prompt, `tool_use`, `tool_result`, and assistant `text` reply.
