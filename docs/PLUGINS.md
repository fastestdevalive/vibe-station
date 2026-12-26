# Agent plugins

[Agent / Coding Guidelines](../AGENTS.md)

> Split out of the old `HIGH-LEVEL-DESIGN.md` §4 "Plugin Architecture" as
> part of the docs consolidation (see `docs/ARCHITECTURE.md`) — plugins are
> a distinct, evergreen concept worth their own page, and the old section
> described a TypeScript interface that no longer exists (the daemon is
> Rust-only as of `7bfa386c`). This page reflects the current
> `rust/vst-agents` implementation.

## The invariant

Every behaviour that differs between `claude`, `cursor`, `opencode`, and
`agy` is a method on the `AgentPlugin` trait (`rust/vst-agents/src/plugin.rs`)
— never an `if/else` or `match` on a CLI id anywhere else in the codebase.
Calling code resolves a plugin once via
[`resolve_plugin`](../rust/vst-agents/src/registry.rs) and then calls trait
methods; it never inspects the CLI name again after that point.

```rust
// ✅ correct — resolve once, call the trait
let plugin = resolve_plugin(cli);
let launch = plugin.get_launch_command(&cfg);

// ❌ wrong — CLI-specific knowledge leaking into calling code
match cli {
    CliId::Claude => { ... }
    CliId::Opencode => { ... }
    ...
}
```

## Where the plugins live

One file per CLI in `rust/vst-agents/src/`:

| File | CLI |
|---|---|
| `claude.rs` | Claude Code |
| `cursor.rs` | Cursor |
| `opencode.rs` | OpenCode |
| `agy.rs` | agy |
| `codex.rs` | codex |
| `pi.rs` | pi |
| `omp.rs` | oh-my-pi |
| `grok/` | Grok Build (`grok`) — Rich Chat + TUI |

### Grok Build — models and reasoning effort

- **Model catalog:** `list_models()` runs `grok models` on the daemon `PATH`,
  parses bullet lines, then expands each model into its regular (bare) row
  first, followed by one Codex-style `model[effort=level]` row per effort
  grok lists for that model. `grok models` has no efforts, and ACP reports
  them only for a session's current model, so they come from grok's own
  catalog cache, `$GROK_HOME/models_cache.json` (default `~/.grok`): only
  `models.<id>.info.supports_reasoning_effort` and `reasoning_efforts[].value`
  are read (size-capped, tolerant parse, never written). A model the cache
  does not cover, or a missing or odd cache, gives the bare row only, which
  grok always accepts. The bare row keeps the regular version selectable and
  first, so pickers default to regular.
- **Stored shape:** mode default and session override use one string, e.g.
  `grok-4.6[effort=high]` (a bare `grok-4.6` means the regular version with
  the vendor default effort). Rich Chat splits it into ACP `model` +
  `reasoning_effort`. Both channels pass the model and effort as a
  process-local `GROK_CONFIG` overlay, never `--model` / `--reasoning-effort`,
  which grok saves as the user's global defaults. A user's `GROK_CONFIG_PATH`
  file overlay takes precedence: nothing is injected over it, and
  Rich Chat still applies the picked model and effort over ACP; Terminal
  sessions take them from that file. `launch_env_warning` says so (a Status row
  in Rich Chat, a `grok-config` warning in `/api/doctor` / Settings → Doctor,
  not in the CLI `vst doctor`). The user's file is never edited.
- **Validation:** `PATCH …/chat/model` accepts only an exact catalog row,
  as for every CLI; the expanded catalog already lists each valid
  `base[effort=level]` pair. With grok 1.0.112, grok-4.5 takes
  low/medium/high and grok-4.6, grok-4.7 and grok-4.7-build-fast take
  low/medium/high/xhigh.
- **Context meter:** `acp_context_probe` asks grok's `_x.ai/session/info`
  after the connection is set up and after each turn (bounded to 1 s); the
  composer shows that reading instead of usage summed from turn events.
