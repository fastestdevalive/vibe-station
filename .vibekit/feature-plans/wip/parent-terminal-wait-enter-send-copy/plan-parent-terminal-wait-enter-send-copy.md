---
feature: parent-terminal-wait-enter-send-copy
status: wip
commits: 2 (1 daemon/cli + mirrored api/types.ts, 1 ui)
---

<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: `vst agent wait`, Global `"Enter is send now"`, and Terminal Copy (Desktop + Mobile)

## Problem & Goals

- Terminal-mode parents (all harnesses, including Claude and `agy`) have no synchronous way to wait for spawned subagents without unsafe PTY paste injection.
- Rich Chat `Enter` queues behind a running turn when mid-turn steering is unavailable (`agy`) or ineligible (attachments/mentions), blocking quick follow-ups; `"Enter is send now"` should also immediately send arriving subagent updates (`subagent_notify`).
- Selecting text in `TerminalPane` does not copy to the system clipboard on desktop, and mobile `attachTouchScroll` (`touch-action: none`) blocks native touch selection and copy.
- Deliverables: **2 commits** — Commit 1 (Daemon + CLI + mirrored `web-ui/src/api/types.ts` per `AGENTS.md`) and Commit 2 (Web UI).

## Change Map

```
rust/
  vst-types/src/rest/
    settings.rs        # +enter_is_send_now on Settings & PatchSettingsBody
    sessions.rs        # +send_now on ChatBody; +WaitMatch, +WaitResult types
  vst-types/src/events.rs & ws.rs  # +enter_is_send_now on SettingsThemeUpdated
  vst-routes/src/
    settings.rs        # parse/persist/broadcast enterIsSendNow in config.json
    oobe.rs            # +enter_is_send_now: None in SettingsThemeUpdated literal
    sessions.rs        # pass send_now; wait_sessions handler
  vst-ws/src/broadcaster.rs        # +enter_is_send_now in SettingsThemeUpdated
  vst-lifecycle/src/subagent_notify.rs  # +NotifyDeps::promote_notice_slot default no-op; call once after batch
  vst-agents/
    assets/agent-subagent-terminal.md   # Terminal-only wait instructions
    src/prompt_builder.rs               # include terminal fragment in build_prompt & build_direct_prompt when !rich_chat
    src/json_agent_chat.rs              # +send_now in EnqueueChatTurnOpts
    src/json_agent_session/queue.rs     # +submit_send_now (steer else atomic front+stop)
  vst-daemon/src/server.rs              # /sessions/wait route; Arc<AtomicBool> enter_is_send_now in ProductionNotifyDeps
  vst-cli/src/
    program.rs & main.rs                # AgentCommand::Wait + dispatch
    commands/agent/{mod.rs,wait.rs}     # `vst agent wait` subcommand

web-ui/src/
  api/types.ts                          # (in Commit 1!) mirror enterIsSendNow, sendNow, WaitResult
  api/client.ts & mock.ts               # +sendNow on sendChat; +enterIsSendNow in mock settings/events
  hooks/useEnterIsSendNow.ts            # global setting hook (mirrors useCompactToolBlocks.ts)
  components/settings/AppearanceSetting.tsx  # "Enter is send now" toggle
  components/chat/
    sendStopModel.ts                    # sendNow mode & tooltips
    Composer.tsx                        # pass sendNow on Enter & Send button when enterIsSendNow && busy
  components/layout/ChatPane.tsx        # forward sendNow to useChat.send; suppress steer-failed notice when sendNow
  hooks/useChat.ts                      # forward sendNow to chatRepository/api; include !!sendNow in attemptKey
  components/layout/TerminalPane.tsx    # desktop copy (reuse copyText.ts, OSC 52) + mobile Select overlay
  lib/terminal-touch-scroll.ts          # long-press (450 ms, multi-touch/move-safe) callback for mobile copy
```

## Key Decisions

