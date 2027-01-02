# Architecture

[Agent / Coding Guidelines](../AGENTS.md)

> Consolidated from the former `ARCHITECTURE.md` + `HIGH-LEVEL-DESIGN.md` +
> `TECH-STACK.md` into one focused doc, and rewritten to match the current
> codebase — the previous three had drifted out of date (they still
> described a TypeScript/Fastify daemon; the daemon and CLI are Rust-only as
> of `7bfa386c`, "hard-remove Node daemon/ and cli/"). Plugin-specific detail
> lives in `docs/PLUGINS.md`, split out because it's a distinct, evergreen
> concept worth its own page rather than a subsection here.

vibe-station is a **local-first orchestrator** for running multiple AI coding
agents (Claude Code, Cursor, OpenCode, agy, codex, pi, oh-my-pi, Grok Build) in parallel on
isolated git worktrees.

The core idea: **one stateful daemon** owns everything; every front end —
desktop app, browser, CLI — is a thin client. State survives daemon restarts
via tmux (session processes) + SQLite (metadata).

## System diagram

```
┌──────────────────────────────────────────────────────────────────┐
│  DESKTOP (Tauri v2 shell)        BROWSER / mobile (same web UI)   │
│  React 19 + Vite — layout, xterm.js terminal, file preview,       │
│  Markdown/Mermaid renderer, diff view                             │
└────────────┬───────────────────────────┬──────────────────────────┘
             │ REST (localhost)          │ WebSocket (/ws)
             ↓                           ↓
┌──────────────────────────────────────────────────────────────────┐
│                         vst-daemon (Rust)                        │
│  axum + tokio · SQLite (vst-store) · in-process state            │
│  ┌─────────┐  ┌──────────┐  ┌──────────┐  ┌────────────────┐    │
│  │ tmux    │  │ worktree │  │ agent    │  │ file/diff/git  │    │
│  │ adapter │  │ service  │  │ plugins  │  │ + LSP services │    │
│  └────┬────┘  └────┬─────┘  └────┬─────┘  └────────┬───────┘    │
└───────┼─────────────┼─────────────┼─────────────────┼────────────┘
        ↓             ↓             ↓                 ↓
    tmux server    git CLI     claude / cursor /    local fs +
                                opencode / agy / omp  language servers
        ↑
        │ same REST API
┌──────────────────────────────────────────────────────────────────┐
│  vst CLI (Rust; desktop: merged binary with embedded daemon+UI)    │
│  vst project add <path> · vst worktree create · vst doctor · ...  │
└──────────────────────────────────────────────────────────────────┘
```

## Top-level layout

