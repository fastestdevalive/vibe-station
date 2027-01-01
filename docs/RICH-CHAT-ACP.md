# Rich Chat over ACP

[Agent / Coding Guidelines](../AGENTS.md)

How Rich Chat (the `json` channel in code) drives every coding-agent CLI
through the **Agent Client Protocol (ACP)** — a JSON-RPC 2.0 wire format over
stdio. Condensed from the former `ACP-TRANSPORT-OVERVIEW`, `JSON-CHAT-ARCHITECTURE`,
`AGENT-CONTEXT`, `CLI-SUPPORT` and `AGENT-CHAT-ID-CAPTURE` docs. Implementation
lives in `rust/vst-agents` (plugins, `acp_connection.rs`, `json_agent_session/`).

> The daemon implements the ACP client **once**. Per-CLI code is limited to
> launch argv/env, an `enrich()` event hook, and chat-id handling. Nothing in
> shared code branches on which CLI is running (see [Agent plugins](PLUGINS.md)).

## 1. Architecture

```mermaid
flowchart TB
  WEBUI["Web UI<br/>ChatPane · TerminalPane · ChannelToggleButton"]
  ROUTES["Daemon routes<br/>POST /sessions · POST /sessions/:id/chat · PATCH /sessions/:id/channel"]
  WEBUI --> ROUTES

  subgraph Daemon["Daemon (shared, CLI-agnostic)"]
    JAS["JsonAgentSession<br/>FIFO turn queue · owns 1 AcpConnection"]
    ACM["AcpConnection<br/>the ONE ACP JSON-RPC client"]
    NORM["normalize<br/>session/update → NormalizedEvent"]
    ATM["AcpTerminalManager<br/>serves terminal/* (background work)"]
    STORE[("SQLite transcript store")]
  end

  subgraph Plugins["AgentPlugin (per CLI, thin)"]
    P["launch argv + env · enrich() · chat-id hooks"]
  end

  ROUTES --> JAS
  JAS -->|"session/prompt"| ACM
  ACM -->|"session/update stream"| NORM --> JAS
  JAS --> STORE
  P -. spawn spec .-> ACM
  ACM -.->|"terminal/*"| ATM

  ACM <-->|"stdio JSON-RPC"| NATIVE["CLI speaks ACP natively"]
  ACM <-->|"stdio JSON-RPC"| ADAPTER["adapter process<br/>(ACP ↔ CLI's own mechanism)"]
  ADAPTER --> WRAPPED["wrapped CLI binary"]

  STORE -.->|"WS broadcast + replay"| WEBUI
```

| Layer | Owns | Shared / per-CLI |
|---|---|---|
| `JsonAgentSession` | FIFO turn queue, transcript persistence, first-turn bookkeeping | Shared |
| `AcpConnection` | Process spawn/liveness, `initialize`, `session/new`/`load`/`prompt`/`cancel`, idle-TTL disposal | Shared |
| `normalize` | Base `session/update → NormalizedEvent` mapping | Shared + per-plugin `enrich()` |
| `AcpTerminalManager` | Host-managed child processes for ACP `terminal/*`, so background work (e.g. a dev server) outlives the turn | Shared |
| Plugin file | Launch command/args/env, `enrich()`, chat-id capture | Per-CLI |
| Transcript store | Everything both channels write; pagination, fork-supersede, `tool_result` size cap | Shared |

## 2. Connection lifecycle — one process per session, not per turn

A turn ends when the `session/prompt` call **resolves**, not when a process
exits. Stop sends `session/cancel` over the same connection, so the connection
and any background terminal survive. Stop also kills each host terminal the
agent is still waiting on (`terminal/wait_for_exit` in flight), because an
agent may end its turn without sending `terminal/kill` (grok 1.0.112 does):
the turn's foreground command stops, as Ctrl-C would stop it in the agent's
own TUI, and a background terminal keeps running. Background means nothing
waits on it, or the agent announced it as such: grok 1.0.112 keeps a
`wait_for_exit` pending on its background commands too and sends
`_x.ai/task_backgrounded`, which the plugin reads (`acp_backgrounded_terminal`).
For a command started in the background its `task_id` is the terminal id. For
a foreground command still running after `block_until_ms` (30 s by default) it
is the tool-call id, so the terminal is found by `command` and `cwd`: the only
live terminal whose `terminal/create` ran that command. If two terminals run
the same command, neither is spared, so a foreground command never outlives
Stop. The idle-timeout cancel does the same.

```mermaid
stateDiagram-v2
    [*] --> NoConnection: session created, no turn yet
    NoConnection --> Connecting: first turn — spawn + initialize
    Connecting --> Idle: session established
    Idle --> Prompting: user message (session/prompt)
    Prompting --> Idle: turn ends — connection survives
    Idle --> Idle: background terminal keeps running
    Idle --> Disposed: idle timeout AND zero live background terminals
    Idle --> Disposed: teardown (delete / done / channel toggle / shutdown)
    Disposed --> [*]
```

### 2.1 Idle reaping and dormant sessions

A session's `messages.db` is open only while leased (a running turn, or one read
or write call; `store_lease.rs`), so a chat at rest holds no file descriptors.
Opens share a soft global cap of 32 (`vst-store` `store_budget.rs`): an open past
it waits up to 250 ms for a slot, then proceeds with a rate-limited warning.