1. **Terminal subagent wait is uniform (`vst agent wait`) across all Terminal harnesses (including Claude):**
   - No `subagent_notify` → `TerminalDeliveryHandle` PTY injection; `prompt_builder.rs` includes `assets/agent-subagent-richchat.md` only when `rich_chat == true`, and `assets/agent-subagent-terminal.md` only when `!rich_chat` (in both `build_prompt` and `build_direct_prompt`).
   - Do **not** reuse the heading `"Subagents (Rich Chat only)"` in `agent-subagent-terminal.md` (`rust/vst-agents/tests/prompt_builder.rs:279,368` assert its absence when `!rich_chat`).
2. **`"Enter is send now"` (`enterIsSendNow`, default `false`) steers first, else interrupts:**
   - Reuses `wouldSteer()` / `supports_mid_turn_steering()` when eligible; when unsteerable (`agy`, attachments, mentions, queued turns ahead), `submit_send_now` atomically pushes to the front of `queue` and captures `active_turn` under `self.0.state.lock()`, then calls `stop_active_turn` + `kick_drain` (same pattern as `promote_queued_turn` in `rust/vst-agents/src/json_agent_session/queue.rs:854`).
   - `Ctrl/Cmd + Enter` (`queue: true` / `steer: Some(false)`), `silent`, and `review.is_some()` always force normal FIFO queueing.
3. **Subagent updates respect `enterIsSendNow` without splitting coalesced batches:**
   - Add `fn promote_notice_slot(&self, _parent: &str) {}` to `NotifyDeps` (`rust/vst-lifecycle/src/subagent_notify.rs:51`) and call it **once** in `flush_parent` after the `populate_notice_slot` loop when `!slotted.is_empty()`.
   - `ProductionNotifyDeps` (`rust/vst-daemon/src/server.rs:335`) holds `enter_is_send_now: Arc<AtomicBool>` initialized from `config.json` at startup and updated in `spawn_subagent_notify_listener` on `ServerEvent::SettingsThemeUpdated { enter_is_send_now: Some(v), .. }`.
4. **Terminal clipboard copy reuses `web-ui/src/lib/copyText.ts` and preserves existing shortcuts / mount invariant:**
   - Desktop: in `TerminalPane.tsx:379` `attachCustomKeyEventHandler`, guard on `domEvent.type === "keydown"`. On `Cmd+C` (`metaKey && !ctrlKey && !shiftKey`) or `Ctrl+Shift+C`, if `term.hasSelection()`, call `void copyText(term.getSelection())` and return `false`. On `Ctrl+C` (`ctrlKey && !metaKey && !shiftKey`): if `term.hasSelection()`, `void copyText(term.getSelection())`, `term.clearSelection()`, return `false` (so a second `Ctrl+C` sends `\x03`); if `!term.hasSelection()`, return `true` so `\x03` reaches the PTY.
   - OSC 52: register `term.parser?.registerOscHandler?.(52, ...)` (disposed on cleanup); ignore `?` clipboard-read queries, cap payload at 1 MiB, decode base64 as UTF-8 (`Uint8Array` + `TextDecoder`), and call `void copyText(decoded)`.
   - Mobile: `attachTouchScroll` (`terminal-touch-scroll.ts`) cancels its 450 ms `onLongPress` timer on any `pointermove` past `deadZone`, `pointerup`/`pointercancel`, a **2nd active pointer** (pinch-zoom safety), or cleanup. `TerminalPane.tsx` also renders a touch-only (`isTouch`) floating `"Select"` button and a sibling native-selectable (`user-select: text`) `<pre>` overlay inside `.terminal-pane-stack-inner` (never unmounting `.terminal-wrap` / `hostRef`) with `"Copy"` + `"Done"` controls, extracting wrapped lines from `term.buffer.active` around `viewportY` (`line.isWrapped` + `line.translateToString(true)`).

## System Boundaries

