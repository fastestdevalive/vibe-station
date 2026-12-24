# Rich Chat turn and transcript

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## Chat API → harness connection

- **Turn admission** — `POST /api/sessions/:id/chat` queues a turn or may steer a running turn. A turn with comments steers or queues like any other. The plugin supplies the launch spec. `merge_account_env` applies the account environment or stops the spawn. Read the [agent plugin boundary](../../PLUGINS.md#agent-plugin--all-cli-specific-logic-lives-in-the-plugin-nowhere-else) for CLI-specific changes. [P/queue](../../../rust/vst-agents/src/json_agent_session/queue.rs) · [P/ACP connection](../../../rust/vst-agents/src/json_agent_session/connection.rs)
- **Connection identity** — For `session/load`, plugins declaring `acp_session_id_is_native()` prefer `agent_chat_id` and can retry a distinct `acp_session_id`. Other plugins prefer `acp_session_id`, falling back to `agent_chat_id` when absent. Failed or unsupported loads can create a fresh session. [P/reconnect ID selection](../../../rust/vst-agents/src/json_agent_session/model_race.rs) · [P/connection](../../../rust/vst-agents/src/json_agent_session/connection.rs) · [Two session identities](../../RICH-CHAT-ACP.md#5-two-session-identities)

## ACP prompt → persisted transcript

- **Streaming** — ACP `session/prompt` + `sessionId` → adapter updates → normalized turn events. Inspect the ACP runner for normalization and watchdog handling. [P/ACP turn runner](../../../rust/vst-agents/src/acp_run_turn.rs) · [Rich Chat over ACP](../../RICH-CHAT-ACP.md)
- **Search and outline** — Transcript events → `insert_message` → persisted message rows. A search-index error marks the index stale without aborting the message commit. Contiguous delta runs are the search unit. The outline catches up by chunk and a stale `revision` triggers a summary refetch. [P/transcript store](../../../rust/vst-store/src/transcript.rs) · [P/search fixtures](../../../rust/vst-store/tests/fixtures/transcript_search_cases.json) · [Transcript search and navigation](../transcript-navigation.md)