- **Prompt:** Rich Chat passes the workspace rules as `session/new` `_meta`
  (`acp_session_meta`, read from the session's prompt file on every establish
  round) and runs `grok agent --always-approve --no-leader stdio`. grok keeps
  those rules with the session: on 1.0.112 a reloaded session (`session/load`
  after an idle reap or a daemon restart) still follows them, even when a load
  sends no `_meta`. vst sends them on load as well; grok's docs read `rules`
  on `session/new` only, so a mode context edited later may not reach a
  reloaded session. Terminal uses `--system-prompt-file`, which replaces the
  vendor prompt and keeps the full instructions out of tmux arguments.
- **Terminal start:** `grok --no-auto-update --always-approve --session-id <id>`,
  `<id>` derived from the vst session id. `--always-approve` matches Rich Chat
  and the other harnesses' Terminal; grok does not save it as a default. The
  initial task waits for grok's input box (`terminal_launch_readiness`) and
  keeps waiting while grok's folder-trust dialog is up; the dialog is never
  answered for the user. Given up after 120 s without either, with a tmux
  status-line notice. Resume is `-r <id>`.
- **Limits:** `grok usage --json`; signed out, team-managed and "run /usage
  inside grok" are separate states (`grok/limits.rs`). On 1.0.112 the
  command returned "Run /usage inside grok" at once for the signed-in account
  tested (so Limits shows no data) and starts no background service or
  lingering process. Accounts are not supported: grok runs on its System
  login.