- **`GET /api/sessions/wait` (`?ids=...&parent_id=...&all=bool&timeout_secs=300`):**
  - Registered as `.route("/sessions/wait", get(handle_wait_sessions))` in `rust/vst-daemon/src/server.rs` (`auth_middleware` strips `/api`).
  - **Ordering:** call `broadcaster.subscribe()` **before** the initial store check (preventing missed transitions); on `RecvError::Lagged(_)`, re-check the store.
  - Validation: `400` if both `ids` and `parent_id` are absent/empty; `timeout_secs` clamped to `1..=3600` (default `300`); `all` defaults to `false`.
  - Target resolution: if `ids` given, resolve those session IDs; if `parent_id` given, include all non-archived (`archived_at.is_none()`) sessions whose `parent_session_id == Some(parent_id)` (including ones already in a terminal/waiting state). `404` if resolved target list is empty.
  - Matching states: `LifecycleState::WaitingForHuman | LifecycleState::Done | LifecycleState::Exited`, or `ServerEvent::SessionDeleted` (reported with `state: "deleted"`, `output_tail: ""`). Ignore silent `SessionState` reasons (`is_silent_state_reason`) except `APPROVAL_REASON`.
  - `all == false` returns as soon as >= 1 target matches; `all == true` returns when every target has matched (or `timed_out: true` with partial matches). `output_tail` uses `session_output(&id, Some("50"))` (empty string if unavailable).
  - Response `200`: `WaitResult { matched: Vec<WaitMatch>, timed_out: bool }` where `WaitMatch { id, name, state, output_tail }`.
- **`GET / PATCH /api/settings` & `SettingsThemeUpdated`:**
  - `enter_is_send_now: Option<bool>` (`#[serde(default)]`, `enterIsSendNow` in JSON/TS), persisted in `config.json` via `SettingsRoutes::config_path()` (`rust/vst-routes/src/settings.rs:212`).
- **`POST /api/sessions/:id/chat` (`ChatBody`):**
  - `#[serde(default)] pub send_now: Option<bool>` (`sendNow?: boolean` in TS).

---

## Implementation Phase 1 — Daemon, CLI & Mirrored Wire Types (`Commit 1`)

- [x] **1.1** Add `#[serde(default)] pub enter_is_send_now: Option<bool>` to `Settings` & `PatchSettingsBody` (`rust/vst-types/src/rest/settings.rs:22,60`), `SettingsThemeUpdated` (`rust/vst-types/src/events.rs:208`, `rust/vst-types/src/ws.rs:276`), `rust/vst-routes/src/settings.rs` (`config.json` read/write/broadcast), `rust/vst-ws/src/broadcaster.rs`, `rust/vst-routes/src/oobe.rs:191`, and existing test structs (`rust/vst-routes/tests/utility_routes.rs`).
- [x] **1.2** Add `#[serde(default)] pub send_now: Option<bool>` to `ChatBody` (`rust/vst-types/src/rest/sessions.rs:346`), update `ChatBody` test literals (`rust/vst-types/tests/mentions_serde.rs:22`, `rust/vst-routes/tests/{sessions_group_c,review_chat,chat_client_message_id}.rs`), wire `send_now: bool` through `rust/vst-routes/src/sessions.rs` and `EnqueueChatTurnOpts` (`rust/vst-agents/src/json_agent_chat.rs:347`, updating call sites in `json_agent_chat.rs`, `sessions.rs`, `reset_carry.rs:99`, `json_agent_session_queue.rs:1828`), and implement `submit_send_now` in `rust/vst-agents/src/json_agent_session/queue.rs` (steer if eligible, else atomic `push_front` + `stop_active_turn` + `kick_drain`).
- [x] **1.3** Add default no-op `fn promote_notice_slot(&self, _parent: &str) {}` to `NotifyDeps` (`rust/vst-lifecycle/src/subagent_notify.rs:51`), call it once in `flush_parent` after the `populate_notice_slot` loop when `!slotted.is_empty()`, and wire `enter_is_send_now: Arc<AtomicBool>` in `ProductionNotifyDeps` + `spawn_subagent_notify_listener` (`rust/vst-daemon/src/server.rs:335,396`).
- [x] **1.4** Add `WaitMatch` / `WaitResult` (`rust/vst-types/src/rest/sessions.rs`), `wait_sessions` handler (`rust/vst-routes/src/sessions.rs`), and `.route("/sessions/wait", get(handle_wait_sessions))` (`rust/vst-daemon/src/server.rs`), subscribing to `Broadcaster` **before** the initial store check.
- [x] **1.5** Add `AgentCommand::Wait` (`rust/vst-cli/src/program.rs:174`, `rust/vst-cli/src/main.rs`) and `rust/vst-cli/src/commands/agent/{mod.rs,wait.rs}` (`vst agent wait [<id>...] [--children] [--all] [--timeout=<s>] [--json]`, using `crate::env::get_vst_session()`, no `/api` prefix, exit `1` on `timedOut: true`).
- [x] **1.6** Add `rust/vst-agents/assets/agent-subagent-terminal.md` (without the `"Subagents (Rich Chat only)"` heading) and include it in `rust/vst-agents/src/prompt_builder.rs` (`build_prompt` and `build_direct_prompt`) when `!rich_chat`.
- [x] **1.7** Mirror `enterIsSendNow?: boolean`, `sendNow?: boolean`, `WaitMatch`, and `WaitResult` in `web-ui/src/api/types.ts` (required in the same commit as Rust wire changes per `AGENTS.md`).
- [x] **1.T1** Run `cargo test -p vst-types -p vst-lifecycle -p vst-agents -p vst-routes -p vst-ws -p vst-daemon -p vst-cli` (with targeted tests for `enter_is_send_now`, `send_now`, `promote_notice_slot` batching, `wait_sessions`, `vst agent wait`, and `prompt_builder`) and commit Phase 1.