The agent child is reaped after 2 h idle (`idle_reaper.rs`, swept every 10 min;
`VST_AGENT_IDLE_REAP_SECS` overrides, `0` disables). Idle means no running,
queued or held turn, no open background window, no tracked task (including a
task whose hold lapsed), no pending scheduled message and no attached chat
listener; an agent whose `initialize` did not advertise `loadSession` is never
reaped (respawning it would start a fresh conversation). Reaping writes no
lifecycle. A reaped ("dormant") session stays registered; opening it spawns
nothing and holds no store past the open, and the next send (or a due scheduled
message) respawns the child, which `session/load`s the stored id exactly like a
daemon-restart resume.

## 3. Two channels, one session

A session is on exactly one channel: `tmux`/`pty` (live TTY process) or `json`
(Rich Chat). Both are persistent-process models. The toggle is idle-gated and
preserves the conversation.

```mermaid
sequenceDiagram
    participant UI as Web UI
    participant D as Daemon
    participant T as Terminal (tmux)
    participant J as JsonAgentSession / AcpConnection

    Note over UI,J: json → terminal
    UI->>D: PATCH /channel {tmux}
    D->>J: idle-gate check, dispose AcpConnection
    D->>T: spawn with getRestoreCommand (resume NATIVE agentChatId)
    D->>D: captureChatId (self-heal only, if unset)

    Note over UI,J: terminal → json
    UI->>D: PATCH /channel {json}
    D->>T: kill session (not a graceful CLI exit)
    D->>D: refresh_chat_id_on_toggle (agy only, unconditional overwrite)
    D->>J: create session from agentChatId
    J->>J: backfill via native-history importer (claude/opencode/codex/omp/grok/agy)
```

### 3.1 History across the toggle (native import)

