<!--
RULES — read before writing or implementing:
1. FORMAT: Bullets, tables, code, diagrams ONLY — no prose paragraphs
2. REQUIREMENTS: One crisp line each — no verbose descriptions
3. CHECKLIST: Mark items [x] as you complete them — this is your persistent todo list
4. READING TIME: Optimize for fast human scanning — if it's hard to skim, rewrite it
-->

# Plan: Grok Build (grok) — v1

> Add Grok Build as one `AgentPlugin`: Rich Chat (ACP) by default, tmux TUI by channel toggle.

**Issue:** grok
**Branch:** `feat/grok-build`
**Status:** Implemented and verified. R2 trust and history work is complete in the [R2 plan](revision-2-plan.md).

> **Changed after this plan (PR #310 takeover).** Current behaviour lives in `docs/PLUGINS.md` and
> `rust/vst-agents/src/grok/`; where they disagree with this plan, they win. Main differences:
> model and effort reach grok through a process-local `GROK_CONFIG` overlay, never `--model` /
> `--reasoning-effort` (grok saves those flags as the user's defaults); there is no `max` effort;
> ACP runs `grok agent --always-approve --no-leader stdio`; a Terminal launch passes
> `--session-id <stable id>` and resumes with `-r`; the subagent tray stays on the default (hidden).
**PRD:** none — requirements below are the acceptance list

**Reference files:**
- Trait: `rust/vst-agents/src/plugin.rs`
- ACP spine: `rust/vst-agents/src/omp.rs`, `rust/vst-agents/src/acp_run_turn.rs`
- Import trait: `rust/vst-agents/src/native_history_importer.rs`
- Identity spike: `rust/vst-agents/examples/grok_identity_spike.rs`

---

## Revisions

- [Revision 1 — Plan limits and Rich Chat context](revision-1-plan.md)

---

## Problem & Concept

- Modes, Rich Chat, and the terminal pane have no `grok` harness
- Success is a **Grok Build** mode whose live behavior is the Today/After table
- Spike baseline (2026-12-05, grok 2.0.13) is Research, not a second design

## Out of Scope

- Named accounts, `grok-bot`, `grok cloud`, `agent headless`
- Reading `~/.grok/auth.json` or `config.toml` — see Decision 8
- Permission-mode picker; Rich Chat always `--always-approve` — see Decision 3
- Terminal upload button — see Decision 9
- `terminal_delivery()` / scheduled paste — default `None` until a readiness fixture exists
- Mid-turn steering — see Decision 10
- `session.sqlite` importer and `grok export` — only if Phase 5.6 fails
- Text-only / strip-all-tools ACP sessions

## Requirements

| # | Requirement |
|---|-------------|
| R1 | `CliId::Grok` is registered and `get_restore_command` returns `None` for a fresh session |
| R2 | Rich Chat turn shows assistant text and a tool row over the existing chat WebSocket |
| R3 | Terminal launch has no task text on argv; the task is a post-launch paste |
| R4 | json→tty seals the watermark; tty→json imports new `updates.jsonl` lines when that file exists |
| R5 | Reload resumes the same UUID via `session/load` (json) and `-r` (tmux) |
| R6 | A captured subagent notification shows in the tray; with no fixture the tray stays hidden |
| R7 | Doctor `plugin-grok` is Ok when `grok` is on PATH and Warn when it is not |
| R8 | `docs/PLUGINS.md` and `docs/RICH-CHAT-ACP.md` list grok |

---

## Change Map

```
rust/vst-types/src/
  domain.rs                      ~ CliId plus provider
rust/vst-agents/src/
  lib.rs                         ~ pub mod grok
  registry.rs                    ~ register plugin
  json_agent_chat.rs             ~ id to provider
  grok/mod.rs                    + plugin shell
  grok/terminal.rs               + TUI argv
  grok/trust.rs                  + folder trust
  grok/acp.rs                    + ACP turn
  grok/acp_enrich.rs             + event enrich
  grok/subagents.rs              + tray parse
  grok/import.rs                 + jsonl import
rust/vst-routes/src/
  sessions.rs                    ~ provider to CliId
rust/vst-daemon/src/
  doctor.rs                      ~ plugin-grok arm
  server.rs                      ~ models query arm
web-ui/src/api/
  types.ts                       ~ provider union
web-ui/src/lib/
  cliNames.ts                    ~ display name
web-ui/src/components/agent/
  ModeIcon.tsx                   ~ grok glyph
web-ui/src/assets/mode-icons/
  grok.svg                       + icon file
docs/
  PLUGINS.md                     ~ harness row
  RICH-CHAT-ACP.md               ~ identity row
```

| Today | After this plan |
|-------|-----------------|
| No `grok` in `CliId` or the mode list | A Grok Build mode exists and can be started |
| Rich Chat cannot spawn grok | Default channel is json and one ACP turn streams |
| Terminal cannot launch the grok TUI | tmux runs `grok` and pastes the task after ready |
| Channel toggle has no grok history | tty→json imports `updates.jsonl` when the file exists |
| Doctor does not mention grok | `plugin-grok` reports PATH Ok or Warn |

---

## Research

- `plugin.rs:264-290` — `name`, `default_model`, `default_mode_icon`, `prompt_delivery`, `get_launch_command`, `get_environment`, `get_ready_signal`, `compose_launch_prompt`, `default_channel`, `list_models` have no default
- `plugin.rs:49-54` — `PromptDelivery::PostLaunch` is the stdin-after-ready variant
- `plugin.rs:497-500` — `get_restore_command` must return `None` when the session has no stored id
- `plugin.rs:522-548` — `supports_json` defaults false; `supports_acp` defaults false
- `plugin.rs:654-663` — `acp_session_id_is_native` defaults false; `acp_meta` is the `session/new` `_meta` object
- `plugin.rs:710-744` — model uses `acp_initial_config_option`; extra keys use `acp_session_config_options`
- `registry.rs:65-88` — `SUPPORTED_CLIS` is `[CliId; 7]` and `resolve_plugin` matches every variant
- `json_agent_chat.rs:47-68` and `sessions.rs:7513-7522` — both enums are matched exhaustively
- `doctor.rs:718-749` — each `SUPPORTED_CLIS` entry becomes `plugin-<name>`; missing binary is `DoctorStatus::Warn`, `required: false`
- `server.rs:4455-4463` — unknown `?cli=` falls through to `CliId::Claude`
- `restore_contract.rs:22-44` — loops `SUPPORTED_CLIS` and asserts `get_restore_command == None`
- `registry.rs:52-61` — missing binary error is `` `{binary}` not found on PATH (searched: {path}) ``
- `omp.rs:580-619` — `run_turn_acp` + `first_turn_session_init` writes `agent_chat_id` from the ACP id
- `acp_connection.rs:87-90` — `AcpLaunchSpec { command, args, cwd, env, ... }`
- `native_history_importer.rs:16-48` — `import` returns events plus `next_watermark: String`; `current_cursor` default is `None`
- `opencode.rs:409-426` — PostLaunch result is `post_launch_input: Some(task + needle)`, `post_launch_submit: true`
- `grok_identity_spike.rs:73` — live argv that exited 0 is `grok agent --always-approve stdio`
- `plugin.rs:612` — `supports_mid_turn_steering` defaults false. `grok_steering_spike.rs` prints `STEERING_SUPPORTED` and stores no result
- `TerminalAttachmentUpload.tsx:14` — upload control is only `claude` and `codex`
- `cliNames.ts:3-11` — display names are a `Record`, unknown ids pass through
- `ModeIcon.tsx:15-24` — unknown icon key falls back to `◈`
- **Root cause:** grok is absent from `CliId`, so the registry, doctor, and Rich Chat never resolve it

---

## Architecture Diagram

```mermaid
flowchart TB
  subgraph UI[web-ui]
    CP[ChatPane]
    TP[TerminalPane]
    TG[ChannelToggleButton]
  end
  subgraph Routes[vst-routes]
    SP[spawn and PATCH channel]
    CH[POST chat]
  end
  subgraph grok_mod[grok plugin]
    T[terminal.rs]
    A[acp.rs]
    I[import.rs]
  end
  subgraph Shared[vst-agents]
    JAS[JsonAgentSession]
    ACM[AcpConnection]
  end
  CP --> CH --> JAS --> A --> ACM
  TP --> SP --> T
  TG --> SP
  ACM -->|stdio JSON-RPC| STDIO["grok agent --always-approve stdio"]
  SP -->|tmux| TUI[grok TUI]
  I --> JAS
```

---

## Design Details

### System Boundaries

| Boundary | Fields + types | Errors | Source of truth |
|----------|----------------|--------|-----------------|
| UI ↔ daemon | Existing `POST /api/sessions`, `POST /api/sessions/:id/chat`, `PATCH /api/sessions/:id/channel`. No new route. `cli: "grok"`, `channel: "json" \| "tmux"` | Existing 4xx from spawn. Missing binary: `` `grok` not found on PATH (searched: ...) `` | Session row in the daemon store |
| Plugin ↔ ACP | `AcpLaunchSpec { command: "grok", args: ["agent", "--always-approve", "stdio"], cwd: PathBuf, env: HashMap }` | ACP transport error becomes the existing turn `error` event | ACP `session/new` id, copied to `agent_chat_id` — see Decision 2 |
| Plugin ↔ grok TUI | argv in Decision 4. Task text is `ComposePromptResult.post_launch_input`, not argv | Ready timeout falls back after 8s. Trust dialog still up: do not paste — see Decision 5 | tmux pane |
| Plugin ↔ grok disk | Decision 6 | Missing `updates.jsonl`: empty events, watermark unchanged | `updates.jsonl` for import; SQLite for the Rich Chat transcript |
| Doctor ↔ PATH | `DoctorCheck { name: "plugin-grok", status: Ok \| Warn, required: false, group: AgentCli }` | Warn message: `grok not found on PATH (plugin unavailable)` | `resolve_bin_path("grok")` |

### Critical User Journeys (CUJs)

#### CUJ 1 — Rich Chat happy path

```mermaid
sequenceDiagram
  participant U as User
  participant UI as ChatPane
  participant D as Daemon
  participant G as grok
  U->>UI: Start Grok Build mode
  UI->>D: POST /api/sessions cli grok channel json
  D->>G: grok agent --always-approve stdio
  G-->>D: session/new id
  D->>D: store agent_chat_id
  U->>UI: Send a message
  UI->>D: POST /api/sessions/:id/chat
  D->>G: session/prompt
  G-->>D: session/update text and tool
  D-->>UI: transcript WebSocket
```

- **Error path:** `grok` missing on PATH → create fails with the `ensure_binary_on_path` string; no session stays `working`
- **Edge case:** model string `grok-4.6[effort=high]` splits per Decision 3; a model with no brackets sends no `reasoning_effort`

#### CUJ 2 — Terminal, then back to Rich Chat

After the Terminal reply completes, switch back to Rich Chat and confirm the new prompt and reply each appear exactly once. Repeat the switch and check for duplicates. Rewind a Terminal turn, submit a replacement, and verify Rich Chat drops the superseded turn, including across an existing import cursor. The [R2 plan](revision-2-plan.md) records the current trust, history discovery, and replacement contracts.

```mermaid
sequenceDiagram
  participant U as User
  participant UI as TerminalPane
  participant D as Daemon
  participant G as grok TUI
  U->>UI: Toggle to Terminal
  D->>D: seal watermark from updates.jsonl
  D->>G: tmux grok --no-auto-update --system-prompt-file path
  G-->>D: pane contains Grok Build
  D->>G: paste task
  U->>UI: Toggle to Rich Chat
  D->>D: import lines after watermark
  D-->>UI: imported turns in the transcript
```

- **Error path:** no `updates.jsonl` after the TUI turn → `historyImported: false`; SQLite rows already stored are left as they are
- **Edge case:** fresh session resume returns no `-r` argv — see Decision 4

### Data Model

| Entity | Field | Type | Constraints | Notes |
|--------|-------|------|-------------|-------|
| Session row | `agent_chat_id` | string, nullable | existing column | Set from ACP `session/new` id on the first json turn |
| Session row | `acp_session_id` | string, nullable | existing column | Same UUID while the ACP connection is live |
| Session row | `channel` | `json` or `tmux` | existing | Default `json` for a new grok session |
| Import cursor | `watermark` | string, nullable | existing importer cursor | Decimal 1-based line count in `updates.jsonl` |
| `summary.json` | `info.id` | string | must equal the directory uuid | Reject the file when it does not |
| `summary.json` | `info.cwd` | string | absolute path | Reject when not absolute |
| `updates.jsonl` | one JSON object per line | object | `params.sessionId` must equal the directory uuid | Other lines are skipped |
| `trusted_folders.toml` | `folders.<abs path>.trusted` | bool | `true` | Also `decided_at`: unix seconds |

- **Relationships:** one session UUID → one `sessions/<bucket>/<uuid>/` directory and one `agent-host/sessions/<uuid>/` directory
- **Indexes:** none added
- **Migration:** N — no new table or column

### API Contracts

```
No new REST route.
POST /api/sessions, POST /api/sessions/:id/chat, PATCH /api/sessions/:id/channel
  stay the existing handlers.
GET /api/supported-clis
  gains one row because GrokPlugin is in SUPPORTED_CLIS:
  { id: "grok", supportsJson: true, defaultChannel: "json" }
  Error when the binary is missing is the spawn error above, not a new code.
```

```
AgentPlugin methods GrokPlugin must define (no default on the trait):
  name() -> "grok"
  binary_name() -> "grok"          // inherited from name()
  default_model() -> ""            // grok's own default; picker uses list_models
  default_mode_icon(_) -> "grok"
  default_channel() -> Channel::Json
  supports_json() -> true
  supports_acp() -> true
  prompt_delivery() -> PromptDelivery::PostLaunch
  post_sentinel_delay_ms() -> Some(750)
  get_ready_signal() -> ReadySignal { sentinel: Some("Grok Build"), fallback_ms: 8000 }
  get_environment(_) -> empty BTreeMap
  list_models() -> bounded `grok models` parse, or { models: [], error: Some(reason) }
  supports_accounts() -> false     // trait default; do not override
  terminal_delivery() -> None      // trait default; do not override
```

### Key Decisions

#### Decision 1: One plugin module

- **Decision:** All grok behavior lives in `rust/vst-agents/src/grok/`. Callers use `resolve_plugin(CliId::Grok)` only
- **Rationale:** — see Research § root cause
- **Where:** `rust/vst-agents/src/registry.rs:79` — add `CliId::Grok => Box::new(grok::create_grok_plugin())`

#### Decision 2: ACP id is the native id

- **Decision:** `acp_session_id_is_native()` returns true. `first_turn_session_init` sets `agent_chat_id` to the `session/new` id. Do not capture an id from a stdio hook file
- **Rationale:** spike showed those ids match, and `SessionStart` did not run on `agent stdio` (`grok_identity_spike.rs:73`)
- **Where:** `rust/vst-agents/src/grok/acp.rs` — same closure shape as `omp.rs:612-619`

#### Decision 3: Rich Chat argv and model

- **Decision:** ACP args are exactly `["agent", "--always-approve", "stdio"]`. `acp_meta` is `{"rules": <system prompt>}` when the prompt is non-empty, otherwise `None`. `acp_initial_config_option` is `("model", model_id)` when the model id is non-empty. `acp_session_config_options` is `[("reasoning_effort", effort)]` only when the mode string contains `[effort=...]`
- **Rationale:** unattended turns cannot answer an approval card, and grok reads model plus effort from `session/set_config_option` (`omp.rs:590-592`, Research § `plugin.rs:710-744`)
- **Where:** `rust/vst-agents/src/grok/acp.rs`

```rust
// "grok-4.6[effort=high]" -> model grok-4.6, effort high.
// No bracket -> the whole string is the model and effort is omitted.
fn split_effort(model: &str) -> (String, Option<String>) { /* grok/acp.rs */ }
```

- **Catalog (Codex-style):** `list_models` expands each native `grok-*` id with
  synthetic `base[effort=level]` rows; `model_allowed_in_catalog` validates
  PATCH/mode strings; terminal forwards `--reasoning-effort` when effort is set
  — see `docs/PLUGINS.md` § Grok Build — models and reasoning effort

#### Decision 4: Terminal argv and restore

- **Decision:** Launch with `grok --no-auto-update`, adding `--model <id>` when selected and `--system-prompt-file <path>` when saved instructions are present. Paste and submit the task after the Terminal is ready. Restore an established native conversation with `-r <agent_chat_id>`.
- **Prompt semantics:** Terminal replaces Grok’s built-in system prompt with the saved instructions. Rich Chat appends the same instructions through ACP `rules` metadata. The file flag keeps the full prompt out of tmux arguments.
- **Where:** `rust/vst-agents/src/grok/terminal.rs`

```rust
// Paste task text after launch. Read system instructions from the saved file.
ComposePromptResult {
    post_launch_input: Some(task_plus_needle),
    post_launch_submit: true,
    ..Default::default()
}
```

#### Decision 5: Trust file before spawn

- **Decision:** Before a TUI spawn, write `$GROK_HOME/trusted_folders.toml` (`GROK_HOME` or `~/.grok`) with `trusted = true` and `decided_at` for the session cwd absolute path. Serialize writers with one mutex. Do not paste while the pane contains `Do you trust the contents of this directory?`
- **Rationale:** the first paste is typed into that dialog, and `n` quits grok
- **Where:** `rust/vst-agents/src/grok/trust.rs`

#### Decision 6: Import `updates.jsonl` only

- **Decision:** Home is `GROK_HOME` or `~/.grok`. Locate `sessions/**/<agent_chat_id>/updates.jsonl` by a confined walk (no cwd-hash function). Require `summary.json` `info.id == agent_chat_id` and absolute `info.cwd`. Join `user_message_chunk` / `agent_message_chunk` text until `turn_completed`. Apply `rewind_marker` on `_x.ai/session/update` by `target_prompt_index`. Watermark is the 1-based line count as a decimal string. `current_cursor` is that count when the file exists, else `None`
- **Rationale:** — see Research § `native_history_importer.rs:16-48`
- **Where:** `rust/vst-agents/src/grok/import.rs`

#### Decision 7: Exhaustive matches that do not fail closed

- **Decision:** Add `Grok` / `"grok"` on every exhaustive match, and also on `server.rs` even though `_ => CliId::Claude` compiles without it
- **Rationale:** a grok models query would otherwise list Claude models (`server.rs:4463`)
- **Where:** `domain.rs:43-96`, `registry.rs:65-88`, `json_agent_chat.rs:47-68`, `sessions.rs:7513-7522`, `doctor.rs:718-726`, `server.rs:4455-4463`, `web-ui/src/api/types.ts:505-512`

#### Decision 8: Doctor does not read grok credentials

- **Decision:** The only doctor row is the existing PATH check once `CliId::Grok` is in `SUPPORTED_CLIS`. Do not open `auth.json` or `config.toml`
- **Rationale:** vst does not read vendor credential files. Ok / Warn text is already `doctor.rs:734-749`
- **Where:** `rust/vst-daemon/src/doctor.rs:718`

#### Decision 9: No terminal upload control in v1

- **Decision:** Leave `TERMINAL_UPLOAD_CLIS` as `claude` and `codex`. Still install Claude-compat worktree hooks for the TUI (best-effort recorder). The upload button stays hidden
- **Rationale:** the control only renders for CLIs whose `UserPromptSubmit` hook consumes the pending-upload file (`TerminalAttachmentUpload.tsx:8-14`). The spike did not prove that hook
- **Where:** `web-ui/src/components/layout/TerminalAttachmentUpload.tsx:14` — unchanged

#### Decision 10: No mid-turn steering in v1

- **Decision:** Do not override `supports_mid_turn_steering`. Leave the spike example unused by the plugin
- **Rationale:** the probe has no stored `STEERING_SUPPORTED=true` result — see Research § `plugin.rs:612`
- **Where:** `rust/vst-agents/src/plugin.rs:612` — keep the default `false`

---

## Risks / Open Questions

| # | Question | Notes |
|---|----------|-------|
| 1 | No grok binary in CI? | Unit tests use fixtures. Live turn is `#[ignore]` unless `VST_GROK_LIVE=1` |
| 2 | Rich Chat → TUI writes no `updates.jsonl`? | Manual E2E (PR #8): json↔tmux toggle OK; import path covered by `tests/fixtures/grok/tui-session`. No live `updates.jsonl` observed from Rich Chat-only session before toggle — TUI turn may be required to mint the file |
| 3 | `Grok Build` sentinel never appears? | Fallback is 8s, then paste, unless Decision 5's trust string is on screen |
| 4 | Subagent method name unknown? | Phase 4 parses only a captured fixture. No fixture → tray stays hidden (R6) |

---

## Implementation Phases

### Phase 1 — Types and shell

- [x] **1.1** Add `CliId::Grok` and `NormalizedEventProvider::Grok` in `domain.rs:43` and `domain.rs:235`, plus `"grok"` in `web-ui/src/api/types.ts:505`
- [x] **1.2** Add `pub mod grok` in `lib.rs` next to `omp` (`lib.rs:86`). `grok/mod.rs` exports `create_grok_plugin()`
- [x] **1.3** Register in `SUPPORTED_CLIS` and `resolve_plugin` (`registry.rs:65-88`). Apply Decision 7
- [x] **1.4** Stub Decision 1 methods that the trait requires, with `default_channel() == Json` and `supports_json()` / `supports_acp()` true

**Verify phase 1:**
- [x] **1.T1** Unit — `grok_cli_id`: `CliId::from_str("grok") == Ok(CliId::Grok)`, `as_str() == "grok"`, `"nope"` is still `Err`. `cargo test -p vst-types grok_cli_id`
- [x] **1.T2** Integration — `every_plugin_returns_none_for_a_fresh_session` includes Grok and still asserts `None`. `cargo test -p vst-agents --test restore_contract`
- [x] **1.T3** Regression — `cargo check -p vst-types -p vst-agents -p vst-routes -p vst-daemon` exits 0

### Phase 2 — Terminal

- [x] **2.1** `grok/terminal.rs` — Decision 4 launch, restore, and `compose_launch_prompt` (`--system-prompt-file` for long prompts)
- [x] **2.2** `grok/trust.rs` — Decision 5
- [x] **2.3** `setup_workspace_hooks` writes the Claude-compat recorder hook under the worktree `.claude/` directory. Idempotent
- [x] **2.4** `get_ready_signal`, `post_sentinel_delay_ms`, `list_models` per the API contract. `list_models` times out at 10s and kills the child

**Verify phase 2:**
- [x] **2.T1** Unit — launch argv contains `--no-auto-update` and `--system-prompt-file` (not inline `--rules`), and contains neither `-p` nor `--single` nor the task string
- [x] **2.T2** Unit — `get_restore_command` is `None` when `agent_chat_id` is empty, and ends with `-r` plus that id when set
- [x] **2.T3** Unit — `grok_trust`: second call keeps the first folder's `trusted = true` entry
- [x] **2.T4** Unit — `compose_launch_prompt` sets `post_launch_submit` and does not put the task on `get_launch_command`

### Phase 3 — Rich Chat ACP

- [x] **3.1** `grok/acp.rs` `run_turn` builds `RunTurnAcpParams` with `provider: NormalizedEventProvider::Grok` and Decision 3's spec (`acp_run_turn.rs:52`, Research § `acp_connection.rs:87-90`)
- [x] **3.2** `first_turn_session_init` copies the ACP id into `agent_chat_id` — Decision 2
- [x] **3.3** `acp_meta`, `acp_initial_config_option`, `acp_session_config_options`, `split_effort` — Decision 3
- [x] **3.4** `acp_session_id_is_native() -> true`. Reuse the shared ACP connection. No grok-specific preflight — `ensure_binary_on_path` already names `binary_name()` (`registry.rs:52-61`)

**Verify phase 3:**
- [x] **3.T1** Unit — `build_spec` args equal `["agent", "--always-approve", "stdio"]` and `command == "grok"`
- [x] **3.T2** Unit — `split_effort("grok-4.6[effort=high]")` is `("grok-4.6", Some("high"))`; `split_effort("grok-4.6")` is `("grok-4.6", None)`
- [ ] **3.T3** Integration — with `VST_GROK_LIVE=1`, one prompt persists at least one assistant row. Without the env var the test is ignored. `cargo test -p vst-agents grok_live_turn -- --ignored` only when the env var is set

### Phase 4 — Enrich and subagents

- [ ] **4.1** Add `rust/vst-agents/tests/fixtures/grok/` with one ACP `session/update` tool row and, if captured, one subagent notification — TUI import fixture only; no ACP tool/subagent fixture yet
- [x] **4.2** `grok/acp_enrich.rs` maps that tool row onto `NormalizedEventKind::ToolUse` / `ToolResult`
- [x] **4.3** `grok/subagents.rs` parses only the fixture's `method`. No fixture → `task_observations` stays the default empty vec
- [x] **4.4** Identity spike — `grok_identity_spike.rs` (Research, local-only; not in git)

**Verify phase 4:**
- [ ] **4.T1** Unit — fixture tool row normalizes to `tool_use` with the fixture's tool name
- [ ] **4.T2** Unit — fixture subagent notification yields one observation; a deleted fixture yields an empty vec
- [x] **4.T3** Manual — tray row appears only when 4.1 captured a real notification (none — tray hidden)

### Phase 5 — History import

- [x] **5.1** `grok/import.rs` implements `NativeHistoryImporter` per Decision 6. `native_history_importer()` returns it
- [x] **5.2** Line watermark and `current_cursor`
- [x] **5.3** Fixture: a real TUI `updates.jsonl` plus `summary.json` under `tests/fixtures/grok/`
- [x] **5.4** Do not add a second toggle path. json→tty calls `current_cursor`; tty→json calls `import`
- [x] **5.5** Run one json session, toggle to tmux, send one TUI message, toggle back. Write the result under Risks row 2: file present or absent

**Verify phase 5:**
- [ ] **5.T1** Unit — fixture yields one user turn and one assistant turn (verified). The importer does not yet handle `rewind_marker` or test truncation after `target_prompt_index`.
- [x] **5.T2** Unit — importing twice with the returned watermark yields zero new events
- [x] **5.T3** Unit — the fixture test verifies the decimal line count. The missing-file branch returns `None` and has no dedicated test.
- [x] **5.T4** Integration — `cargo test -p vst-agents --test grok_import`

### Phase 6 — UI, doctor, docs

- [x] **6.1** `cliNames.ts:3` — `grok: "Grok Build"`. `ModeIcon.tsx:15` — `grok.svg` in `ICONS`
- [x] **6.2** Doctor arm `"grok"` — Decision 8. No auth-file read
- [x] **6.3** `starter_bundle()` returns one entry named `Grok Build` with icon `grok` and an empty model
- [x] **6.4** `docs/PLUGINS.md:36` add a `grok/` row. `docs/RICH-CHAT-ACP.md` identity table: grok is `identical`, resume `-r <id>`
- [ ] **6.5** `dev.Dockerfile` (repo root, not `scripts/`) — pin a Linux `grok` the same way omp is pinned (`dev.Dockerfile:157`): version, sha256, symlink to `/usr/local/bin/grok`. Record the download URL in the Dockerfile comment. Skip the pin if no checksummed Linux build is published, and say so in the PR — **deferred**: dev sandbox uses host `grok` bind-mount (`VST_SANDBOX_EXTRA_MOUNTS`)

**Verify phase 6:**
- [x] **6.T1** Unit — `cliDisplayName("grok") == "Grok Build"`. `web-ui` test that renders `ModeIcon` with `iconKey="grok"` does not show `◈`
- [x] **6.T2** Doctor verification — inspected the explicit Grok name mapping and ran `cargo test -p vst-daemon --features embed-ui doctor` (17 passed).
- [x] **6.T3** Regression — `cargo check -p vst-daemon --features embed-ui` and Web UI `tsc --noEmit` passed.

### Phase 7 — Manual E2E

- [x] **7.1** Rich Chat: start the mode, send a message, see a tool row
- [x] **7.2** Toggle to Terminal: TUI shows, task is not on the process argv, one terminal turn, toggle back, history visible or Risks row 2 filled in
- [x] **7.3** Reload the daemon: the same conversation resumes with `session/load` and with `-r`
- [x] **7.4** Subagent tray, or an explicit "no fixture" note on the PR — no subagent fixture captured; tray stays hidden (R6)
- [x] **7.5** PR test plan lists `grok version`, OS, and the commit

**Verify phase 7:**
- [x] **7.T1** The five boxes above are checked on the PR before merge

---

## Verification checkpoint

- The release build ran on a Linux test host; the restarted daemon served the expected embedded Web UI asset. Grok CLI version was 2.0.13.
- 19 Grok Rust tests passed across the plugin, registry and TUI history importer. Both TUI history fixtures are required for these tests.
- 19 targeted Web UI tests passed and `tsc --noEmit` exited successfully. The full Web UI lint run reported 128 errors and one warning.
- Open coverage includes the automated live ACP turn, captured ACP tool and subagent notifications, and rewind-aware history import. The live-turn test described under 3.T3 is absent. The subagent tray remains hidden until a real notification is available.

---

## Review checkpoint

The daemon checks passed. The full Web UI lint run reported zero diagnostics on lines changed by the Grok PR. Source review found three items to resolve before closing the feature:

1. **Vendor configuration.** Decision 5 conflicts with the repository's vendor configuration rule. Grok launch paths write `trusted_folders.toml` directly. Bring the launch flow into line with the repository rule.
2. **History discovery.** `find_updates_recursive` follows directory symlinks, so its scan can leave the Grok sessions directory or recurse through a loop. A failed candidate should allow discovery to continue to a valid in-root session.
3. **Rewound history.** The importer ignores `rewind_marker` and can import superseded turns. Cover a rewind and replacement turn using the actual event shape, including incremental import from an existing watermark.

The automated live turn and captured ACP tool and subagent coverage are still open. The default Opus reviewer was unavailable in this session, so this checkpoint records a direct source review.

---

## Files & Phase Impact

| File | Status | Phase | Description / Contract Change |
|------|--------|-------|-------------------------------|
| `rust/vst-types/src/domain.rs` | **Modified** | 1.1 | Contract: `CliId::Grok`, `as_str() -> "grok"`, `FromStr` accepts `"grok"` · Owns: nothing |
| `web-ui/src/api/types.ts` | **Modified** | 1.1 | Contract: `NormalizedEventProvider` includes `"grok"` |
| `rust/vst-agents/src/lib.rs` | **Modified** | 1.2 | `pub mod grok` |
| `rust/vst-agents/src/grok/mod.rs` | **New** | 1.2 | Contract: `create_grok_plugin() -> GrokPlugin` · Owns: nothing |
| `rust/vst-agents/src/registry.rs` | **Modified** | 1.3 | Contract: `SUPPORTED_CLIS` includes `CliId::Grok`; `resolve_plugin` returns `GrokPlugin` |
| `rust/vst-agents/src/json_agent_chat.rs` | **Modified** | 1.3 | Contract: `cli_id_to_provider(Grok) -> Grok` and the reverse |
| `rust/vst-routes/src/sessions.rs` | **Modified** | 1.3 | Contract: `provider_to_cli(Grok) -> CliId::Grok` |
| `rust/vst-daemon/src/doctor.rs` | **Modified** | 1.3 | Contract: arm `"grok"` so the check name is `plugin-grok` |
| `rust/vst-daemon/src/server.rs` | **Modified** | 1.3 | Contract: `?cli=grok` selects `CliId::Grok`, not Claude |
| `rust/vst-agents/src/grok/terminal.rs` | **New** | 2.1 | Contract: Decision 4 argv · Owns: nothing |
| `rust/vst-agents/src/grok/trust.rs` | **New** | 2.2 | Contract: `ensure_trusted(home, cwd)` · Owns: process-local mutex around the toml write |
| `rust/vst-agents/src/grok/acp.rs` | **New** | 3.1 | Contract: `run_turn` → `run_turn_acp` with Decision 3 spec · Owns: nothing |
| `rust/vst-agents/src/grok/acp_enrich.rs` | **New** | 4.2 | Contract: fixture tool row → `NormalizedEvent` · Owns: nothing |
| `rust/vst-agents/src/grok/subagents.rs` | **New** | 4.3 | Contract: fixture method → `Vec<TaskObservation>`, else empty · Owns: nothing |
| `rust/vst-agents/src/grok/import.rs` | **New** | 5.1 | Contract: `NativeHistoryImporter::import` / `current_cursor` per Decision 6 · Owns: nothing |
| `rust/vst-agents/examples/grok_identity_spike.rs` | **Unchanged** | 4.4 | Spike already records the argv and the identical-id result |
| `rust/vst-agents/tests/restore_contract.rs` | **Unchanged** | 1.T2 | Picks up Grok via `SUPPORTED_CLIS` |
| `rust/vst-agents/tests/grok_trust.rs` | **New** | 2.T3 | Two-folder trust file does not drop the first entry |
| `rust/vst-agents/tests/grok_import.rs` | **New** | 5.T4 | Fixture turns, rewind, watermark |
| `rust/vst-agents/tests/fixtures/grok/` | **New** | 4.1 | ACP tool fixture, optional subagent fixture, TUI jsonl |
| `web-ui/src/lib/cliNames.ts` | **Modified** | 6.1 | Contract: `cliDisplayName("grok") -> "Grok Build"` |
| `web-ui/src/components/agent/ModeIcon.tsx` | **Modified** | 6.1 | `ICONS.grok` from `grok.svg` |
| `web-ui/src/assets/mode-icons/grok.svg` | **New** | 6.1 | Glyph asset |
| `web-ui/src/components/layout/TerminalAttachmentUpload.tsx` | **Unchanged** | 6 | Decision 9 — set stays `claude` and `codex` |
| `docs/PLUGINS.md` | **Modified** | 6.4 | Add the grok module row |
| `docs/RICH-CHAT-ACP.md` | **Modified** | 6.4 | Identity table row: identical, resume `-r` |
| `dev.Dockerfile` | **Modified** | 6.5 | Pin Linux `grok` or document why the pin is skipped |