## Implementation Phase 2 — Web UI (`Commit 2`)

- [x] **2.1** Update `web-ui/src/api/client.ts:1938` (`sendChat` `sendNow?: boolean`) and `web-ui/src/api/mock.ts` (`enterIsSendNow` in `mockSettings`, `__test.setSettings`, `getSettings`, `updateSettings` + `settings:updated` emit, and `sendNow` in `sendChat`).
- [x] **2.2** Add `web-ui/src/hooks/useEnterIsSendNow.ts` (mirroring `useCompactToolBlocks.ts`) and add the `"Enter is send now"` toggle in `web-ui/src/components/settings/AppearanceSetting.tsx`.
- [x] **2.3** Update `web-ui/src/components/chat/sendStopModel.ts`, `Composer.tsx`, `web-ui/src/components/layout/ChatPane.tsx:1057`, and `web-ui/src/hooks/useChat.ts:832` (`attemptKey` + `sendChat`) so Enter and Send button pass `sendNow: true` when `enterIsSendNow && busy && !queue && reviewIds.length === 0`, and `ChatPane.tsx:1096` suppresses the `"Couldn't steer"` notice on intentional `sendNow` interrupts.
- [x] **2.4** Fix desktop clipboard copy in `web-ui/src/components/layout/TerminalPane.tsx`: reuse `web-ui/src/lib/copyText.ts` in `attachCustomKeyEventHandler` (`domEvent.type === "keydown"`, `Cmd+C`, `Ctrl+Shift+C`, `Ctrl+C` with `hasSelection()` + `clearSelection()`), add OSC 52 UTF-8 handler (`term.parser?.registerOscHandler?.(52, ...)`), and update `TerminalPane.test.tsx`'s `Terminal` mock.
- [x] **2.5** Add mobile terminal selection & copy in `web-ui/src/lib/terminal-touch-scroll.ts` (450 ms `onLongPress` cancelled on `pointermove` > `deadZone`, `pointerup`/`pointercancel`, or 2nd pointer) and `web-ui/src/components/layout/TerminalPane.tsx` (touch-only `"Select"` button + sibling `user-select: text` overlay inside `.terminal-pane-stack-inner` with `"Copy"` + `"Done"`, extracting wrapped lines from `term.buffer.active`).
- [x] **2.T1** Run `npm --prefix web-ui test -- --run` and `npm --prefix web-ui run typecheck` (or `tsc --noEmit`) + lint, and commit Phase 2.