On terminal → json the daemon imports native-transcript turns Rich Chat does
not have yet (claude/opencode/codex/omp/grok/agy importers; cursor has none;
grok's rewind-aware rules are in §5). Rules:

- User text is the first text block that is not the vst system-prompt marker
  (`# vibe-station Agent Skill`) — claude appends the system prompt as a 2nd
  block of the first prompt.
- Harness-injected autonomous user lines (`turnOrigin` task_notification /
  scheduled, `origin.kind: task-notification`) start their own turn group (with
  a status row); compaction summaries are skipped.
- Skip rule (the import is idempotent and safe to re-run). A group containing
  tool use is skipped iff its turn id or any of its tool-use ids already exists.
  A tool-less group is skipped iff its turn id exists or its content fingerprint
  (`u:` + user text, or `a:` + concatenated assistant text for user-less
  autonomous groups) matches an existing turn; turns with a cancelled/silent
  user row never contribute a fingerprint, so a re-typed prompt is imported.
  Identical text-only groups therefore dedupe.
- Known limitation: live out-of-band bursts split on a 30 s gap while the importer
  splits per autonomous native line, so two wake-ups within 30 s can import a
  duplicate text-only group.

### 3.2 Out-of-turn updates

Claude Code can keep working after a prompt resolves (task-notification and
scheduled wake-ups). Those `session/update`s arrive with no prompt in flight; the
connection routes them to an out-of-band sink (attached only after
`session/load`, so the adapter's history replay is not persisted again). They are
persisted under synthetic `notif-*` turns (a status row opens each burst) and
broadcast like normal events. Usage and command-list updates only touch session
meta. Lifecycle state is deliberately **not** changed by these updates.

### 3.3 Replay on open / reconnect

Replay is bounded by `B` = 300 KB of payload, not by turns or rows
([API contract, transcript paging](API-CONTRACT.md#transcript-paging)).

- `chat:open` with `sinceSeq` returns a delta of the rows after the cursor, with
  no row cap. A delta that does not fit in `B` is answered with the normal tail
  frame instead.
- **Gap rule (client):** if the tail's `oldestSeq` is newer than the newest seq
  the client held, it replaces its window with the tail, keeping any rows it
  holds that are newer than the tail's last row. On WS reconnect the client
  re-arms gap detection from its last seen seq.
- Pages start and end anywhere, including inside a turn. Never assume a page
  starts at a `user` row, or that a `tool_result`'s `tool_use` is loaded.

### 3.4 History across start-fresh / switch

`POST /api/sessions/:id/reset` archives the old session and spawns a
replacement. `carryOver` decides what history survives:

| `carryOver` | What the daemon does | Break card |
|---|---|---|
| `none` (Start fresh default) | No rows copied, no `session_break` row. The replacement starts empty ("View previous session" in the empty state). | none |
| `summary` (Switch default) | The old agent writes a summary first, or the caller supplies it as `handoffText`; rows are copied plus a `session_break` marker. | "Fresh start" / "Switched to <mode>", summary behind "Show summary" |
| `transcript` | Instant Markdown export of the old chat; rows are copied plus a marker whose `text` is the read-the-file instruction. | same card, instruction behind "Show instruction" |

- **Wire precedence**: `carryOver` if present; else `handoffText` ⇒ summary;
  else `handoff: true` ⇒ summary; else none. `handoff`/`handoffText` stay
  accepted for older clients.
- **Copied kinds** (single list): `user`, `thinking`, `text`, `tool_use`,
  `tool_result`, `result`, `error`, `status`, `message_generated`,
  `session_break`. `usage`/`model`/`agentChatId`/`logSeq` are cleared and
  `session_id` is re-stamped to the new session. **Dropped**: `session_init`,
  `usage`, `mode_update`, `commands_update` (the last two are captured by the
  mode at spawn, not by an imported row).
- **Marker**: a `session_break` row records `breakKind: "reset" | "switch"`,
  `fromProvider`/`toProvider` (CLI strings, for the pill icons),
  `fromMode`/`toMode` (mode display names) and `carryOver`. `switch` iff the
  MODE id differs — not merely the CLI, so opus-planner → sonnet-implementer
  on the same CLI is a switch. `text` is the summary or the transcript
  instruction (absent for `none`).
- **Stop-first**: when the agent is mid-turn the reset stops it through the
  same path as the Stop button (Rich Chat keeps the ACP connection, queued
  turns are withdrawn into holds), then waits ≤ 10 s for idle. A terminal
  agent is interrupted with `AgentPlugin::interrupt_keys` (default
  `Escape`) only while `Working`, then polled. `whenBusy: "wait"` (opt-in)
  skips the stop and waits for the turn *and its queue* to drain instead;
  `queued: "carry" | "drop"` decides whether the messages this reset withdrew
  are handed to the replacement. A `busy_timeout` 409 restores exactly the
  turns this reset moved; turns the user was already editing stay held.
- **Cancel with a point of no return**: `POST /api/sessions/:id/reset/cancel`
  answers `{ ok, cancelled }`; `false` once the reset has committed (after the
  summary/export succeeded, before the old runtime is released). Cancelling
  earlier restores the withdrawn turns, removes the not-yet-used replacement
  data dir (including a written `previous-chat.md`) and leaves the old session
  untouched (its turn may already be stopped). The 409 codes are
  `reset_cancelled`, `handoff_failed`, `busy_timeout` and `reset_in_progress`.
- **One timeout**: `HANDOFF_TIMEOUT` (`vst-lifecycle/src/handoff.rs`) is 120 s
  for both channels.
- **Transcript export**: `vst-agents/src/transcript_export.rs` writes
  `<new session data dir>/previous-chat.md` (created before the old runtime is
  released, so the file lives in the replacement's dir and is removed with the
  session). Owner-only `0o600` on unix. Compact Markdown: no thinking blocks,
  tool results trimmed to 800 chars with `[trimmed N chars]`, and an
  `## Index` of turns with line numbers. The replacement's first message is
  the instruction to read the last 3 turns in full, use the index for earlier
  parts, not act on anything, and reply with a three-line recap.
- **First-turn flag**: the agent's `first_turn_done = count_since_last_break() >
  0` — counted from rows *after* the last `session_break`, so a carried
  transcript never suppresses the system prompt / `session_init` for the new
  agent.
- **No hidden token cost**: `session_output` (vst agent output / replay) cuts
  at the last `session_break`, so an outside observer of a restarted agent sees
  only the new conversation. The carried rows exist for chat replay only.
- **Best-effort**: a copy failure logs and the reset proceeds (losing history
  is the status quo; aborting a reset is worse).
- **Terminal**: the summary path is interrupt-and-poll; `transcript` exports
  the tmux scrollback (`capture_pane`, 10 000 lines) and is labelled as a
  rough export, not a structured transcript. A non-tmux (direct pty) terminal
  answers 400 for `transcript`. The chain is also surfaced via the persisted
  `supersededBy` + `handoffSummary` fields in "Previous sessions".
- **Fork and Revert** ([flow](FORK-AND-REVERT.md)): the harness copies its chat up
  to a past turn ([calls](PLUGINS.md#fork-and-revert)). `chat_origin` in
  `messages.db` says how the copy is continued, until a turn reaches `result`:
  - **Must-load** (native fork): a failed `session/load` fails the turn. Without
    it a failed load starts an empty chat.
  - **Transcript route** (no native copy): both chat ids are empty, the chat
    counts as new (system prompt sent again), and the next message ends with a
    note naming a Markdown export of the earlier conversation.

## 4. Context delivery at spawn

Three layers compose the system prompt: **L1** base `vst` instructions
(`agent-system-prompt.md`), **L2** project/worktree context (names, paths,
branch, base branch, sibling sessions, mode), **L3** project-level rules
(`<project>/AGENTS.md` or `.vibe-station/rules.md`).

| Env var injected on every spawn | Value |
|---|---|
| `VST_SESSION` | session id |
| `VST_WORKTREE` | worktree id (worktree sessions only) |
| `VST_PROJECT` | project id |
| `VST_DATA_DIR` | `~/.vibe-station/projects/<project-id>` |
| `VST_DAEMON_URL` | `http://127.0.0.1:<port>` |

Agents use these to call `vst agent send`, `vst agent output`, etc.

## 5. Two session identities

A session that has run a Rich Chat turn carries **two** ids:

| Field | Layer | Minted by | Understood by |
|---|---|---|---|
| `acpSessionId` | Protocol | ACP `session/new` | `session/load` / `session/prompt` on the same ACP connection only |
| `agentChatId` | CLI | the CLI (hook, pre-mint, log, or adapter store) | the CLI's own `--resume`/`--session`/`--conversation` flag and native transcript store |

**Invariant:** `agentChatId` is always the *native* id, never the ACP one.
Whether the two coincide is a per-CLI fact (established by a live spike), and
each plugin declares it only by which optional methods it implements:

| CLI | Strategy | ACP id == native id? | `capture_native_chat_id` | `supports_json_to_terminal_resume` | json→tty toggle |
|---|---|---|---|---|---|
| claude | `identical` | Yes | not implemented | `true` (default) | Resumes correctly |
| opencode | `identical` | Yes | not implemented | `true` (default) | Resumes correctly |
| agy | `identical` | Yes — the ACP `sessionId` is agy's conversation id (native `agy acp` reports it verbatim; `session/load` of an id agy does not own fails with `-32002`, and the daemon falls back to a fresh session with a visible notice). Conversations created by the retired headless adapter are hidden from `agy acp` (`session/list` omits them and `session/load` says not found), so a pre-migration Rich Chat session resumes as a fresh agent session once | not implemented | `true` (default) | Resumes correctly (`agy --conversation <id> --log-file <p>`) |
| cursor | `unavailable` | No, and no bridge exists (`cursor-agent acp` stores sessions in `~/.cursor/acp-sessions/<id>/store.db`, separate from what `--resume` reads) | returns an already-stored id only (never a cwd-keyed "newest chat" guess) | **`false`** (`cursor.rs`) | Starts a **fresh** terminal conversation (no crash, no bogus `--resume`); UI warns beforehand via `GET /supported-clis`. Rich Chat transcript is unaffected (lives in SQLite) |
| codex | `bridged` | No — but `codex-acp`'s `session/new` sets `sessionId` directly to codex's native `thread_id`, so the native id is trivially recoverable with no separate lookup | `capture_native_chat_id` (trivial: adopts ACP session id verbatim) | `true` (default) | Resumes correctly via `codex resume <id>` |
| pi | no ACP / no json channel | N/A — no ACP layer exists for pi | not implemented | `true` (default, but meaningless — json channel is never offered for pi) | N/A — terminal only |
| omp | `identical` | Yes | not implemented | `true` (default) | Resumes correctly via `omp --resume <id>` |
| grok | `identical` | Yes (`acp_session_id_is_native`) | not implemented | `true` (default) | Resumes correctly via `grok -r <id>`. A Terminal start passes `--session-id <id>`, an id derived from the vst session id, so an uncaptured session still resumes its own conversation once grok has written it |

> **History import for omp:** omp's terminal turns are imported into Rich Chat
> after a tty→json toggle (`historyImported: true`) by reading its session
> `.jsonl` directly — an active-branch walk (leaf → root via `parentId`) — with
> the watermark sealed on json→tty so ACP-written turns are never re-imported.
> Implemented via `AgentPlugin::native_history_importer()`; see
> `rust/vst-agents/src/omp_import.rs` and the "History import" section of
> `docs/PLUGINS.md`.

> **History import for grok** (`rust/vst-agents/src/grok/import.rs`): grok
> 1.0.112 keeps each session as an `updates.jsonl` event log under
> `~/.grok/sessions/<cwd>/<id>/`, read directly; that is the path seen live.
> The importer also reads a session from grok's SQLite store
> (`~/.grok/agent-host/sessions/<id>/session.sqlite`) through `grok export <id>`
> (markdown; bounded run, never the database directly), for grok builds that
> have that store. 1.0.112 has no `agent-host` folder, so this path is covered
> by captured export fixtures only, not live runs. Rewind can rewrite earlier turns, so the watermark is not a
> line or entry id but a JSON cursor holding a digest of every native turn
> (whitespace-insensitive) and the transcript turn it was imported as.
> `read_history` compares the native turns with that cursor: the unchanged
> prefix is skipped, turns after a change are imported, and the imported turns
> they replace are returned as `superseded_turn_ids` and superseded in the same
> store transaction. `seal_with_transcript` (json→tty) links each native turn
> to the Rich Chat turn with the same digest; when grok's history cannot be read
> at seal time, the live turns are kept as `pending` digests so the next import
> recognises them instead of importing them twice. Legacy turns keep their
> tool calls: grok logs them as ACP `tool_call` / `tool_call_update` session
> updates, mapped by the live `normalize_session_update` in log order. The
> digest covers text only. `grok export` markdown names tools but has no ids or
> results, so turns read that way import as text only.

Per-CLI native-id resolvers live in `rust/vst-agents/src/native_chat_id.rs`; opencode's
absence there is meaningful (its id never needs out-of-band discovery).

## 6. How the native id is first learned (terminal start)

```mermaid
flowchart LR
  subgraph cursor["cursor — daemon decides"]
    C1["provideChatId:<br/>cursor-agent create-chat<br/>BEFORE spawn"] --> C2["launch with --resume id"]
  end
  subgraph claude["claude — CLI reports"]
    L1["SessionStart hook writes<br/>.vibe-station/agent-chat-ids/&lt;session&gt;"] --> L2["captureChatId:<br/>single read, then delete"]
  end
  subgraph opencode["opencode — CLI reports"]
    O1["v2 plugin event stream<br/>type === session.created<br/>writes same token file"] --> O2["captureChatId:<br/>token file, else launch marker in opencode.db<br/>poll 30s / 500ms"]
  end
  subgraph agy["agy — daemon infers"]
    A1["launch with per-session<br/>--log-file"] --> A2["captureChatId: poll log for<br/>'Streaming/Created conversation id'"]
    A2 --> A3["refreshChatIdOnToggle<br/>(tty→json, overwrites)"]
  end
```

| CLI | Pre-mint | Terminal-start capture | Toggle self-heal (tty→json) | Resume/restore self-heal (→tty) |
|---|---|---|---|---|
| claude | No | `SessionStart` hook → session-scoped file, single read | Not needed | `capture_chat_id`, only if unset |
| cursor | **Yes** (`create-chat`) | N/A — known before spawn | Not needed | Not needed |
| opencode | No | plugin `session.created` event → session-scoped file; else the chat in `opencode.db` whose first user message carries this session's `VSTPRMT` marker (none chosen if several chats with content match); polled. A relaunch with no stored id resumes that chat instead of starting a new one | Not needed | `capture_chat_id`, only if unset |
| agy | No | none (no hook exists); polls per-session `--log-file` | **`refresh_chat_id_on_toggle`**, unconditional overwrite, single read | `capture_chat_id`, only if unset |
| codex | No | `SessionStart` hook (`.codex/vibe-recorder.sh`) writes the thread id to `.vibe-station/agent-chat-ids/<sessionId>`; `capture_chat_id` / `get_restore_command` read it (per session, so two agents in one worktree never share a thread) | Not needed (ACP session id IS the native thread_id) | `capture_chat_id`, only if unset |
| pi | No | Pre-assigned: launched with `--session-id <vst session id>` (pi creates it if missing, resumes it otherwise); `capture_chat_id` returns that id | N/A — no Rich Chat | `capture_chat_id`, only if unset |

Rules that matter:
- Every JSON turn's `session_init.agentChatId` is adopted **only if unset** (or
  during `--fork-session`). It is not an ongoing correction mechanism.
- Token files are keyed by our own session id, so a miss is `null`, never
  someone else's id.
- For a CLI with no hook, prefer a signal written **as a side effect of the
  conversation** (live log, per-turn callback) over one flushed **on exit** —
  vibe-station force-kills terminals on teardown. agy's earlier
  `last_conversations.json` cache design failed for exactly this reason (only
  written on graceful `/quit`, and keyed by cwd with no session identity).
- Known gap: agy's "Do you trust this folder?" prompt in a brand-new worktree
  isn't bypassed by `--dangerously-skip-permissions`; capture times out to
  `null` and self-heals at toggle time.

## 7. Mid-turn steering

"Steering" = the user sends a message during a running turn and it reaches the
agent **without cancelling the turn** (via the `_session/steering` ACP
extension); otherwise the message is queued (cancel-and-resend is the ceiling).

| CLI | Steering | Notes |
|---|---|---|
| claude | **Supported, verified end-to-end** | `claude-agent-acp` ≥ 0.70.0 (the Rust port `claude-acp` mirrors 0.94.0); reports `_meta.steering.supported: true` in `initialize`. One of three plugins implementing `supports_mid_turn_steering()` (claude, codex, omp) |
| opencode | **Disabled deliberately** | Advertises steering and replies `injected`, but the text never reaches the model (silently swallowed). Re-enable only after a fixed version is verified |
| agy | Not supported | `agy acp` accepts a second `session/prompt` as steering per its changelog, but the plugin does not opt in (unverified in the daemon); the daemon queues |
| cursor | Not supported | Closed binary, no steering surface; cancelling starts a fresh conversation |
| codex | **Supported** | The `codex-acp` adapter (npm 2.2.2 and the Rust port alike) answers `_session/steering` with `injected` on a running turn and reports `_meta.steering.supported`; the plugin opts in via `supports_mid_turn_steering()` |
| omp | **Supported, verified omp 18.12.6 (injected + promptRequired)** | Model re-streams the answer so text can appear duplicated |
| pi | N/A | Terminal only — no Rich Chat channel at all |
| grok | Not supported | grok 1.0.112: `initialize` advertises no `_meta.steering`; queue-only |

**Two gates, both required:** `supportsSteering` (what the CLI *claims* in
`initialize`) **and** `plugin.supportsMidTurnSteering()` (what we *verified*,
opt-in). Advertising steering is not enough — verify end-to-end, then opt in.

```mermaid
flowchart TD
  S["JsonAgentSession.submit(input)"] --> G{"turn running · not aborted · queue empty<br/>no attachments<br/>connection alive · supportsSteering<br/>· plugin.supportsMidTurnSteering()"}
  G -->|"any fails"| Q["enqueue() → delivery: queued"]
  G -->|"all true"| ST["AcpConnection.steer()"]
  ST -->|injected| OK["delivery: steered"]
  ST -->|"promptRequired / unsupported / error / timeout"| Q
```

The first turn is steered like any other. If the first queued message could not
be steered, it is retried when the running turn's prompt is dispatched, a queued
message is cancelled or resubmitted, a new message is queued, or an approval card
closes. Messages behind it wait (FIFO), so one that is never steered holds them
until the turn ends. Never steered: turns sent with `queue: true` (Ctrl/Cmd+Enter,
`vst agent send --queue`), silent turns, daemon sends that must wait their turn
(handoff, carried history), and turns whose steer timed out.

`POST /sessions/:id/send` (`vst agent send`) steers or queues; it ignores
`enterIsSendNow` and never cancels a turn.

`delivery` is returned in the `POST /sessions/:id/chat` 202 body; the Composer
send button's `aria-label` reads "Interrupts and steers the running turn" when
`meta.canSteer` is true.

## 7b. agy native `agy acp`

agy Rich Chat spawns the user's own `agy acp` (stdio; `AGY_BIN` overrides the
binary; agy ≥ 1.6.1, the plugin's `version_floor`). There is no adapter.

- Launch: `agy acp --dangerously-skip-permissions` in Auto-approve; Ask is
  `agy --settings '{"agentMode":"","toolPermission":"strict"}' acp` (the flag
  precedes the subcommand). Ask is `Supported` with a caveat (see
  `docs/AGENT-PERMISSIONS.md`): only shell commands ask, file writes and edits
  do not, and saved allow rules still apply. Switching Ask/Auto respawns.
- Id rule: ACP `sessionId` == agy conversation id == `agentChatId` == stored
  `acpSessionId`. `session/load` restores history (replayed as chunks) and keeps
  context; it needs the same cwd the conversation was created in.
- System prompt: the vst L1 prompt rides `session/new`/`session/load`
  `_meta.antigravity.systemPrompt.append` and is stored with the conversation,
  so a resumed session keeps the prompt it was created with.
- Model: the saved agy display name (`Gemini Helium (Medium)`) or id goes through
  `session/set_config_option` `model`, which also sets `thought_level`. An unknown
  name is refused (`-32602`) and the session stays on agy's default model, with
  the usual "requested model unavailable" status. The default model is empty
  (agy's own default).
- Cancel = `session/cancel` -> `stopReason: cancelled`. One `agy acp` process
  serves the session's turns; images, audio and PDFs are accepted in prompts.
- File-edit diffs and tool kinds/titles/locations/rawInput/rawOutput are native
  (`content: [{type: "diff"}]`); there is no transcript scraping.
- Usage: `usage_update` plus per-turn `usage`.
- Generic diff-numbering convention (any ACP agent): `_meta: {"oldStart": n, "newStart": n}` (1-based, both required) on a `Diff`; the daemon (`normalize.rs`) maps it to `ToolDiff.oldStart/newStart` and passes the diff through untrimmed. Agents that send no `_meta` are unaffected.
- Not carried over from the retired adapter: the `plan` updates synthesized from
  `update_steps` (no plan tray for agy).

### Turn timeouts

Two timers guard a Rich Chat turn, both idle (silence) based and both reset by
any `session/update`:

- **Connection idle limit** (`acp_connection.rs::do_send_prompt`,
  `AcpLaunchSpec::prompt_timeout_ms`, default 60 min): rejects the
  `session/prompt` after that long with no update. On expiry the daemon now
  sends `session/cancel` and waits up to ~45 s (never longer than the limit) for the agent to answer
  before returning the (unchanged) idle-timeout error, so the agent is not left running
  an abandoned turn whose later updates would surface as out-of-band work.
  The idle-timeout `session/cancel` is now sent for every plugin; for cursor a
  cancel starts a fresh conversation, so a turn silent for the full idle window
  loses its context (previously the abandoned turn kept running out-of-band) —
  an accepted trade-off. Claude's adapter may also stop background subagents it
  was waiting on at that point.
- **Stuck-turn watchdog** (`acp_run_turn.rs`, 10 min): fires only while NO tool
  call is open; it reads the connection's open-tool set (`has_open_tools()`).
- **Open-tool cap** (`AcpLaunchSpec::open_tool_idle_timeout_ms`, default `None`):
  while at least one tool call is open, the connection idle limit is this value
  instead. Only agy opts in (12 h; its `schedule` tool can stay open for hours).
  Claude is deliberately unchanged: its adapter has known never-completing tool
  calls, so a long cap would turn them into hour-long hangs. Clamped to 7 days;
  measured on a monotonic clock, which pauses across system sleep.

The open set lives in the connection (`Shared::open_tools`), maintained by
`apply_tool_update` and cleared at turn start/end, on dispose and on
new/load session.

## 8. Context window

The meter's maximum is the window the harness applies, not the point where it
compacts. Values below were measured live on 2026-12-27.

| CLI | Window and source | Known limits |
|---|---|---|
| claude | The CLI's auto-compact window (`auto` is 400K on native-1M models, `[1m]` aliases included, and larger for some sessions), or the user's own (`/autocompact`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, settings). `usage_update.size` is the model's size, so the adapter also sends `_meta["_claude/contextWindow"]` (`null` = not known yet) for the opt-in `claudeCode.emitContextWindow`; `claude_tasks.rs` reads it. An older adapter sends none and `size` is shown | A chat saved earlier keeps its stored window until the first answer. A correction that lands after the turn updates the live meter only. `autoWindow`/`autoWindowAhead` are undocumented CLI fields. If the CLI never answers `get_context_usage`, the meter shows a token count with no maximum. A stored row that names no model (a turn on the account default) keeps its window across a model change until the next answer. API-key logins are untested |
| codex | `usage_update.size` (258400 on 0.178.0); follows `model_context_window`, not `model_auto_compact_token_limit` (a compaction point) | |
| opencode | `usage_update.size` | |
| omp | `usage_update.size`; unchanged by `thresholdTokens` / `modelThresholds` overlays | It compacts at about 85%. `modelThresholds: <tokens>` acts as a smaller window that ACP does not expose |
| agy | `usage_update.size` after `session/new`, `session/load` and every step (Gemini 1048576, Claude Sonnet 5.5 1000000) | Whether it compacts below that window is not known |
| cursor | None: `cursor-agent acp` reports no usage | No meter |
| pi | Terminal only — no ACP | No meter |

Claude model selection: `claude.rs` `acp_meta()` forwards the model verbatim on
`session/new` and sends no `betas` (current models have 1M without it; Opus /
Sonnet 4.6 users choose `[1m]`). The same `_meta` carries `extraArgs.chrome` and
`env.CLAUDE_CODE_ARTIFACT=1`, giving terminal parity for Claude-in-Chrome and
claude.ai Artifacts; the adapter honours those on `session/load` too. The adapter
ranks `ANTHROPIC_MODEL` above everything else; inherited from the user's shell
(e.g. `claude-sonnet-4-6`), it was re-asserted on `session/load`, so a `sonnet`
mode ran 4-6 at 200k. `acp_model_env()` pins the var to the session's model (left
alone when the mode has none). `_meta` is also ignored on load, so
`acp_initial_config_option()` re-pins the model with `session/set_config_option`
after every load, and a status event says so.

Update sections 5–8 when a CLI ships a new ACP version or the daemon wires a
new capability.

## 9. Plan (todo list)

Every harness's todo list becomes ONE persisted row kind, `plan` (`NormalizedEventKind::Plan`, `planEntries`), so the UI never names a harness. Wire shapes: `docs/API-CONTRACT.md` ("Plan rows", `SessionMeta.plan`). The one writer is `json_agent_session/plan.rs`; the plan text is never logged (ids and counts only).

**Producers per harness** (vendor parsing stays in each harness's own file; we do NOT advertise `clientCapabilities.plan` and do NOT enable `unstable_plan_operations`):

| Harness | Source |
|---|---|
| claude | The adapter's ACP `plan` update. `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` is set in `acp_meta` `options.env` (`claude.rs`) so SDK sessions get the todo tools (deferred: the model must `ToolSearch` first). `claude_enrich_hook` stamps `parent_tool_use_id` from `Plan.meta` (`claudeCode.parentToolUseId`). Claude re-sends identical snapshots, hence the dedupe below. |
| codex, omp | The ACP `plan` update, unchanged (omp's empty plan = clear). |
| opencode | `experimental.todo = true` in `render_config` (`opencode_config.rs`) enables `todowrite`; `AgentPlugin::plan_from_tool(&MergedToolCall)` (default `None`; `opencode_plan.rs`) reads a FINISHED `todowrite` call's `input.todos` (`cancelled` kept). `plan.rs` feeds its own `ToolCallTracker` and ingests the synthesised plan like an ACP one. |
| agy | Native `agy acp` sends no ACP `plan` updates: `update_steps` appears only as a tool card (`status` in_progress/done in `args.steps`), so the plan tray stays empty for agy. (The retired adapter synthesized `plan` from `update_steps`.) |
| cursor | **KNOWN GAP** — no capture, no plan (no `cursor/update_todos` guessing). |

**Persistence.** A plan row is persisted only when its entries (content, status, priority) differ from the last persisted plan of the same scope: top level, or one subagent (`parent_tool_use_id`, deduped per parent, bounded memo). Compare + persist + set run under one `PlanCapture` gate. Entries are capped at 200 (text 2,000 chars). An empty list is a clear and is persisted only while a plan is set.

**Projection rule.** `SessionMeta.plan` = `vst_types::plan_projection` of the newest TOP-LEVEL plan row (no `parent_tool_use_id`), used by the live session, `last_meta` and `build_meta_from_transcript` alike, so live == rebuilt. A subagent plan never becomes `meta.plan`. The rebuild stops at the newest live `session_break`, so a reset / account switch starts with no plan (the plan rows themselves stay as history).

**Clear rows.** `clear_plan()` appends an empty top-level `plan` row (no turn id) ONLY when a plan is currently set, and always resets the subagent memo. Called before a channel toggle imports native history (`sessions.rs`). No row when there was no prior plan. A Revert or Undo resets the plan from the remaining rows instead (`reset_plan`).

**Lifecycle.** A plan never touches the lifecycle axis: in-band it counts as activity like any event; out-of-band it only refreshes an already open burst / working window and never opens one (`docs/STATUS-INDICATORS.md`).

**KNOWN GAPS.** cursor (above); a plan made in Terminal is not imported into Rich Chat on a terminal -> Rich Chat toggle (the native history importers read messages, not todo state), so such a session starts with no plan until the agent writes one.

## Spawned agents tree

The tree of agents a chat started comes from the daemon's spawn records (`GET /sessions/:id/spawns`, table `spawn_records`), matched to the `vst agent create` / `vst worktree create` tool calls by `components/chat/spawnedAgents.ts` (command parsing in `spawnCommand.ts`); never from a harness event, `parentSessionId` or `Session.createdAt`.

Placement (`MessageList.tsx`, grouping in `hooks/useSpawnRows.ts`): one tree per turn that has spawn calls.

- A turn is the calls' `turnId` (a call without one: its tool run). Spawns of a harness subagent join the parent turn's tree.
- Finished turn: inside the turn's last row, below the final message, above comment replies and the action row.
- Running turn (the daemon's `meta.activeTurnId`, else the last event's turn): the list footer, before pending bubbles. A detached window uses row placement only.

Matching order (a record is used once; denied and unapproved calls take none):

1. Session ids printed by the call.
2. Ids printed by the call of worktrees it created.
3. Time window: spawned while the call ran (to the turn's end if it has no result).
4. Spawned after a successful call returned, before the next spawn call or the turn's end (backgrounded commands).
5. A 2 s look-back before the call (late tool reports). Rules 1 and 2 use the same bound.
6. `--no-parent` agents have no record: the printed lines name them, `Created session:` or the `Created worktree:` header followed by the id (the new worktree's main agent). A finished `--no-parent` worktree call that reported no output (Codex) takes the main agent of the one parentless, unrecorded worktree created while it ran (from 2 s before, at whole-second precision); none or several: no row.

A call with no match shows a status row while it is pending approval, starting, not started (denied or stopped), failed, or still loading records. A finished, successful call with no match adds no row, and a turn with no rows has no tree. An unfinished call in a wake (`notif-`) turn adds no row until its result.

## Claude / Codex adapters (Rust ports)

Rich Chat for `claude` and `codex` runs the Rust ACP adapters `claude-acp` and `codex-acp` (no bun/node).
The ports are private repos; the build ships **prebuilt** binaries (public release assets) pinned in **one** file,
`vendor/rust-acp/pins.toml` (release URL, per-target sha256, port `rev`, and `upstream` = the npm adapter level the
binary mirrors; `scripts/build-rust-acp.sh` verifies the sha256 and fails if `--version` does not report
`+upstream.<upstream>`).

- Fetch: `scripts/build-rust-acp.sh <claude|codex> [--target T | --docker]`. `--from-source` (or
  `VST_CLAUDE_ACP_REPO` / `VST_CODEX_ACP_REPO` pointing at a port checkout) builds the port instead; maintainers use
  it to cut a new prebuilt.
- Launch override: `VST_CLAUDE_ACP_BIN` / `VST_CODEX_ACP_BIN`; otherwise `claude-acp` / `codex-acp` beside the
  `vst` executable, or `rust/target/rust-acp/<name>/host/` in a dev checkout. CLI-specific logic stays in
  `claude.rs` / `codex.rs`.
- Bump: do "npm bump → diff → adopt" inside the port repo (its `UPSTREAM-BUMP.md` / `docs/UPSTREAM.md`), publish a
  new prebuilt release, then follow the bump procedure in the header of `vendor/rust-acp/pins.toml`.
  Parity drivers (maintainer tools; they need the npm reference adapter and `bun`): `scripts/parity/`.

---

## UI terminology — "Rich Chat" in the UI, `"json"` in the code

**The split is deliberate, not inconsistent.** The structured, per-turn chat channel (as opposed to a raw terminal) is:

- **In the UI:** always labeled **"Rich Chat"** (button labels, dialog titles/copy, tooltips, hint text). Where a qualifier is useful for a technical reader, add `(json based)` — e.g. `"Switch to Rich Chat"` / `"Rich Chat (json based)"` — see `web-ui/src/components/chat/ChannelToggleButton.tsx`'s `COPY` table and `web-ui/src/components/layout/TabsStrip.tsx`'s tab tooltip for the established pattern.
- **In the code:** always `"json"` — the `Channel` enum value (`daemon/src/types.ts`, `daemon/src/ws/protocol.ts`, `web-ui/src/api/types.ts`), file/identifier names (`jsonAgent.ts`, `JsonAgentSession`, `jsonAgentChat.ts`, `jsonAgentRegistry.ts`, `jsonAgentStream.ts`, `resolveJsonAgent`, etc.), route paths, WS event names, and every comment/doc describing the mechanism. `"json"` is the more literal, technically accurate name (the channel's defining trait is that the CLI is driven via structured JSON output) and renaming the code layer to chase the UI label would touch persisted session records (`channel: "json"` already exists in on-disk manifests) for no real benefit.

### What to watch for

- **Do not rename the code to `"rich-chat"` / `RichChat*`** to "match" the UI — this was considered and explicitly rejected. The UI label and the code identifier are allowed to diverge; keep them that way.
- **Do not change UI copy back to "JSON chat" / "JSON mode"** to "match" the code — same reasoning in reverse. If you're editing a component and see `"json"` in a prop/variable name right next to `"Rich Chat"` in the JSX it renders, that's correct, not a bug — leave both as they are.
- **New UI copy for this channel:** use "Rich Chat"; add `(json based)` only where the technical detail is genuinely useful to the reader (a tooltip, an advanced-settings hint), not in every occurrence.
- **New code identifiers for this channel:** use `json`/`Json`-prefixed names, consistent with the existing files above.