| Directory | Role |
|---|---|
| `rust/vst-daemon` | Binary entry point + HTTP/WS server (`axum`). Binds `127.0.0.1:<port>` (default `7421`, auto-picks the next free port). |
| `rust/vst-routes` | REST + WS route handlers (`GET /health`, worktrees, sessions, modes, settings, auth, fs/preview, tunnels). |
| `rust/vst-agents` | Agent plugin implementations (`claude.rs`, `cursor.rs`, `opencode.rs`, `agy.rs`, `codex.rs`, `pi.rs`, `omp.rs`, `grok/`), ACP transport, JSON-chat (Rich Chat) driving. See `docs/PLUGINS.md`. |
| `rust/vst-git` | Worktree/session path helpers, worktree service, recovery-on-boot logic. |
| `rust/vst-store` | SQLite-backed state store. |
| `rust/vst-checkpoints` | File checkpoints for [Revert](FORK-AND-REVERT.md) (`vst-types`, `vst-store`, `vst-proc` only): a private git snapshot around every Rich Chat turn, the revert plan and the file writes. Knows no chat or harness; reaches `vst-agents` only through the `TurnCheckpoints` port, wired in `run.rs`. |
| `rust/vst-review` | Terminal scheduled-message delivery owner **and** the review-comments owner (depends only on `vst-types`, `vst-store`, `vst-proc`, `vst-git`, `vst-fswatch`, `vst-artifacts`; never `vst-agents`/`vst-routes`). `TerminalDeliveryHandle` runs one in-memory job per scheduled tmux row (per-session FIFO): claim by the poller sets `deliveryPhase='waiting'`, a 500 ms plugin readiness probe (Ready twice; approvals are never answered; 10 min limit from heading the queue) gates one hardened stdin-buffer bracketed paste plus Enter (`pasting`), then the row is marked sent. Failures carry a `failureKind`. Every terminal transition of a `channel='tmux'` row (sent, failed, cancelled, re-armed, gone) calls the injected `OutcomeObserver` exactly once. CLI-specific probes are injected from `vst-agents` plugins. `scheduled_messages` gained `channel`, `deliveryPhase`, `failureKind`, `withComments` (`commentsSnapshot` is legacy, read only by the one-time import and its fallback), `origin` (`schedule` default, `immediate` for part 04's sends, excluded from the strip/badge/cap). Boot recovery re-arms `waiting` schedule rows and fails `pasting` ones. **Review comments** (`ReviewHandle`, implements `CommentSends` from `vst-types`): the only writer of comment threads and messages (tables `comment_threads`, `comment_messages`): CRUD with caps and control-char stripping, the agent pick for new drafts, the send verbs (begin / finish / cancel / move) used by the chat queue, schedules, Terminal deliveries, resets and first turns, pictures, anchoring and a push-only watch-driven re-anchor loop, `comment-threads:changed` coalesced per scope. At boot, after `recover_orphans` and before the poller fires, every send still `sending` is finished, kept or cancelled. REST in `vst-daemon/src/comment_routes.rs`; the web side is `web-ui/src/components/comments/` over one store, `useCommentStore`. See `docs/COMMENTS.md`. |
| `rust/vst-spaces` | Spaces service (`vst-types`, `vst-store` only): pure `membership.rs` (covered / absorbed / via-rule), one spaces lock, `rev` compare-and-set, and member/needs-you resolution. |
| `rust/vst-vibes` | Vibes service (`vst-types`, `vst-store` only): Vibe records, atomic `~/vibes/<slug>` folder creation and guarded deletion, memory files (`VIBE.md`, `MEMORY.md`, `memory/<topic>.md`) with per-Vibe lock, entry-id ops, redaction, hash check, `.shadow/` copies for keep/revert (shadow = last API-saved content), and delete preview. |
| `rust/vst-machine` | This machine's identity (`vst-types` only): owns `~/.vibe-station/machine.json`, background detection of name/kind/model, user overrides, pairing QR parameters. Changes are reported through an injected callback. |
| `rust/vst-lifecycle` | 1s lifecycle poller (`session.lifecycle.state` — busy?) and event-driven PR poller with a 45 s fallback (`session.pr` — what happened to the branch?); deliberately separate axes, see `docs/STATUS-INDICATORS.md`. |
| `rust/vst-harness-limits` | Claude/Codex/Agy/Grok subscription-limit scheduler + cache: probes each vendor's own binary via `AgentPlugin::get_limits()` (injected from `vst-daemon`), pushes `limits:updated` over WS. CLI-agnostic. |
| `rust/vst-artifacts` | Artifacts (files agents write, listed in the UI): capture intake from agent file effects and `vst artifact add`, rev counters, rate limiter, missing/moved revalidation, and the outside-root read allowlist (`is_denied`). Flow: plugin `extract_file_effects` → `ArtifactSink` (in `vst-agents`) → `vst-artifacts` → `vst-store` rows → `artifact:upserted`/`artifact:removed` WS events; REST in `vst-daemon/src/artifact_routes.rs`, content via `GET /artifacts/:id/content`. Also owns `artifact_assets` (`vst artifact add <file> --assets <dir>`) and the hardened `open_page_file` read gate for in-app browser reports. |
| `rust/vst-browser` | Separate-origin HTTP listeners for in-app browser targets (depends on `vst-types` only; trait seams `PageFileReader`, `NetworkControl` watch, and `TailscalePortPort` injected from `vst-daemon/src/server.rs`). `report.rs` serves HTML reports with the 5-gate page-file reader, `docId` stamp, `Referrer-Policy: same-origin`, `nosniff`, `no-store`, and injected `assets/bridge.js`; `proxy.rs` proxies loopback dev servers (Host/Origin rewrite, WS HMR tunnel, cookie jar, `/__vst_auth` cookie bootstrap, listener-only loopback access); `broker.rs` correlates CLI `POST /api/browser/command` with the active Browser pane over WS and the injected bridge. `ports.rs` and `running.rs` say what a loopback port is and what is listening, for the port tunnel (`vst-daemon/src/browser_forward.rs`, `browser_ports.rs`; each sign-in's allowed ports live in `vst-routes/src/auth.rs`, see [In-app browser §10](IN-APP-BROWSER.md#10-port-tunnel)). REST routes live in `vst-daemon/src/browser_routes.rs`; the UI is `web-ui/src/components/browser/` (`PageFrame`, `BrowserPanel`, `injected/bridge.ts`) and the `"browser"` `ToolTab`. |
| `rust/vst-devices` | Devices (Android emulators and USB/Wi-Fi phones, iOS simulators): discovery, boot/stop, scrcpy and idb_companion video + input, shared H.264 streams. Depends only on `vst-types` and `vst-proc`; `DeviceService` is the one writer of device state. All input to a device goes through one task with per-viewer gesture ownership. Who is driving (free / agent / user) is `control.rs`; rules in `docs/DEVICES.md`; `vst-daemon/src/device_control.rs` maps session events onto it. `VST_FAKE_DEVICES=1` swaps in scripted devices. REST in `vst-daemon/src/device_routes.rs`; video + touch on `GET /ws/device` (`device_ws.rs`), gated like `/ws` and registered cut-only in `WsHub`. Never log typed text or screen bytes. |
| `rust/vst-fswatch` | The `notify` file watchers, extracted from `vst-ws` (which re-exports them): `FileWatcher` / `IgnoreMatcher` (a pure move) and `PathWatcher`, one bounded watcher per daemon for commented files (200 watched directories, git HEAD/index of linked worktrees; evicted directories' comments read `cant_check`). |
| `rust/vst-lsp`, `rust/vst-proc`, `rust/vst-ws`, `rust/vst-rpc`, `rust/vst-types` | Language-server integration, process/tmux control, WebSocket plumbing, internal RPC, shared types. |
| `rust/vst-mcp` | The public MCP/OAuth process (`vst mcp-serve`), supervised by `vst-daemon/src/mcp/`. Depends on `vst-types` only. See [MCP server](MCP.md). |
| `tsnet-helper/` | `vst-tsnet` (Go): the MCP server's own Tailscale device with Funnel; JSON lines on stdin/stdout. |
| `rust/vst-cli` | The `vst` CLI binary — full scripting surface, drives the same REST API the UI uses. |
| `web-ui/` | React 19 + Vite frontend (`@vibestation/web`). Served by the daemon; renders identically in the desktop shell and the browser. |
| `desktop/` | Tauri v2 shell (`@vibe-station/desktop`). Rust + system webview; supervises the bundled `vst` sidecar (the `vst` binary is the merged CLI+daemon built with `--features vst-daemon/embed-ui`). |

## The daemon

Entry: `rust/vst-daemon/src/main.rs` → `server.rs`. On boot it acquires a PID-checked
lock (`~/.vibe-station/.daemon.lock`), migrates any legacy JSON state into
SQLite, recovers sessions that didn't shut down cleanly, picks a port, mints
an in-memory `daemonToken` plus scoped `cliToken`/`tauriToken` (persisted to
`config.json`, mode `0o600`), starts the lifecycle/PR pollers and the harness-limits scheduler, and serves.

Two transports:
- **REST** — every CLI and UI action is an HTTP call to the daemon.
- **WebSocket** — live terminal streaming, Rich Chat events, lifecycle
  updates, file/tree watching.

## Per-worktree runtime

```
tmux session → PTY → AI CLI (claude / cursor / opencode / agy / codex / pi / omp / grok) → git worktree
```

Each worktree is an isolated `git worktree` checkout on its own branch;
sessions are the processes (agent or plain terminal) running inside it. One
session per worktree is flagged **main**. Agents in different worktrees never
see each other's files — that isolation is the whole basis for running
several agents at once without them colliding.

## Clients

- **Desktop** (`desktop/`) — Tauri v2 shell: tray + sidecar daemon
  supervision + a pre-minted `tauriToken` injected into the webview (no login
  screen).
- **Browser / mobile** — same web UI; mobile layout collapses to a single
  column; optional remote access via a `cloudflared` tunnel (install
  `cloudflared` separately) or the local network (QR pairing).
- **CLI** (`vst`) — full scripting surface (`vst project/worktree/session/mode/...`)
  driving the same REST API as the UI.

### Web UI workspace layout

- **Tools rail:** on desktop a full-height 36px column at the window's right edge (`ToolsRailColumn`, a
  trailing child of `#workspace-layout` and a sibling of the main column in `Layout`), rendered only while the
  tools pane is shown (`#workspace-layout[data-rail]`): an empty 35px head cell under the actions chip's toggle,
  tool icons below. Phones (<=768px) and canvas Tools tiles have no window rail; each `ToolPanel` carries its
  own vertical right-edge rail (45px on phones).
- **List panel:** the Files list and the VCS commit view's changed-file list (both via `DockedListLayout`, one shared persisted width/height) dock full height on the right of the content column (tab bar over preview),
  between it and the rail (resize handle on its left edge); the same structure on phones (default half the pane,
  >=160px; the content column keeps >=144px; stacked keeps the preview >=96px). While the list is open the layout
  toggle and Fullscreen sit in its header on phones (stacked on any size), in the tab bar otherwise; on desktop
  its header's right end is reserved for the actions chip.
- **Actions chip (Search / `ConnectionStatus` / "..." / tools toggle):** one absolute box at the top-right of
  `#workspace-layout` (`main`'s chrome), rendered once by `Layout`'s `TopActionsOwner` as the LAST child, never
  re-parented or hidden during transitions (only in fullscreen). Panes register hosts in `TopActionsContext`; the
  registry picks the one top row under the chip, whose reserve span takes the chip's token-sized width
  (`--top-actions-w`, minus the rail, plus the offline pill). No measurement, no transition hold. Phones have no
  chip: the same buttons end the normal top bar.
- **File tabs:** artifacts open as ordinary file tabs on every size (outside-project ones by absolute path, with a
  small "Outside project" tag); there is no separate phone artifact preview screen.

## Auth model

The daemon mints an in-memory master `daemonToken` at boot (never written to
disk). Two scoped tokens derive from it and persist to `config.json`:
`cliToken` and `tauriToken`. Browser logins redeem a one-time continue-flow
code (minted with the `cliToken`) for a scoped browser token. A cold daemon
restart rotates the key and every token signed with it, except **saved logins**
(phones and browsers paired over Tailscale or the Cloudflare tunnel, 30 days):
their token hashes are kept in `auth-sessions.json`, written only by
`AuthState`. All other logins last 7 days and end with the restart. See
[Session model](AUTH.md#session-model).

## Build & run modes

There are two ways to run the app, plus a Docker sandbox for backend-only testing:

**`pnpm dev`** — Tauri dev mode. `scripts/dev-start.sh` builds `web-ui/dist`,
starts the Vite dev server (hot-reload), and starts `vst-daemon` via
`cargo run` (debug build, unoptimized, fast recompile). The Tauri window
loads from Vite; the daemon also serves `web-ui/dist` to any other client.

**`pnpm build`** — Tauri release build. `scripts/prep-sidecar.sh` builds
the web UI first, then runs `cargo build --release -p vst-cli
--features vst-daemon/embed-ui` which produces a **single merged `vst` binary**
(CLI + daemon + embedded web UI). It copies `vst` into
`desktop/src-tauri/binaries/` as a Tauri sidecar, then bundles everything into a
distributable `.app` / `.deb` / `.AppImage` — no Docker, no separate install step
for end users.

**`scripts/dev-sandbox.sh`** — runs the daemon + web UI in Docker for
testing the backend in isolation. A pinned Linux builder compiles and mounts the Rust binaries unless both executable overrides,
`VST_RUST_DAEMON_BIN` and `VST_RUST_CLI_BIN`, are supplied.

Prerequisites to build from source today: Node ≥ 20, pnpm ≥ 9, a Rust
toolchain (now required unconditionally — the daemon and CLI are Rust),
`tmux`, `git` ≥ 2.5, and at least one supported AI CLI on `PATH`.

## Key invariants

- `TerminalPane` never unmounts/remounts during UI transitions (fullscreen is
  pure CSS). See [Workspace layout](agent-guide/workspace-layout.md).
- `session:open`/`session:close` per `(connection, sessionId)` are
  serialized. See [Terminal streaming and delivery](agent-guide/terminal-runtime.md).
- Per-CLI logic lives only in the agent plugins (`rust/vst-agents`), never in
  a `match cli { ... }` at a call site — see `docs/PLUGINS.md`.
- Outside-root reads go through exactly two gates (artifact rows or workspace-scoped LSP
  tokens). See [File previews and content boundaries](agent-guide/content-preview.md#artifacts--outside-the-root-reads-go-through-the-artifact-allowlist).
- Lifecycle and PR are two separate status axes, written by two separate
  pollers.

---

## Architecture — modular, contained, boring (read before adding any feature)

**Files:** `rust/*/Cargo.toml` (crate graph) · `rust/vst-daemon/src/run.rs` (wiring) · `rust/vst-agents/src/plugin.rs` · `web-ui/src/components/<area>/` · `web-ui/src/api/types.ts`

### The invariant

A feature should be removable or replaceable by touching one owner plus one line of wiring. These are
defaults, not dogma: deviate for a concrete reason and record it in the PRD/plan. Bullets marked
**(target)** describe new code; older code that predates them is not a licence to copy it, nor a mandate
to refactor it in an unrelated PR.

### Backend (Rust)

- **Dependencies are one-way.** Today: `vst-types` (no I/O; serde types, `Broadcaster`, `Coalescer`, the
  `CommentSends` trait) ← `vst-proc`/`vst-store`/`vst-rpc`/`vst-tasks`/`vst-fswatch` ←
  `vst-spaces`/`vst-vibes`/`vst-git`/`vst-activity`/`vst-artifacts` ← `vst-review` ← `vst-agents` ← `vst-lifecycle`/`vst-ws` ←
  `vst-lsp`/`vst-routes` ← `vst-daemon` ← `vst-cli`; `vst-spaces` and `vst-vibes` never depend on each other or `vst-agents` (`vst-agents` may read Vibe memory via `vst-vibes` at spawn); `vst-ws` re-exports `vst-fswatch`; `vst-review`
  depends only on `vst-types`, `vst-store`, `vst-proc`, `vst-git`, `vst-fswatch`, `vst-artifacts` (the
  `vst-review -> vst-artifacts` edge is one-way); `vst-routes` and `vst-daemon` also depend on
  `vst-review`; `vst-diffstat` (deps: `vst-git`, `vst-store`, `vst-types` only) sits beside
  `vst-lifecycle`/`vst-ws` and is depended on only by `vst-daemon`;
  `vst-scm` (deps: `vst-types`, `vst-proc` only) is used by `vst-lifecycle`, `vst-routes`, and `vst-daemon`;
  `vst-checkpoints` (deps: `vst-types`, `vst-store`, `vst-proc` only) is used by `vst-routes` and `vst-daemon`;
  `vst-accounts` (deps: `vst-types` only) sits beside
  `vst-store` and is depended on by `vst-routes`/`vst-daemon` — `vst-agents` reaches it ONLY through the
  `AccountPort` trait from `vst-types`; no library crate depends on `vst-routes`/`vst-daemon`. `vst-wallpapers`
  (deps: `vst-types` only) owns the bundled wallpaper catalog, its bounded fetcher and image cache, and is
  depended on only by `vst-daemon` (`wallpaper_routes.rs`). `vst-machine` (deps: `vst-types` only) is used by
  `vst-routes` and `vst-daemon`. `vst-mcp` (deps: `vst-types` only) is used by `vst-daemon` and `vst-cli`.
- **One feature, one owner.** A new service/domain gets its own module or crate owning its state,
  scheduling and cache. Don't grow `vst-lifecycle` (already a grab-bag), `vst-agents` or `vst-routes`.
- **New feature crates stay CLI-agnostic (target):** take per-CLI behaviour by injection (closure/trait
  object built in `run.rs`) rather than adding another `vst-agents` dep edge.
- **Forge specifics live only in `vst-scm`** (CLI calls, credentials, API, remote classification, doctor
  rows via `ScmProvider::diagnose`); callers go through `Multi` and `ForgeProvider`. To add a forge:
  1. a `vst-scm/src/<forge>/` module implementing `ScmProvider`, registered in `Multi::from_env`;
  2. a `ForgeProvider` variant (`vst-types/src/domain.rs`), also listed in `ALL` — the compiler then flags
     every exhaustive `match`; mirror it in `web-ui/src/api/types.ts`;
  3. its `{forge}-cli` / `{forge}-auth` hints in `rest/doctor_hints.rs` (a test walks `ForgeProvider::ALL`);
  4. one row in `web-ui/src/lib/forge.ts` (the `Record` type requires it).
- **CLI-specific behaviour** follows [Agent plugins](PLUGINS.md). A new per-harness query is one `AgentPlugin`
  method with a safe default, shaped like `list_models()` → `{ models, error: Option<String> }`.
- **Routes are thin (target):** parse, call the owner, serialise. `projects.rs`/`worktrees.rs`/
  `tailscale.rs` still spawn processes directly — don't add more.
- **Single writer per field** — the general form of the lifecycle/PR split in "Status indicators":
  - `SessionRecord.home` (`HomeId::Project | HomeId::Vibe`): immutable after create.
  - `SessionRecord.dir`: scope-relative working directory (`""` = root, always `""` for Vibe chats), immutable after create.
  - `SessionRecord.cli` + mode/model/instructions resolution: single resolver `vst-agents/src/agent_setup.rs::resolve_agent_setup` (`PATCH /sessions/:id/mode` updates `modeId`/`modeIcon` only).
  - `SessionRecord.lastActivityAt` / `lastTool` / `lastLine`: written only by `vst-activity` (one gated flush per session). `lastLine` is built by `vst-agents/src/json_agent_session/last_line.rs` (Rich Chat only, never logged); Revert, Undo and a switch to terminal clear it.
  - `SessionRecord.lastTurnEndedAt`: written only by `vst-activity::ActivitySink::turn_ended` (bypasses 5 s activity throttle).
  - `SessionRecord.lastViewedAt`: written only by `POST /sessions/:id/viewed` (server time, monotonic).
  - `turn_checkpoints` table: written only by `vst-checkpoints`, which also clears a session's `session_reverts` rows on release.
  - `session_reverts` table: otherwise written only by the Revert / Undo flows in `vst-routes` (`chat_history/{revert,undo,settle}.rs`; `chat_history/undo_window.rs` expires it).
  - `layouts` table (`baseKind` in `space`/`project`/`worktree`/`vibe`): `vst-store/src/layouts.rs` with `rev` compare-and-set and `clientId` echo suppression.
  - Vibe permission tier: stored in `permissionLevels` as `('worktree', 'vibe:<vibeId>')` via `vst_types::HomeId::permission_base_id` (used by `permission_routes.rs`, `json_agent_session/mod.rs`, and `vst-lifecycle/src/lifecycle.rs`).
  - Vibe & Space rollups: `vst-routes/src/rollups.rs::RollupRefresher` debounces (~500 ms) `session:created`, `session:deleted`, `session:state`, `session:activity`, and `session:updated` per Vibe/Space and emits `vibe:upserted` (`chatCount` counts agents only; includes `memoryCount` and `folderFileCount`) and `space:upserted` / `space:members` (via-rule `addedAt` comes from the covering rule row).

**Spawn lock.** `LiveSessions::lock_spawn` is a per-session lock that spawn jobs, resume and channel switch hold from before the spawn until its outcome is on the row. Done and delete never take it, so they stay instant; instead every spawner re-reads the row afterwards (`retired_by_row`) and kills what it started. So Done releases the runtime both before and after its write, and rewrites an already-Done row while the lock is in use, giving a resume a newer Done to see. Accepted race: a resume that starts between Done's write and its second release is killed.

### Data flow & contracts

- **Push, don't poll (target):** fetch on connect/reconnect, then follow `ServerEvent`s sent only on real
  change (cf. `pr_status_equivalent`). Existing client `setInterval` polls (`useLspStatus`,
  `useDoctorStatus`, `DashboardPanel`) predate this. The requester still uses its HTTP response (see [Draft promotion](API-CONTRACT.md#draft-promotion-post-sessionsidstart--the-http-response-must-be-self-sufficient-not-just-the-ws-broadcast)).
- **Pollers copy `PrPollerHandle`** (`vst-lifecycle/src/pr_poller.rs`): `new(store, broadcaster)`,
  `start(self: Arc<Self>)` from `run.rs`, in-flight guard, `MissedTickBehavior::Skip`, broadcast on change
  only, last-known value kept on transient error.
- **External probes are bounded** (timeout, kill-on-drop, backoff). "Unknown / unsupported / signed out"
  are distinct visible states, never a fake `0` or blank.
  One exception to kill-on-drop: the `glab api user` child that refreshes an expired GitLab OAuth token
  (`vst-scm/src/gitlab/auth.rs`). `glab` spends a single-use refresh token before saving the new one, so
  killing it in between signs the user out. It is single-flight (later callers read "transient" while it
  runs), callers wait 10 s, and only a child still running after 120 s is killed.
- **Wire types are hand-mirrored:** `vst-types` is the source of truth, no codegen — a REST/WS type change
  updates `web-ui/src/api/types.ts` in the same commit.
- **Persisted data stays readable:** new stored fields are `Option`/`#[serde(default)]`; never rename or
  repurpose a persisted value (cf. `channel: "json"`).
- **Vendors:** use their own binary/documented API; never read credential files/keychains, reuse tokens, or
  edit users' CLI config. Unstable surfaces live behind one file each, parse tolerantly, have a fixture test.
  Documented exception — **API keys typed by the user** for an API-key account are stored in a `0600` file beside
  that account's managed folder (`<accounts root>/<cli>/<id>.key`) and injected as an env var at spawn only: never
  returned by an API, never logged, never in argv, never in `Debug`. Credential files and keychains are still never read.

### Web UI

- **One folder per feature area** (`components/<area>/` + tests, hook beside it or in `hooks/`). Shared
  shells (`Layout`, `GlobalStatusBar`, `TabsStrip`) get a mount, not feature logic.
- **One source per piece of server state.** Read sessions/worktrees from `useServerStore` (what the
  sidebar uses); don't keep a private fetched copy. `TabsStrip` did (`localSessions`) and tabs drifted from
  the sidebar — it now derives its list from the store and keeps only focus side-effects. Project (direct-agent) tabs are
  likewise derived (`projectTabIds` in `lib/sessionVisibility.ts`); there is no persisted open-tab set.

### What to watch for

- **"Just add it to the nearest big file"** — check the owner and dependency direction first.
- **A second writer or second poll loop for the same data** — fold it into the existing owner.
- **A `vst-types` change without `api/types.ts`**, or a persisted field without a serde default.
- **Tests:** a new owner is tested at its public handle; a new route's tests mount it under `/api` (see [CLI](API-CONTRACT.md#cli--every-rest-route-lives-under-api-the-cli-must-prefix-every-path-with-it)).
  Large features go PRD → plan (`.vibekit/feature-plans/`) first.