- **History import:** see [Rich Chat over ACP](RICH-CHAT-ACP.md#5-two-session-identities).


`registry.rs` holds `SUPPORTED_CLIS` and `resolve_plugin(cli) -> Box<dyn AgentPlugin>`
— the single place that maps a `CliId` to a concrete plugin.

## The trait

Required on every plugin:

- `get_launch_command` — build the spawn command line.
- `get_environment` — extra env vars for the spawned process.
- `get_ready_signal` — either a sentinel string to watch for in pane output,
  or a fallback delay (`ReadySignal { sentinel, fallback_ms }`), so the
  daemon knows when a freshly-spawned agent is ready to receive input.
- `compose_launch_prompt` — how the system/task prompt is delivered:
  `PromptDelivery::Inline` (via CLI flags/launch config) or
  `PromptDelivery::PostLaunch` (sent to stdin after launch).

Optional, with a documented default when a plugin doesn't implement it:
restore/resume support, workspace hook setup, session info (cost, last
message time), native chat-id capture, and ACP (ACP) support for Rich Chat —
`supports_acp()` marks whether a plugin drives a persistent ACP connection
for structured, per-turn output instead of a one-shot terminal spawn per
turn.

Also optional: `extract_file_effects(&MergedToolCall) -> Vec<FileEffect>` —
maps a completed tool call to file effects (`Write`/`Delete`/`Move`) so written
files become artifacts. The default handles ACP-generic shapes (kind +
locations + diffs) and also parses a finished (completed or failed) shell
(`execute`) call's `command` through `vst-agents/src/shell_effects.rs`:
redirects, `tee`, `cp`/`mv`/`install`, `touch`, `dd of=`, `curl -o`, `wget -O`,
literal-variable paths only, never guessed; stderr redirects and
`.log`/`.pid`/`.lock` targets are ignored. Override only where a recorded
fixture proves the default wrong (`codex.rs` overrides Edit calls only and
falls back to the default for every other call, so Codex shell writes are
captured too). Anything written another way still needs `vst artifact add`.

## History import

When a session's terminal phase is toggled to Rich Chat, the daemon imports
the harness's at-rest conversation so previously-typed turns appear in Rich
Chat (`historyImported: true`); without an importer the toggle falls back to
`historyImported: false` and the UI warns. This is the preferred behaviour for
every harness — see [Current plugin methods](#current-plugin-methods).

- **Contract** (`rust/vst-agents/src/native_history_importer.rs`): a plugin
  returns a `NativeHistoryImporter` from `AgentPlugin::native_history_importer()`
  (default `None`); when present, `import_native_history()` emits normalized
  events and `current_cursor()` pins the sealed watermark (both default-safe).
  Existing models to copy: `codex_import.rs` (whole-turn rule), `claude_import.rs`,
  `opencode_import.rs`, `omp_import.rs`, `grok/import.rs` (rewind-aware).
- **Optional hooks:** `read_history()` (default: `import()` with no superseded
  turns) returns `None` when the store is unreadable (the toggle then reports
  `historyImported: false`) and may name previously imported turns that the
  harness rewrote (`superseded_turn_ids`, superseded in the import
  transaction). `seal_with_transcript()` (default `None`) seals with the recent
  Rich Chat transcript in hand instead of `current_cursor()`. Both exist for
  grok, whose Rewind rewrites earlier turns; see [Rich Chat over ACP](RICH-CHAT-ACP.md#5-two-session-identities).
  The daemon writes a watermark only if it is unchanged since it was read.
- **Entry-id watermark:** the cursor is the id of the last imported entry, not
  a line index (files can be rewritten); re-import starts after that id when it
  is still on the active path, else re-emits the whole path (store dedup is a
  best-effort backstop only).
- **Whole-turn rule:** only COMPLETE turns are emitted — the store skips an
  already-imported `turn_id` wholesale, so an in-flight turn is held back whole
  rather than losing its tail forever.
- **Seal on json→tty:** leaving Rich Chat seals the watermark at the current
  end of the file (before `release()`), so turns the agent itself wrote there
  (ACP-written entries) are never re-imported. An importer may opt in with
  `retry_failed_import_before_seal()` (opencode does): after a failed import
  the daemon retries it first and seals nothing unless it succeeds. The owed
  retry is stored in the session's `messages.db` (`native_import_retry`), so it
  survives a daemon restart and Done then resume. It also holds the spans Rich
  Chat wrote meanwhile, marked with `position_now()`;
  `read_history_skipping()` leaves them out so those turns are not duplicated.
  A span still open at a Terminal → Rich Chat import is first closed at the last
  agent-turn row (`position_of()`), so it cannot swallow terminal turns.
- **Tolerant parse + fixture:** the harness store is a vendor surface — its
  format must be parsed tolerantly (skip non-JSON lines, unknown entry/block
  types, trailing partial lines) and pinned by a real-file fixture test.
- **opencode specifics** (`opencode_import.rs`): reads the v2 layout
  (`session_v2` + `session_message`) and the older `message` + `part` one. An
  unknown layout or unreadable store returns `None` from `read_history()` and
  `current_cursor()`, so the watermark does not move. The watermark is a message
  `time_created`. Known limits: `/new` inside the OpenCode terminal is not
  followed (the session keeps resuming its earlier chat), and terminal turns
  whose import failed under a daemon that did not yet hold the seal back stay
  out of Rich Chat (OpenCode still has them).
- **omp specifics** (`omp_import.rs`): active-branch walk from the leaf entry
  via `parentId`, sealed watermark (`id` of the settled leaf), events in file
  order per the plan's mapping table.

## Adding a new CLI

1. Add the CLI to `CliId` (`rust/vst-types`).
2. Add `<cli>.rs` to `rust/vst-agents/src/` implementing `AgentPlugin`.
3. Register it in `registry.rs` (`SUPPORTED_CLIS` + `resolve_plugin`).
4. Never add a new `match cli { ... }` branch outside the plugin file and the
   registry — that's the invariant this whole design exists to protect.

## Prompt composition

Every agent spawn gets a layered prompt, composed once and handed to the
plugin via `compose_launch_prompt`:

| Layer | Content |
|---|---|
| **L1 — base** | vst's own system prompt: available `vst` CLI surface, pre-set `VST_*` env vars, git workflow rules. |
| **L2 — context** | Project name/path/default branch; current worktree branch + base branch/SHA; working folder (`dir`) when inside a subfolder; sibling sessions in the same scope; mode-specific context. |
| **L3 — rules** | Project rules from `<scope_root>/AGENTS.md` or `<scope_root>/.vibe-station/rules.md`, plus `<cwd>/AGENTS.md` when running in a subfolder, read at spawn time. The daemon first looks itself (`project_icon::detect_project_icon`, when a project is added and at startup). When a project still has neither `icon` nor `iconPlaceholder` and holds more than dotfiles, a README and a licence, top-level agents also receive a gated first-prompt paragraph asking them to set the project icon. |

Vibe chats use `build_vibe_prompt` instead of the project/worktree layers: no git rules or project-icon paragraph, and includes `VIBE.md`, capped `MEMORY.md`, and topic summaries from `~/.vibe-station/vibes/<id>/`.

## Onboarding checklist

Adding a new CLI terminal should not mean rediscovering the launch/resume bugs
documented in `docs/CLI-LAUNCH-PITFALLS.md`. When you implement `<cli>.rs`,
answer each of these against a real first launch on a clean host — not only
your own machine:

- **Where does the CLI install?** (nvm/npm global, cargo, brew, `~/.local/bin`, …)
  Does that dir survive the daemon's PATH? The daemon captures the user's
  interactive-shell PATH once at startup (`context::effective_path`, cached)
  and launches agents with `sh -c "exec <line>"` — no login shell, so a
  binary installed anywhere the user's shell sees should resolve. But verify:
  on a host where the daemon started outside a configured shell, `PATH` is the
  daemon's own — a CLI only on the user's `.bashrc` PATH won't be found.
- **Does it need a ready signal or a timeout fallback?** `get_ready_signal`
  returns a sentinel string to watch for in pane output, or a fallback delay.
  If the CLI prints nothing recognizable on launch, rely on `fallback_ms`.
- **When does it first persist a conversation?** Note the on-disk store
  (e.g. pi writes a session file header at startup, before any message).
  Existence of a file/id is **not** proof a conversation started.
- **What does resume do on an empty conversation?** `get_restore_command`
  MUST return `None` when the session has no stored id and no conversation of
  its own; SHOULD verify ≥ 1 user turn before resuming (see the contract on
  the trait). If a `--resume` on an unstarted conversation would skip the
  initial prompt, gate it the way pi/codex do.
- **Verify on a clean host:** `command -v <cli>` from a fresh non-login shell,
  then create + resume an agent end-to-end. Confirm the binary resolves, the
  first launch doesn't exit 127, and Resume re-sends the initial prompt when
  the conversation never started.

## Tracker plugins

Issue-tracker integration (GitHub/Linear/GitLab) is not implemented yet. The
plugin pattern reserves the slot for it, the same way it reserves one per AI
CLI — it isn't wired into the current `AgentPlugin` trait.

---

## Agent plugin — all CLI-specific logic lives in the plugin, nowhere else

**Current interface:** [`AgentPlugin`](../rust/vst-agents/src/plugin.rs) · Registry: [`resolve_plugin`](../rust/vst-agents/src/registry.rs)

### The invariant

Resolve the plugin once with `resolve_plugin(cli)` and call its `AgentPlugin` methods.
Keep CLI-specific behavior in the plugin. See [the boundary and Rust example](#the-invariant).

### Adding new CLI-specific behaviour

1. Document the contract on `AgentPlugin` in `plugin.rs` and give optional behavior a safe default.
2. Override the method in each plugin that needs different behavior. Call it through the resolved trait.

### Current plugin methods

| Method | Required | Purpose |
|--------|----------|---------|
| `list_models()` | yes | Return available models for this CLI |
| `get_launch_command(cfg)` | yes | Build spawn argv |
| `get_environment(cfg)` | yes | Extra env vars for the process |
| `get_ready_signal()` | yes | Sentinel string or fallback timeout |
| `compose_launch_prompt(input)` | yes | Build the shell line / post-launch input |
| `default_channel()` | yes | Default execution channel for this CLI (`json` for claude/cursor/opencode/codex/omp/grok, `tmux` for agy/pi); used when no explicit/inherited channel and no user override resolve otherwise |
| `supports_json()` | optional (default `false`) | Whether this CLI can run the JSON (Rich Chat) channel. `true` for agy (Rich Chat speaks ACP to agy's own `agy acp` server, agy ≥ 1.6.1), for omp (speaks ACP natively via `omp acp`) and for grok (`grok agent stdio`). When false, the daemon rejects `--channel=json` on session/worktree create and the tty→json toggle with a 4xx, and the web UI hides/disables the Rich Chat affordances |
| `setup_workspace_hooks(scope_root)` | optional | Write hook scripts into the scope root (`scope_root`, not subfolder `cwd`); skip `.gitignore` writes on non-git scopes |
| `provide_chat_id(args)` | optional | Pre-spawn: mint a chat ID (cursor) |
| `capture_chat_id(args)` | optional | Post-ready: capture the native chat ID |
| `get_restore_command(args)` | optional | Return resume argv or `None` for a fresh spawn |
| `supports_acp()` | optional | Indicates that `run_turn` uses a persistent ACP connection |
| `command_prefixes()` | optional (default `!` `/` `$`) | Leading characters the CLI runs as a command. An MCP app without Full control can't start a message with one, so override it for a CLI with another |
| `ask_support(channel)` | optional (default `Unsupported`) | Whether this harness can prompt the human for approval on `channel`; remains `Unsupported` until verified live against the real CLI. Sync and called from async paths: a plugin whose answer depends on the installed CLI version must probe once per process off the hot path (see `omp.rs`) and fail closed, never answer differently across a session's life |
| `permission_switch()` | optional (default `Respawn`) | How a running Rich Chat agent is switched between permission levels (`ConfigOption` or `Respawn`) |
| `ask_caveat(channel)` | optional (default `None`) | What Ask does NOT cover on `channel` when `ask_support` is `Supported` but partial (agy Rich Chat: shell commands only). Reported additively as `askCaveatJson`/`askCaveatTmux` (supported-clis) and `askCaveat` (session permissions); the UI shows it, generically and without blocking, wherever Ask is chosen |
| `permission_card_note(kind)` | optional (default `None`) | Optional extra wording shown on the approval card for `kind` |
| `capture_native_chat_id(args)` | optional | Recover the native resume ID when it needs separate handling. See [Two session identities](RICH-CHAT-ACP.md#5-two-session-identities). |
| `supports_json_to_terminal_resume()` | optional | Cursor returns `false` because its ACP history cannot resume in Terminal. The UI warns before a fresh conversation. |
| `acp_session_id_is_native()` | optional (default `false`) | Omp, agy and grok declare that the ACP ID is their native resume ID. A tty→json toggle may clear a stale ACP ID. See [reconnect precedence](agent-guide/views/rich-chat.md#chat-api--harness-connection). |
| `native_history_importer()` | optional (default `None`) | Import the harness's native history. With `None`, the toggle reports `historyImported:false` and the UI warns. |
| `acp_context_probe()` | optional (default `None`) | A vendor ACP request plus a pure parser for the session's measured context occupancy (grok: `_x.ai/session/info`). When set, the connection reads it after setup and after each turn (each read bounded to 1 s) and the composer meter shows only that reading, never usage summed from turn events |
| `acp_backgrounded_terminal()` | optional (default `None`) | Two pure functions: `read` takes the vendor notification saying a task moved to the background and returns its id, command and cwd (grok: `_x.ai/task_backgrounded`); `ran` says whether a `terminal/create` command and args ran that command (grok: `/bin/bash -lc '<command>'`). A terminal is spared when the id names it, else when it is the only live terminal that `ran` the command in that cwd. Stop and the idle-timeout cancel kill the terminals with a pending `terminal/wait_for_exit` except these. `ran` must answer `false` when unsure. Needed only by a CLI that waits on its background commands |
| `acp_session_meta(model, system_prompt_file)` | optional (default `acp_meta(model)`) | Async `_meta` for `session/new`/`session/load`, built on every establish round, including retries; grok reads the session's prompt file here |
| `launch_env_warning()` | optional (default `None`) | Why the daemon's environment keeps a session's model out of the CLI's launch env (grok: `GROK_CONFIG_PATH` set without a valid `GROK_CONFIG`; affects Terminal only, Rich Chat still sets the model over ACP). Shown as a Status row when a Rich Chat connection for a session with a model starts, and as a `<cli>-config` warning in `/api/doctor` (Settings → Doctor) for an installed CLI. Names variables only, never values |
| `acp_session_config_options(model)` | optional (default empty) | `(config_id, value)` pairs set with `session/set_config_option` after the session's model, best effort (only grok overrides it today: `reasoning_effort`, which grok resets when the model is set; codex's `mode` for Ask/Auto-approve is set through its permission-mode config, not here) |
| `acp_ext_notification_event(method, params)` | optional (default `None`) | Turns an ACP ext notification for the current session into a persisted, never-rendered `task_signal` row (claude: raw SDK `task_*` messages, opted into via `acp_meta` `emitRawSDKMessages`); vendor parsing in the harness's one task file. **Never declare `_meta.jetbrains.air` in `initialize`**: it flips the claude adapter into AIR-client mode, which rewrites every tool-call shape we normalize |
| `task_observations(ev)` | optional (default empty) | Background-task tray (`vst-tasks`): pure, tolerant `Vec<TaskObservation>` from ONE persisted `NormalizedEvent`'s stored fields only (so a transcript rebuild equals live observation). Unstable vendor parsing lives in one file per harness (claude: `claude_tasks.rs`); default empty hides the tray. Claude also supplies an enrich hook copying `_meta.claudeCode.parentToolUseId` onto `parent_tool_use_id`, returns `TurnSettled` from a `Result` row (its adapter holds a turn open until background subagents settle), and maps `task_signal` rows (see `acp_ext_notification_event`) to `Confirmed`/`Ended` — structured state that beats the OS liveness probe |
| `terminal_delivery()` | optional (default `None`) | `Some(TerminalDeliveryCaps)` once this CLI's terminal readiness probe is proven: enables Terminal scheduling / sends to a tmux agent (`settle_ms`, `multiline_ok`, `raw_lf`). `None` ⇒ "Scheduling isn't supported for this agent yet" (`rust/vst-agents/src/plugin.rs`) |
| `terminal_launch_readiness()` | optional (default `None`) | A screen classifier for the initial task of a Terminal start. When set, the task is written only once the pane reads `Ready`, waiting on (never answering) an `AwaitingApproval` dialog, given up after 120 s otherwise (`sessions.rs` `wait_for_launch_prompt`). It sees plain screen text: a direct-PTY start feeds it the output after the last clear with escape codes removed (`latest_screen_text`). The id must then not depend on `capture_chat_id` running after delivery (grok pre-assigns it) |
| `terminal_readiness(pane)` | optional (default `Unknown`) | Classify a captured `PaneSnapshot` as `Ready` / `AwaitingApproval` / `Unknown`; the delivery job pastes only after two consecutive `Ready` reads and never answers an approval dialog |
| `supports_accounts()` | optional (default `false`) | Whether this CLI can run under named accounts. `false` for agy (A8: a shadowed `HOME` would hide ssh/git from the agent), with `accounts_unsupported_reason()` explaining it to the UI |
| `account_env(acct)` | optional (default empty) | The dir env vars pointing this CLI at `acct`'s own login folder; empty for the System login (`acct.dir == None`) |
| `account_api_key_env()` | optional (default `None`) | The env var an API-key account's key is delivered through (env only — never argv, logged or serialized) |
| `account_login_command(acct)` | optional (default `None`) | argv of the vendor's own sign-in command, pasted into the login Terminal by `account_cmd::login_shell_line` |
| `account_identity_command(acct)` | optional (default `None`) | argv of the vendor's read-only "who is signed in" command (`account_cmd::run_identity`, bounded 10 s) |
| `parse_account_identity(stdout, exit_ok)` | optional (default unknown) | Pure, tolerant parse of that command's output; `signed_in: None` changes nothing (Decision 12) |
| `account_shared_entries()` | optional (default `None`) | The CLI's own dir + the entries symlinked into a new account folder (identity-bearing files are never shared) |
| `accounts_unsupported_reason()` | optional (default `None`) | Why this CLI ships without accounts, for the Settings row (agy; grok: it uses the System login) |
| `account_session_handover(args)` | optional (default `Unsupported`) | Native hand-over files (or `InPlace` / `Unsupported`) for an account switch; the planner downgrades it |
| `account_switch_support()` | optional (default `None`) | `native` / `transcript` / `none`, advertised by `GET /api/supported-clis` (UI learns it from data) |
| `get_limits_with_env(env)` | optional (default `get_limits()`) | The limits probe with the account's env applied |
| `account_limit_signal(method, params)` | optional (default `None`) | One structured chat limit signal, fed to `AccountPort::report_limit` |
| `account_link_meta()` | optional (default `""`/`"Folder"`/`None`/`false`) | Folder-field facts for the Add-account dialog: label, helper note, example, the harness's own folder (`system_dir`), `supports_api_key`, `first_run_note` (shown in the Add-account dialog once a new folder is added). `verifies_identity` is set by the daemon, not the plugin |
| `account_folder_looks_valid(names)` | optional (default `true`) | Whether a chosen folder's entry NAMES look like this harness's login folder; names only, never contents |
| `account_sign_in_hint()` | optional (default `None`) | The step-2 sentence shown in the sign-in steps (e.g. "Run the command, then use /login inside.") |
| `account_env_unset(acct)` | optional (default empty) | Env vars removed from the child (`/usr/bin/env -u`) so the account's own login wins over inherited tokens; applied on every launch path |
| `extract_file_effects(call)` | optional (default `default_acp_effects`) | Path-bearing file effects (`Write`/`Delete`/`Move`) of a finished tool call, for artifact capture; pure, no I/O, `[]` for anything else; the default also parses a finished (completed or failed) shell (`execute`) call's `command` via `vst-agents/src/shell_effects.rs` (redirects, `tee`, `cp`/`mv`/`install`, `touch`, `dd of=`, `curl -o`, `wget -O`, literal-variable paths only, never guessed; bounded: values >4096 B unresolved; stderr/`.log` ignored; `mv` -> `Move`); override only where a fixture proves the ACP-generic default wrong, and fall back to the default for non-edit calls |
| `version_floor()` | optional (default `None`) | Oldest CLI version vibe-station is verified against (`VersionFloor`); below-floor installs produce a doctor `Warn` only, nothing is blocked or withheld |
| `warm_up()` | optional (default no-op) | Start a slow one-time probe that `ask_support` reads (omp's `--version`) on a background thread and return at once. The daemon calls it for every plugin at boot (`registry::warm_up_plugins`); `ask_support` itself must never wait on a subprocess |

### Fork and Revert

Both copy the harness's chat up to a past turn ([flow](FORK-AND-REVERT.md)). All methods are optional.

| Method | Default | Purpose |
|--------|---------|---------|
| `acp_launch(ctx)` | `None` | Launch spec of the ACP agent. Turns and forks both start from it, so a fork reads the same account and config |
| `fork_support()` | `None` | `AtTurn` if the CLI can cut a chat at a past turn; otherwise the transcript route is used |
| `fork_chat(req)` | `PointNotFound` | Copy the chat into a new one and return its ids; the source is left as it is |
| `forget_recorded_chat_id(..)` | no-op | Delete the id a launch hook recorded, so it cannot win over the newly stored one (claude, codex, opencode) |
| `discard_chat(cwd, session, chat)` | no-op | A forked chat was given up (failed Revert, or Undo): make sure nothing resumes it. omp renames its file, because Terminal resumes the newest one |

- **Prompt `_meta`:** there is no plugin method. A plugin's `run_turn` fills `RunTurnAcpParams.prompt_meta`. Grok sends `{"promptId": turn_id}`, which is how its fork finds the turn later.
- `fork_chat` errors: `PointNotFound` falls back to the transcript route; `Failed` changes nothing and returns 502. Never guess a cut point.

One file per fork protocol, in `rust/vst-agents/src/chat_fork/`; only plugins call them.

| Harness | File (`rust/vst-agents/src/`) | Call |
|---------|------|------|
| claude, agy | `chat_fork/acp_air.rs` | ACP `session/fork` with `_meta.jetbrains.air.fork = {version: 1, messageId}` (no `fork` key = whole chat), on the source's connection |
| codex | `chat_fork/acp_air.rs` | The same call in a side process, gone before it returns: codex allows one writer per thread and keeps a forked thread open in the process that made it |
| grok | `chat_fork/grok.rs` | `_x.ai/rewind/points` to find the prompt index, then `_x.ai/session/fork` in a side process |
| opencode | `chat_fork/opencode.rs` | `opencode api`: `POST /api/session/<id>/fork` with `{before}` = the next user entry |
| omp | `chat_fork/omp.rs` | `omp --mode rpc`: `branch` at the next user entry (`fork` for the whole chat), then move the file into the new session's dir |
| cursor | none | `ForkSupport::None`, transcript route |

**Silent-copy traps:** a wrong `version`, a wrong Grok index and a top-level agy `messageId` all copy the **whole** chat without an error. Keep each file's wire-shape test, and check recall after a harness update.

### Working directory (`cwd`) vs scope root (`scope_root`)

`ResolvedContext`, `LaunchContext`, `TurnContext`, `CaptureArgs`, and `RestoreArgs` separate `scope_root` (the worktree or project root, or Vibe folder) from `cwd` (`scope_root/dir`). Spawned processes receive `VST_SCOPE_ROOT=<scope_root>` and run in `cwd` so subfolder `AGENTS.md` files are picked up, while hooks and chat-id token files live at `scope_root` (Claude uses `--settings <scope_root>/.claude/vst-hooks.json` with absolute script paths; Codex uses `hook_config_overrides(scope_root)`; OpenCode writes tokens to `VST_SCOPE_ROOT`). Transcript stores and history importers continue to key on `cwd`.

### The two session identities (ACP)

`SessionRecord.acp_session_id` identifies the ACP conversation. `agent_chat_id` always holds an ID understood by the CLI's own resume flag. The plugin declares when those IDs coincide (claude, opencode, agy, omp, grok). Grok's Terminal start pre-assigns the native id with `--session-id`, so its restore can resume that id before anything was captured. See [Rich Chat over ACP](RICH-CHAT-ACP.md#5-two-session-identities) and [the native ID resolver](../rust/vst-agents/src/native_chat_id.rs).

### What to watch for

- **New CLI support:** follow [Adding a new CLI](#adding-a-new-cli) and the [Onboarding checklist](#onboarding-checklist).
- **History import:** implement `native_history_importer()` once the store is readable. If a plugin omits it, explain why in the plugin. Terminal turns otherwise remain outside the Rich Chat transcript after a toggle.

---

## Three unrelated things named "skill" — don't conflate them

**Current files:** `skill/SKILL.md` · `rust/vst-agents/assets/agent-system-prompt.md` · `rust/vst-agents/src/prompt_builder.rs` · `rust/vst-agents/src/skill_resolution.rs` · `rust/vst-routes/src/settings.rs` (`effective_skill_paths`)

There are three different "skill" concepts in this repo, two of which share a file name pattern (`SKILL.md`):

1. **`skill/SKILL.md` at the repo root** is the **`vst` agent skill this repo publishes** — a Claude-Code-style skill (frontmatter `name: vst`) documenting how an *external* agent drives the vst daemon. It is compiled into the daemon binary (`include_str!` in `rust/vst-daemon/src/env_setup.rs`) and refreshed at `<vst_home>/skill/vst/SKILL.md` when its content changes, which the `~/.claude`/`~/.gemini` skill dirs symlink to.
2. **`rust/vst-agents/assets/agent-system-prompt.md`** is vibe-station's **L1 system prompt**. `prompt_builder.rs` embeds it at compile time, caches it on first use and sends it as the base prompt for spawned agents. The asset is fixed at build time.
3. **User skill directories** (`Settings.skill_paths`, wire `skillPaths`) are scanned by `skill_resolution.rs` for `<dir>/<name>/SKILL.md` entries that users can invoke as `/name` in Rich Chat. The defaults are Claude and Gemini config directories' `skills/` subdirectories. `<vst_home>/skill` is appended in both cases. The first root wins duplicate names.

### What to watch for

- **Scan hazard:** adding the repo root to `skillPaths` also scans the source `skill/SKILL.md` as a user skill named `vst`. Handle any future guard in scanner validation so it can report the rejected directory explicitly.
- Keep user catalog identifiers in `skill_resolution.rs` distinct from the L1 `SKILL_MD`/`load_skill_md()` names in `prompt_builder.rs`.
- Edit `skill/SKILL.md` to change the CLI instructions for external agents. Edit `rust/vst-agents/assets/agent-system-prompt.md` to change the base prompt for spawned agents.
