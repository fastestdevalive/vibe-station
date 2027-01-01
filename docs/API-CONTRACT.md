# vibe-station — API Contract

[Agent / Coding Guidelines](../AGENTS.md)

> Complete surface area: CLI commands, REST endpoints, WebSocket events. Brief by design — exact request/response types live in `apps/cli/src/types.ts` once implemented.

---

## CLI Commands

User-facing binary: `vst`. Subcommand groups follow the noun-verb pattern (`vst project add`, `vst worktree create`).

### Projects

| Command | Args / Flags | Description |
|---|---|---|
| `vst project add` | `<path> [--name=<id>] [--prefix=<prefix>]` | Register a project. Validates git repo + name/prefix uniqueness. |
| `vst project rm` | `<id>` | Remove project (interactive confirm; cascades to sessions + worktrees + dirs). |
| `vst project ls` | `[--json]` | List projects: name · path · #worktrees · #sessions. |
| `vst project info` | `<id> [--json]` | Project details + worktree summary. |
| `vst project icon` | `<project> <path> [--if-unset]` / `--placeholder <glyph>` | Set a project's custom icon (project-root-relative) or placeholder glyph (`409` when `--if-unset` and already set). |

### Spaces & Vibes

| Command | Args / Flags | Description |
|---|---|---|
| `vst space ls\|create\|rename\|icon\|rm\|add\|remove\|open` | `open [--new-window]` | Manage Spaces and their members (`session`, `worktree`, `folder`). |
| `vst vibe ls\|create\|rename\|icon\|rm\|edit` | — | Manage Vibes (`~/vibes/<slug>`). |
| `vst memory add\|replace\|remove\|read\|list` | `[--vibe=<id>]` | Manage Vibe memory (`VIBE.md`, `MEMORY.md` entries, topics); defaults to `$VST_VIBE`. |

### Worktrees

| Command | Args / Flags | Description |
|---|---|---|
| `vst worktree create` | `<project-id> --branch=<name> [--mode=<id>] [--cli=<id>] [--model=<m>] [--dir=<rel>] [--space=<id>] [--base=<branch>] [--prompt=<text>] [--prompt-file=<path>] [--channel=tmux\|json]` | Create worktree + auto-spawn main session (atomic). `--branch` is required and becomes the sidebar label; requires `--mode` or `--cli`. `--prompt`/`--prompt-file` is sent to the main agent on first ready. The main session's channel defaults to the mode's CLI default (Rich Chat/`json` for claude/cursor/opencode/omp, Terminal/`tmux` for agy/pi); `--channel` overrides it. Prints the new worktree id on the last line of stdout. |
| `vst worktree rm` | `<worktree-id>` | Remove worktree (terminates all sessions, removes git worktree dir). |
| `vst worktree ls` | `[--project=<id>] [--json]` | List worktrees. `--project` defaults to `$VST_PROJECT` if set. |
| `vst worktree info` | `<worktree-id> [--json]` | Worktree details + all sessions. |

### Sessions (= tabs)

A session is always one of two kinds — an **agent** (`vst agent ...`) or a plain **terminal** with no agent attached (`vst terminal ...`). `ls`/`info`/`terminate`/`attach`/`output`/`rename` exist under both nouns and share the same underlying session id/lifecycle; `restore`/`transcript`/`send`/`stop`/`reset`/`handoff` are agent-only (turn/chat concepts that don't apply to a bare terminal).

| Command | Args / Flags | Description |
|---|---|---|
| `vst agent create` | `<worktree-id> [--mode=<id>] [--cli=<id>] [--model=<m>] [--dir=<rel>] [--space=<id>] [--vibe=<id>] [--prompt=<text>] [--prompt-file=<path>] [--channel=tmux\|json]` | Add an agent session to a worktree, project, or Vibe. Requires `--mode` or `--cli`. `--prompt`/`--prompt-file` sent to the new agent on first ready. The channel defaults to the mode/CLI default; `--channel` overrides it. When `--channel` and `--mode` are both omitted, a subagent inherits the parent's channel (only when the modes share a CLI). Prints new session id. `<worktree-id>` defaults to `$VST_WORKTREE` (or `$VST_VIBE` for Vibe chats). |
| `vst agent mode` | `<session-id> <mode-id\|none>` | Switch or clear a session's mode in-place (applies on next spawn; `400 mode_cli_mismatch` if CLIs differ). |
| `vst terminal create` | `<worktree-id> [--dir=<rel>]` | Add a plain terminal tab to the worktree — no agent, no mode/prompt/channel flags. Prints new session id. `<worktree-id>` defaults to `$VST_WORKTREE`. |
| `vst agent ls` / `vst terminal ls` | `[--worktree=<id>] [--project=<id>] [--dir=<rel>] [--json]` | List sessions of that kind. `--worktree` defaults to `$VST_WORKTREE`. |
| `vst agent info` / `vst terminal info` | `<session-id> [--json]` | Session details (slot, type, mode, lifecycle, tmux name). |
| `vst agent terminate` / `vst terminal terminate` | `[session-id]` | Terminate session. Rejected for `m` slot. `<session-id>` defaults to `$VST_SESSION` — the one destructive command that self-targets by default (agent only; a terminal id has no analogous "self"). |
| `vst agent attach` / `vst terminal attach` | `<session-id>` | Drop into the tmux session interactively. |
| `vst agent restore` | `<session-id>` | Resume an `exited` agent session (calls plugin's restore). |
| `vst agent output` / `vst terminal output` | `<session-id> [--lines=<n>]` | Print recent output — pane text (tmux/pty) or assistant prose (Rich Chat/json). Default last 100 lines. Not an event log — see `agent transcript`. |
| `vst agent transcript` | `<session-id> [--json]` | Print a Rich Chat (json) session's normalized event log (roles, tool calls, turn ids) — not prose. 404s on a tmux/pty session, which has no event log. `--json` emits raw NDJSON events. |
| `vst agent send` | `<session-id> [message...] [--file=<path>] [--attach=<path>...] [--queue] [--wait] [--timeout=<ms>]` | Send a message to an agent session (channel-agnostic). Steers a running Rich Chat turn by default; `--queue` opts out and enqueues FIFO instead. `--attach` stages a file for a Rich Chat turn (repeatable; errors on tmux/pty targets — not silently dropped). `--wait` blocks until the session settles (`idle`/`waiting_for_human`) and prints the reply; a plain terminal has no idle detection, so `--wait` against one returns right after the send. |
| `vst agent stop` | `<session-id>` | Abort the active Rich Chat turn (queued turns are kept). |

### Modes

| Command | Args / Flags | Description |
|---|---|---|
| `vst mode ls` | `[--json]` | List agent modes. |
| `vst mode add` | `--name=<n> --cli=<claude\|cursor\|opencode> (--context=<text> \| --context-file=<path>) [--preset=<id>]` | Create a mode. |
| `vst mode rm` | `<id>` | Delete a mode. |

### Artifacts

| Command | Args / Flags | Description |
|---|---|---|
| `vst artifact add` | `<path>... [--assets=<dir>] [--json]` | Adds files (max 50, one `POST /artifacts`) to the calling agent session's scope; scope comes from `$VST_SPAWN_TOKEN` (agent sessions only). Relative paths resolve against cwd. `--assets=<dir>` additionally records the folder's allowed web assets (max 1,000 per artifact, `POST /artifacts/assets`) so an out-of-root HTML report can read its relative CSS/JS/images through `vst-browser`; denied files are skipped. Exit `0` ok · `2` not found (every path, or the session) · `1` any other failure. |
| `vst artifact list` (alias `ls`) | `[--worktree=<id> \| --project=<id>] [--json]` | Lists artifacts; scope defaults to `$VST_WORKTREE`, then `$VST_PROJECT`. |
| `vst artifact pin` | `<id\|path> [--unpin] [--worktree=<id> \| --project=<id>] [--json]` | Pins/unpins an artifact (id or path); exit `2` when nothing matches. |

### Review comments

| Command | Args / Flags | Description |
|---|---|---|
| `vst comment list` (alias `ls`) | `[--all] [--worktree=<id> \| --project=<id>] [--json]` | Lists the comment threads of a scope (open; `--all` adds resolved); scope defaults to `$VST_WORKTREE`, then `$VST_PROJECT`. |
| `vst comment show` | `<id> [--json]` | One thread (an id prefix works); exit `2` when it does not exist. |
| `vst comment reply` | `<id> "<text>"` | Adds the agent's reply (author from `x-vst-session`). |
| `vst comment resolve` | `<id> [--note "<text>"]` | Resolves the thread, with an optional note. |

### Daemon

| Command | Args / Flags | Description |
|---|---|---|
| `vst daemon start` | — | Forks daemon. Writes PID + port to `~/.vibe-station/config.json`. Auto-picks free port if 7421 is taken. |
| `vst daemon stop` | — | Graceful shutdown. |
| `vst daemon status` | `[--json]` | Running/stopped, port, version, uptime. |
| `vst daemon restart` | — | Stop then start. |

### Machine

| Command | Args / Flags | Description |
|---|---|---|
| `vst machine` | `[show] [--json]` | This daemon's machine identity (read from `GET /auth/check`). |
| `vst machine name` | `<name>` / `--clear` | Override the machine name, or return to the detected one. |
| `vst machine kind` | `<kind>` / `--clear` | Override the kind (`mini\|studio\|laptop\|imac\|tower\|server\|cloud\|pi\|unknown`), or return to the detected one. |

### Browser / status / doctor

| Command | Args / Flags | Description |
|---|---|---|
| `vst open` | `[target] [--folder \| --new-project]` | Open browser or navigate window (`target` = path, session id, worktree id, project id, or `all`). Prompts when path is inside a registered project/worktree unless `--folder`/`--new-project` is passed. |
| `vst status` | `[--project=<id>] [--json]` | Cross-cutting view of sessions + states across projects. |
| `vst doctor` | — | Health checks (tmux, git, every supported agent CLI on PATH, plus `bun` when an installed `omp` needs it). |

### In-app browser (`vst browser`)

Drives the most recently focused Browser tab through the daemon WS broker (`POST /api/browser/command` → `ServerMessage::browser:command` → injected `bridge.js` → `POST /api/browser/command-result`). Scope defaults to `$VST_WORKTREE`, else `$VST_PROJECT`. A command runs in one window, the one that focused the pane last. With no open Browser pane commands fail `no_browser_pane`, an unknown `--target` 404; external websites are not supported (open them with `vst open`/system browser).

| Command | Args / Flags | Description |
|---|---|---|
| `vst browser open` | `<localhost-url \| file.html>` | Open an `http://` dev app on this machine (proxied through `vst-browser`) in the Browser tab, or a report (`.html`/`.htm`, resolved against the current folder), in a window showing the worktree or project. Returns once the page is the current one (the next page command acts on it), or after 3 s. Prints the path or app URL; says `Queued` when no window took it (it opens when someone goes there); warns on stderr when nothing is listening. `--json` prints `{kind, opened, queued, targetId?, warning?}` (`targetId` for URLs only). Exit `0` also when queued. A missing file is 404, a non-HTML file 400, a file outside the scope that is not an artifact 403. |
| `vst browser reload` / `back` / `forward` / `url` | — | Navigate the active Browser pane; `url` prints its address. |
| `vst browser snapshot` | `[--selector=<css>]` | Print the page tree with clickable/fillable refs (`e12`). |
| `vst browser screenshot` | `[--ref=<id>] [--full] [-o <path>]` | Capture the page/element (PNG saved under the project's `browser-shots/`); prints the saved path. |
| `vst browser console` | `[--level=<level>] [--since=<seq>]` | Read the page's buffered console entries. |
| `vst browser click` / `fill` | `<ref>` / `<ref> <text>` | Synthetic click / input fill (`isTrusted=false`). |
| `vst browser press` | `<key>` | Synthetic key press on the focused element, with optional `Control+`/`Shift+`/`Alt+`/`Meta+` modifiers. |
| `vst browser scroll` | `[<ref>] [<dy>]` | Scroll an element or the page. A negative `<dy>` scrolls up. |
| `vst browser wait` | `--text=<t> \| --selector=<css> \| --url=<u> [--timeout=<ms>]` | Wait for text, selector, or URL (bounded timeout). |
| `vst browser eval` | `'<js>'` | Evaluate JavaScript in the page and print the result. |

`fill` and `eval` take everything after `--` literally (text that starts with `-`).

REST and WS additions: `POST /api/browser/targets` is idempotent for `kind: "dev"` per (scope, dev origin). `BrowserTargetInfo` has `blockedOutside: number`, `contentStamp?: string` (single-target read) `queued?: true` and `warning?: string` (both set by `open: true`). WS `browser:pane-focus` takes `keepalive?: boolean` (refresh the idle timer only). Screenshot uploads are capped at 5 MiB decoded. Target lifetime: [In-app browser §11](IN-APP-BROWSER.md#11-rules-as-built); access rules: [§6](IN-APP-BROWSER.md#6-localhost-apps).

### Meta

| Command | Args / Flags | Description |
|---|---|---|
| `vst --version` | — | Print version. |
| `vst --help` | — | Print help. |
| `vst completion` | `<shell>` | Print shell completion script (bash/zsh/fish). |

### Agent-context env vars

When the daemon spawns an agent into a session, it sets these env vars in the agent's process. CLI commands invoked from inside the agent default to these when flags/args are omitted:

| Var | Set to | Used as default for |
|---|---|---|
| `VST_PROJECT` | project id of the agent's worktree | `--project` flags |
| `VST_WORKTREE` | worktree id | `--worktree` flags + `<worktree-id>` arg in `session create` |
| `VST_SESSION` | the agent's own session id | `session terminate`'s `[session-id]` arg — the one deliberate self-targeting exception, see below |
| `VST_SCOPE_ROOT` | scope root path (project root, worktree root, or Vibe folder) | hook config and chat-id token root when running in a subfolder (`dir`) |
| `VST_VIBE` | Vibe id (Vibe chats only; replaces `VST_PROJECT`/`VST_WORKTREE`) | `--vibe` defaults in `agent create`, `artifact add`, `memory` |
| `VST_DAEMON_URL` | `http://localhost:<port>` | daemon endpoint for the CLI to talk to |

**Destructive commands** (`project rm`, `worktree rm`, `mode rm`) **require explicit ids** — no env-var defaults — to prevent agents accidentally nuking their own context. `session terminate` is the one deliberate exception: it defaults to `$VST_SESSION` so an agent can end itself; the daemon's `isMain` guard (`DELETE /sessions/:id`) still rejects a worktree's main-slot session regardless of how the id was supplied.

### Conventions

| Topic | Rule |
|---|---|
| JSON output | All `ls`, `info`, `status` commands accept `--json`. Output is a single JSON value on stdout. Stderr is reserved for warnings. |
| Exit codes | `0` success · `1` generic failure · `2` not-found · `3` conflict (duplicate / collision) · `4` daemon-down · `5` unauthorized (v1.1) |
| ID printing | `worktree create` and `session create` print the new id as the **last line of stdout** for easy `id=$(vst worktree create ...)` capture. |

---

## REST API

Base URL: `http://localhost:<port>` (default `7421`). v1 is **localhost-bound, no auth**. JSON in/out.

### Health

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/health` | — | `{ ok, version, port, uptime, bootId, machineId }` | Used by SPA on boot to detect daemon-down state. Unauthenticated, so it carries the machine id only, never its name or kind. |

### Machine & paired devices

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/auth/check` | — | `{ ok, machine? }` | Also answers in no-auth mode. `Machine = { id, name, nameSource: "detected"\|"user", kind, kindSource, model?, os, osVersion, arch }`; `kind` is one of `mini studio laptop imac tower server cloud pi unknown`. |
| PATCH | `/machine` | `{ name?: string\|null, kind?: string\|null }` | `Machine` | Any authenticated caller. Absent keeps; `null` or `""` clears the override; `unknown` is a valid override. 400 on a bad kind or a name over 64 chars. |
| GET | `/auth/sessions` | — | `{ sessions, isDesktop, currentScope, currentTokenId? }` | Each session may carry `client: { kind, name?, model?, os?, appVersion?, clientId? }` (`kind`: `web desktop ios_app android_app cli unknown`) and `label`. `deviceName` = `label`, else `client.name`, else a kind default. |
| PATCH | `/auth/sessions/:id` | `{ label: string\|null }` | `{ ok }` | Rename a paired device; `null` or `""` clears. `Tauri`/`Cli`/no-auth callers: any session; `Browser`/`Mobile`: own token only (403). 404 unknown id; 400 over 64 chars. |

- The phone's "Name this machine" Save stays local; `PATCH /machine` renames for every client and is for an explicit rename only
- `machineId` is public and not proof of identity: a match may group addresses but must not alone send a token to a new one
- How clients identify themselves and the pairing QR parameters: [Authentication](AUTH.md#client-identity)

### Projects

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/projects` | — | `Project[]` | |
| GET | `/projects/:id/map` | — | `ProjectMapGit` | Bulk per-worktree git facts (`ahead`, `behind`, `forkSha`, `baseWorktreeId`, `mainBranch`, `mainSha`). Unknown project → 404; non-git or per-worktree git errors → 200 with the unknown fields omitted from the JSON (never `null`) and a short row `error`. Includes hidden worktrees. |
| POST | `/projects` | `{ path, name?, prefix? }` | `Project` | **CLI-only.** Browser does not call this. |
| POST | `/projects/:id/resolve-link` | `{ path, cwd? }` | `{status:"ok",rel,kind,size,binary} \| {status:"artifact",path,size} \| {status:"not_found"} \| {status:"outside"}` | 400 invalid path; 404 unknown id/root missing; used by clickable chat links. `artifact` = an absolute / `~/` path outside the root that is a live artifact row of this scope (`path` is canonical absolute); anything else outside stays `outside` |
| POST | `/projects/:id/resolve-refs` | `{ shas: string[] }` (0..20, each `^[0-9a-f]{7,40}$`) | `{commits:{[sha]:fullSha},forge:{provider:"github"\|"gitlab",webUrl}\|null}` | 400 bad/too many shas; 404 unknown id; one `git cat-file --batch-check` for the shas plus one `git remote get-url` for the forge; `commits` has only shas that are commits (absent = not one); `forge` is the `origin` remote when GitHub/GitLab (`webUrl` is `https://`), else `null` (also for projects with no scm); no credentials, no forge API call |
| DELETE | `/projects/:id` | — | `{ ok }` | Cascade: terminates all sessions, removes worktrees, unpins, purges layouts/folders/space members. |
| PATCH | `/projects/:id` | `{ hidden?, icon?: string\|null, iconPlaceholder?: string\|null }` | `{ ok, project }` | All optional (absent keeps, `null` clears). `400 icon_unknown \| icon_not_in_project_root \| icon_invalid`. |
| POST | `/projects/:id/icon` | `{ path?, placeholder?, ifUnset? }` | `{ ok, project }` | `path` and `placeholder` exclusive; `409 icon_already_set` when `ifUnset` and either exists. |
| GET | `/projects/:id/icon` | — | image bytes | Re-checks containment/type/≤512 KB on every read; served with sandbox CSP (`harden()`). |
| PATCH | `/projects/:id/pin` | `{ pinned: boolean }` | `{ ok, pinnedAt }` | `pinnedAt` is set/unset (millisecond ISO on projects/spaces/folders/vibes; legacy epoch-ms on sessions/worktrees — clients must parse both forms); repeating `pinned: true` does not re-stamp. Order comes from `pinned-all`. |
| GET | `/projects/:id/folders` | — | `Folder[]` | Union of used session dirs and pinned folder rows. |
| PUT | `/projects/:id/base-order` | `{ keys: string[] }` | `{ ok }` | Permutes `sortOrder` among the listed keys (`w:<id>`, `s:<id>`, `d:<dir>`; `d:` keys must be listed folders). Listed siblings share one group: `d:` folders of any depth order together (and with `w:` worktrees in a project), while `s:` keys must all share one dir; else `400 order_not_siblings`. `PUT /projects/:id/worktree-order` wraps this. |
| POST | `/open` | `{ path, forceCreate?, as?: "auto"\|"folder"\|"project" }` | `OpenResult` | `409 open_choice_needed`, `400 open_inside_worktree`, `404 no_containing_project`. `as: "folder"` emits `navigate`. |

### Worktrees

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/worktrees` | `?project=<id>` | `Worktree[]` | |
| POST | `/worktrees` | `{ projectId, modeId, branch, baseBranch?, prompt?, channel? }` | `Worktree` | **`branch` required** (validated git-safe; 409 if already exists; sidebar displays it as the worktree's label). `baseBranch` defaults to project default. **Always spawns the main session** atomically. `prompt?` is the user's task message delivered to the agent on first ready. `channel?: "tmux"\|"pty"\|"json"` selects the main agent's execution channel (`json` = agent chat). A `dir` missing from the new checkout is created in it, under the same rules as `POST /sessions`. |
| POST | `/worktrees/:id/resolve-link` | `{ path, cwd? }` | `{status:"ok",rel,kind,size,binary} \| {status:"artifact",path,size} \| {status:"not_found"} \| {status:"outside"}` | 400 invalid path; 404 unknown id/root missing; used by clickable chat links. `artifact` = an absolute / `~/` path outside the root that is a live artifact row of this scope (`path` is canonical absolute); anything else outside stays `outside` |
| POST | `/worktrees/:id/resolve-refs` | `{ shas: string[] }` (0..20, each `^[0-9a-f]{7,40}$`) | `{commits:{[sha]:fullSha},forge:{provider:"github"\|"gitlab",webUrl}\|null}` | 400 bad/too many shas; 404 unknown id; one `git cat-file --batch-check` for the shas plus one `git remote get-url` for the forge; `commits` has only shas that are commits (absent = not one); `forge` is the `origin` remote when GitHub/GitLab (`webUrl` is `https://`), else `null` (also for projects with no scm); no credentials, no forge API call |
| DELETE | `/worktrees/:id` | — | `{ ok }` | Cascade: terminates all sessions, removes the worktree dir. |
| GET | `/worktrees/:id/tree` | `?path=` | `TreeEntry[]` | Lazy-loaded folder; respects `.gitignore`. |
| GET | `/worktrees/:id/file-list` | — | `{ files: string[], truncated: boolean, source: "ripgrep" \| "node" }` | Flat file list for Quick Open / fuzzy search. Uses `rg --files` when available (respects nested `.gitignore`); falls back to a Node walker that reads only the root `.gitignore`. Caps at 100k entries; sets `truncated: true` on overflow. |
| GET | `/worktrees/:id/files/*path` | — | file content | 422 if a text/image file is too large (>50 MB) or a binary is refused. Video (`.mp4` `video/mp4`, `.webm`, `.mov`) is served by byte range: `Accept-Ranges: bytes`, strong `ETag`, `Cache-Control: no-cache` (a re-rendered file keeps its name), `Range` → `206` + `Content-Range` (only open-ended `a-` and suffix `-n` ranges are capped at 8 MB — a shorter 206 with the true `Content-Range`; closed ranges are honoured exactly), matching `If-None-Match` → `304`, `If-Range` honoured (mismatch → full `200`), unsatisfiable → `416` + `Content-Range: bytes */len`, malformed/multi-range → full `200` (streamed in 256 KiB chunks, never buffered). `HEAD` answers with the planned `Content-Length` and reads no bytes. If the file changed between the `ETag` and the open → `412`. Videos return raw bytes at **any size** (no cap); registered out-of-root artifact videos behave the same. The same applies to the project files route and the LSP external-file route (still behind the token / canonicalize / `is_sensitive_path` checks). **ETag:** in-root = `"<len hex>-<mtime ns hex>"`; artifact = `"<ino hex>-<len hex>-<mtime sec hex>.<mtime nsec hex>"` (`vst_artifacts::reader::etag_of`; seconds and nanoseconds stay separate fields). A missing file is a generic `404` (no path in the body). |
| POST | `/worktrees/:id/media-tickets` · `/projects/:id/media-tickets` | `{ path, absolute?: boolean }` | `201 { url: "/api/media/<ticket>", expiresAt }` | For the desktop app's `<video>`, which cannot send a bearer header. Desktop (`Tauri`) token only, or a daemon with no auth (else 403). `path` is what the files route takes (`absolute: true` for an artifact's absolute path). Errors are the files route's own for that path (403/404/410/422…); anything that is not a video → `422 "not a video"`. |
| GET / HEAD | `/media/:ticket` | — | video bytes | **No token**: the ticket is the credential (only `GET`/`HEAD` of this one segment is auth-exempt). Same Range / `ETag` behaviour and read gate as the files route. Refused (403) through a tunnel/proxy or from a non-loopback peer, like the desktop token; unknown or expired → 404. Expires 1 h after last use and 12 h after minting; in memory only (at most 512, oldest dropped); never logged. |
| GET | `/worktrees/:id/diff/*path` | `?scope=local\|branch` | unified diff text | `local` = working tree vs HEAD; `branch` = vs configured base branch. |
| GET | `/worktrees/:id/folders` | — | `Folder[]` | Union of used session dirs and pinned folder rows. |
| PUT | `/worktrees/:id/base-order` | `{ keys: string[] }` | `{ ok }` | Permutes `sortOrder` among the listed keys (`s:<id>`, `d:<dir>`; `d:` keys must be listed folders). `d:` folders of any depth order together; `s:` keys must all share one dir; else `400 order_not_siblings`. |

Project and worktree file/tree/diff/changed-paths/commits routes (and worktree `diffstat`) also accept `?dir=<rel>` (relative to `?submodule=` repo if both are given).

### Folders, Layouts, Spaces & Vibes

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| PATCH | `/folders/pin` · `/folders/hide` | `{ baseKind, baseId, dir, value }` | `Folder` | `400 dir_not_found` only when pinning a folder that is missing on disk, or unpinning/hiding/unhiding a missing dir that has no folder row or session; hiding unpins the folder; repeating the current pin state changes nothing. `Folder` includes the computed, never stored `missing: boolean` (the dir is gone from disk). |
| GET / PUT | `/bases/layout` | `?baseKind=&baseId=&dir=` / `{ rev, clientId, json }` | `{ rev, json }` | `409 rev_conflict`, `400 layout_version`. |
| GET / POST | `/spaces` | `{ name, icon?, members?, layout?, importKey? }` | `Space[]` / `Space` | `201` on create; repeat `importKey` returns `200` with the existing space. |
| GET / PATCH / DELETE | `/spaces/:id` | `{ name?, icon? }` | `Space` / `{ ok }` | Members are returned inside `Space` (there is no `GET /spaces/:id/members`). |
| PATCH | `/spaces/:id/pin` | `{ pinned: boolean }` | `{ ok, pinnedAt }` | |
| POST / DELETE | `/spaces/:id/members` · `.../members/:mid` | `NewSpaceMember` | `{ member, already?, absorbed }` / `{ ok }` | `409 member_via_rule`, `400 space_member_kind_unsupported`. |
| PUT | `/spaces/:id/members/order` | `{ ids: string[] }` | `{ ok }` | |
| POST | `/spaces/:id/open` | `{ newWindow? }` | `{ ok }` | Emits `navigate { spaceId, newWindow }`. |
| GET / POST | `/vibes` | `{ name, icon?, defaultCli, defaultModeId?, defaultModel? }` | `Vibe[]` / `Vibe` | Atomic `~/vibes/<slug>` dir; `409 vibe_folder_taken`. |
| GET / POST / DELETE | `/vibes/:id` | `{ name?, icon?, defaultCli?, defaultModeId?, defaultModel? }` | `Vibe` / `{ ok }` | `Vibe` carries `chatCount` (agents only), `needsYou`, `memoryCount`, `folderFileCount`, `externalPending?`. `GET /vibes/:id/delete-preview` returns chat/memory/folder summary (`chatCount` = active agents only, `runningCount` includes idle). |
| PATCH | `/vibes/:id/pin` · `/vibes/:id/permissions` | `{ pinned }` / `{ permissionChoice }` | `{ ok, pinnedAt }` / `PermissionChangeResult` | Vibe permission tier stored as `permissionLevels('worktree', 'vibe:<id>')`. |
| GET / PUT | `/vibes/:id/about` | `{ text }` | `{ text, hash, externalPending? }` | `PUT` supersedes any external edit, updates `.shadow/`, clears `externalPending`, and emits `vibe:upserted` if the flag changed. |
| GET / POST / PATCH / DELETE | `/vibes/:id/memory` · `.../memory/:entryId` | `{ text }` | `MemoryEntry[]` / `MemoryEntry` | `409 memory_entry_gone`. API writes check hash first, emit `vibe:external` if changed outside (reapplying the op to `.shadow/` while flagged), and emit `vibe:upserted`. |
| GET / PUT / DELETE | `/vibes/:id/topics/:name` | `{ text }` | `VibeTopicSummary[]` / `VibeTopicResponse` | `VibeTopicResponse` includes `externalPending?`. `PUT`/`DELETE` emit `vibe:upserted`; `PUT` supersedes external edits and clears `externalPending`. |
| POST | `/vibes/:id/external/keep` · `/revert` | `{ file }` | `{ ok }` | Clears `externalPending` and resolves `vibe:external` using `.shadow/` copies (revert restores the last version saved via the API), then emits `vibe:upserted`. |
| GET | `/vibes/:id/tree` · `/files/*path` · `/stat/*path` · `/artifacts/:artifactId/stat` | `?path=&showHidden=` (tree) | as the `/projects/:id` routes | Read-only, rooted at the Vibe's working folder (`rust/vst-routes/src/vibe_files.rs`). 403 `access_denied` when the folder is not a real direct child of the vibes root. The tree omits the daemon's own hook files. No git routes. |
| POST | `/vibes/:id/resolve-link` · `/media-tickets` | as the `/projects/:id` routes | same | `WatchScope` `vibe` watches the same folder. |
| GET | `/vibes/:id/artifacts` | — | `{ rev, cap, total, items }` | `/vibes/:id/comment-threads*` returns `400 comments_unsupported_for_vibe`. |
| GET / PUT | `/user/ordered-lists/:scopeKey` | `{ itemIds: string[] }` | `OrderedList` | `scopeKey` in `pinned-all`, `projects`, `spaces`, `vibes`. |

### Artifacts

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/worktrees/:id/artifacts` | — | `{ rev, cap, total, items: ArtifactRow[] }` | 404 `NOT_FOUND` for an unknown worktree. `cap` = 500 per scope; `total` counts hidden rows too. |
| GET | `/projects/:id/artifacts` | — | same | Project scope (direct sessions). |
| POST | `/artifacts` | `{ spawnToken, paths: string[] }` | `{ results: [{ path, artifact?, outsideWorktree?, error?: { code, message } }] }` | Scope from the spawn token (an identity, not a secret; CLI auth authorizes the call). 400 `VALIDATION_ERROR`, 404 `NOT_FOUND` (unknown session), 403 `SESSION_ARCHIVED`, 429 `RATE_LIMITED`. Per-path errors: `ARTIFACT_DENIED`, `ARTIFACT_INELIGIBLE`, `NOT_FOUND`. |
| POST | `/artifacts/assets` | `{ spawnToken, artifactPath, assetPaths: string[] }` (max 1000) | `{ added, alreadyAdded, skippedDenied, overLimit }` | Records assets for an artifact HTML report (`vst artifact add <file> --assets <dir>`). `assetPaths` are absolute paths inside the report's folder; each passes the page-file gates (no dot component below that folder, `is_denied`, web file types, hardened open); denied files are skipped. `alreadyAdded` counts rows that existed, `overLimit` new files left out by the 1,000 cap. Used by `vst-browser` to serve report CSS/JS/images. |
| POST | `/artifacts/:id/pin` | `{ pinned }` | `{ artifact }` | 409 `PIN_LIMIT` (50 per scope), 404 `ARTIFACT_NOT_FOUND`. |
| DELETE | `/artifacts/:id` | — | `{ ok }` | Also clears the pin. 404 `ARTIFACT_NOT_FOUND`. |
| GET | `/artifacts/:id/content` | — | text (`text/plain`, may carry `X-Vst-Truncated-Total`) or image bytes | The only way to read artifact content outside the worktree root. 404 `ARTIFACT_NOT_FOUND` · 410 `ARTIFACT_MISSING` · 403 `ARTIFACT_DENIED`/`ARTIFACT_UNREADABLE` · 415 `ARTIFACT_BINARY` · 422 `ARTIFACT_TOO_LARGE`. Error bodies are `{ error: <CODE>, message }`. |

### In-app browser (`/browser`)

Separate-origin listeners are owned by `vst-browser`; these daemon routes create/control targets and relay agent commands. All paths live under `/api` for CLI callers (`api_path()` adds it). Errors: `400 INVALID_TARGET`, `403 FORBIDDEN`, `404 TARGET_NOT_FOUND`, `409 PORT_CONFLICT`, `409 NO_BROWSER_PANE`, `504 TIMEOUT`.

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| POST | `/browser/targets` | `{ kind: "report" \| "dev", scopeKind: "worktree" \| "project", scopeId, path?, pathKind?: "repo" \| "artifact", url?, clientHost?, open? }` | `BrowserTargetInfo`; for `open: true` on a report `{ kind: "report", queued? }` | Creates/reuses a listener. `BrowserTargetInfo = { targetId, kind, scopeKind, scopeId, port, token, url, bootstrapUrl?, pathPrefix, blockedAssets, allowProject }`. Report targets load `/token/<path>`; dev targets proxy loopback only (`127.0.0.1`/`::1`). 409 `PORT_CONFLICT`. `open: true` emits a `BrowserOpen` and waits up to 2 s for a window to take it; a report then gets no listener. A taken open returns once the page is the current one, or after 3 s. |
| GET | `/browser/targets` | — | `{ targets: BrowserTargetInfo[] }` | Live targets (UI polls `blockedAssets`/`allowProject`). |
| GET | `/browser/targets/:id` | — | `BrowserTargetInfo` | One target, with `contentStamp` (the UI polls it to reload a report). 404 `TARGET_NOT_FOUND`. |
| DELETE | `/browser/targets/:id` | — | `204` | Stops the listener and frees the target. |
| GET | `/browser/local-addresses` | — | `{ addresses: string[] }` | This machine's IPv4 network addresses (LAN, Tailscale). A link to one opens like `localhost`. |
| POST | `/browser/targets/:id/allow-project` | — | `{ allowed: true }` | Widens an in-repo report's folder grant to the scope root (gates still apply). |
| POST | `/browser/targets/:id/add-assets` | `{ paths: string[] }` | `{ added, skippedDenied }` | Records selected blocked report assets on an artifact row. |
| POST | `/browser/opens/take` | `{ scopeKind, scopeId }` | `{ opens: BrowserOpen[] }` | Returns **and removes** the scope's pending opens (the acknowledgement). `BrowserOpen = { openId, scopeKind, scopeId, kind: "dev" \| "report", url?, path?, targetId?, openedBy? }` (`openedBy`: the `x-vst-session` of the opening call; new comments on that page go to it); last one per scope and kind, kept 10 minutes. |
| POST | `/browser/screenshots` | `{ scopeKind, scopeId, pngBase64 }` (decoded PNG ≤ 5 MiB, must start with the PNG signature) | `{ path }` | Saves under `~/.vibe-station/projects/<id>/browser-shots/<uuid>.png`. |
| POST | `/browser/command` | `{ scopeKind?, scopeId?, targetId?, command: BrowserCommandKind }` | `{ requestId, ok, data?: { url?, snapshot?, screenshotPath?, logs?: { seq, level, text }[], value? }, error? }` | CLI → daemon → WS `browser:command` (one connection) → active Browser pane → bridge. `reload`/`back`/`forward`/`url`; `snapshot { selector? }`; `screenshot { refId?, full? }`; `console { level?, since? }`; `click { refId }`; `fill { refId, text }`; `press { key }`; `scroll { refId?, dy? }`; `wait { text?, selector?, url?, timeoutMs? }`; `eval { js }`. 409 `NO_BROWSER_PANE`, 504 `TIMEOUT`. |
| POST | `/browser/command-result` | `{ requestId, ok, data?, error? }` | `{ ok: true }` | UI → daemon correlation reply (the bridge's `vst:cmd-result`). |
| GET | `/__vst_auth` | `?token=<t>&next=<path>` | `302 Location: <next>` + `Set-Cookie: vst_browser_auth_<port>=<t>; HttpOnly; SameSite=Lax; Path=/` | Dev-proxy cookie bootstrap for remote/mobile viewers (top-level, not under `/api`). |

#### Ports and the port tunnel

For a client that reaches this machine's loopback ports through the daemon (the native phone app). How it works and why: [In-app browser §10](IN-APP-BROWSER.md#10-port-tunnel).

| Method | Path | Response | Notes |
|---|---|---|---|
| GET | `/browser/ports` | `{ version: 1, allowed: number[], maxTunnels: 64 }` | This sign-in's allowed ports, ascending. No scan. `404` means an older daemon. |
| PUT | `/browser/ports/:port` | `{ allowed: number[] }` | No body. `400 { error, code: "invalid_port" }` unless 1–65535. `409 { error, code: "port_refused" }` for vibe-station's own ports. Nothing need be listening. |
| DELETE | `/browser/ports/:port` | `{ allowed: number[] }` | Closes this sign-in's open tunnels to the port with `4460`. `400 invalid_port` as above. |
| GET | `/browser/ports/running` | `{ ports: BrowserRunningPort[] }` | What listens on loopback or any address, ascending, one entry per port. |

- Auth is as for other routes. A caller using the cookie needs `x-vst-csrf` on `PUT` and `DELETE`.
- The allowed list lasts as long as the sign-in. It survives an update; a normal daemon restart keeps it only for [saved logins](AUTH.md#session-model). Callers without a session record (CLI, desktop token) lose theirs on an update too.
- With daemon auth off, all callers share one list and one tunnel limit.

`BrowserRunningPort = { port, title?, process?, sessionId?, worktreeId? }`. Absent fields are omitted.

| Field | Meaning |
|---|---|
| `process` | Short program name. Missing when the process cannot be seen (another user's). On macOS such a port may be left out of the list. |
| `sessionId` | `VST_SESSION` of the process or its nearest parent that has one, if that session still exists. |
| `worktreeId` | The session's worktree (a direct or Vibe session has none). Without a session: the worktree holding the process's working folder. |
| `title` | `<title>` of `GET /`, entities decoded, at most 200 characters. Only with a `sessionId`. |

- Left out: ports refused by number, browser listeners (reports too), and a session or worktree port that answers as a vibe-station daemon.
- Ports of other programs are never contacted. So a listed port can still be refused with `409` / `4461`.
- The scan stops after 3 s and then lists what it has; on macOS that is nothing when the port list itself took that long. Callers share one scan. An answer is kept 2 s.

##### `GET /browser/forward?port=N` (WebSocket)

One socket carries one TCP connection to port `N` on this machine's loopback (`127.0.0.1`, then `::1`, 5 s). Open one per connection.

Send `Authorization: Bearer <token>`. A cookie or a token in the address does not count. An `Origin` header, if sent, must pass the daemon's origin check.

Refused before the upgrade (HTTP status):

| Status | Cause |
|---|---|
| `401` | No Bearer token, or a bad, expired or revoked one (also a cookie alone) |
| `403` | Origin not allowed, network access off for a client on another machine, or the desktop token from another machine |
| `400` | `port` missing or not 1–65535 |

After the upgrade the daemon either closes with a code (below) or sends the text frame `{"open":true}`. Send nothing before that frame.

| Direction | Frame | Meaning |
|---|---|---|
| Both | Binary, at most 64 KiB | The connection's bytes, unchanged |
| Both | Text `{"got":<total>}` | Total bytes received and written onward since the tunnel opened |
| Daemon → client | Ping, every 30 s | Answer with a pong |

| Limit | Value | Past it |
|---|---|---|
| Unconfirmed bytes, each direction | 1 MiB | The daemon stops reading the server. A client that sends more gets `1008` |
| Confirmation | Client: at least every 256 KiB. Daemon: each time another 256 KiB is written | Less than 256 KiB may stay unconfirmed for good |
| Binary frame from the client | 64 KiB | `1008` |
| Any message from the client | 1 MiB | A message over it drops the connection **without a close code** |
| Open tunnels | 64 per sign-in, 256 in all | `4429` |
| Silence from the client | Two pings with no frame at all | Dropped without a close code |
| Client not taking a frame | 60 s | Dropped without a close code |

There is no limit on how long a quiet tunnel stays open.

| Close code | Meaning | When |
|---|---|---|
| `4401` | Sign-in revoked or expired | At open or while open |
| `4403` | Network access switched off (clients on another machine) | At open or while open |
| `4429` | Too many tunnels. One counts until its socket is gone, so answer close frames | At open |
| `4461` | vibe-station's own port | At open |
| `4460` | Port not allowed for this sign-in; also a report that was already closed | At open, or when taken back |
| `4462` | Nothing listens, or the report closed while connecting | At open |
| `1008` | The client broke the frame rules (also bad text, or `got` above what was sent) | While open |
| `1000` | The server ended the connection; all its bytes were sent first | While open |
| `1011` | Reading the server failed | While open |

- **Deliver the bytes already received before acting on any close code, also `1011`.** A server that answers early and closes with an upload unread ends as `1011` after its whole answer.
- When the client closes, the daemon closes the server's connection at once. There is no half-close: bytes not yet written to the server are lost.
- If the server stops taking bytes, the daemon stops confirming but still sends the server's answer.
- Answer the daemon's close frame. It waits for that before it lets the connection go.

### Review comments

A **thread** is one pin (where it is, its number, open or resolved); a **message** is one text in it. Sending moves a message `draft -> sending -> sent`; rows never leave. A **send** is one id shared by a queued turn, a scheduled message or a Terminal delivery. Scope twins: `/worktrees/:id/...` and `/projects/:id/...` (direct sessions); a Vibe answers `comments_unsupported_for_vibe`. All under `/api`; bodies are camelCase; wire types in `vst-types/src/comment_threads.rs`. Errors are `{ error: <code>, message, ...detail }`. A turn that carried comments keeps `comments: SentComments { sendId, scopeName, items }` (`scopeName` = branch or project name). Model and state rules: [Comment threads](COMMENTS.md).

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/worktrees/:id/comment-threads` | `?status=open\|all&key=` | `{ threads, nextNumber, resolvedCount, attachedTo, terminalDeliveries, attachByThreadIds }` | Default `open`. `attachByThreadIds: true` = this daemon has `attach-some` (absent on an older one). |
| POST | `/worktrees/:id/comment-threads` | `{ id, target, text, pictureId?, openedBy?, attach?, number? }` | `201 { thread }` (200 on a repeat, with the first text) | 400 `invalid_target`/`unknown_picture`, 422 `invalid_path`, 409 `id_taken`/`cap_reached`, 413 `text_too_long`/`quote_too_long`. |
| GET | `/comment-threads/:id` | — | `{ thread }` | |
| PUT / DELETE | `/comment-threads/:id/draft` | PUT `{ text }` | `{ thread }` / `{ threadDeleted }` | 409 `sending`, `thread_full`. |
| POST | `/comment-threads/:id/replies` | `{ text }` (agent only, `x-vst-session`) | `201 { thread }` | 403 `agent_only`/`wrong_scope`, 404, 409 `not_sent`/`thread_full`, 413 `text_too_long`, 400 `empty_text`. |
| POST | `/comment-threads/:id/resolve` | `{ note? }` (`note` is for agents) | `{ thread }` | 404, 409 `has_draft`/`not_sent`, 403 `wrong_scope` (agent). |
| POST | `/comment-threads/:id/reopen` | — (user only) | `{ thread }` | 404, 403 `user_only`. |
| POST | `/worktrees/:id/comment-threads/attach` | `{ sessionId \| null }` | `{ attachedTo, threadIds }` | Every draft in the scope; 409 `cannot_attach`. |
| POST | `/worktrees/:id/comment-threads/attach-some` | `{ sessionId \| null, threadIds }` | `{ attachedTo, threadIds }` (the ids asked for) | Only those drafts; `null` detaches them. With a session, drafts attached to another session move too. 400 `invalid_target` (empty list, unknown kind), 409 `comments_changed {remaining}` (an id has no draft; nothing is written), 409 `cannot_attach`. Also under `/projects/:id`. |
| POST | `/worktrees/:id/comment-threads/render` | `{ threadIds?, message? }` | `{ text, bytes, count }` | Copy as text. |
| POST / GET | `/worktrees/:id/comment-pictures[/:pictureId]` | png, jpeg or webp, ≤ 10 MB | `{ pictureId, width, height }` / bytes | 400 `invalid_picture`, 413 `picture_too_large`. |
| POST | `/sessions/:id/chat` | `+ threadIds` | existing | Comments don't change delivery (the turn may steer or send now; the steered text carries the block); the message may be empty. 409 `comments_changed {remaining}`, 413 `comments_too_large {limit, unit}`, 403 `not_attached`. |
| POST | `/sessions/:id/chat` | `+ clientMessageId?: string` (1..=64 chars, opaque) | `202` first send, `200` duplicate; same body `{ turnId, queuePosition, delivery? }` | **Idempotent send.** A repeat of the same (session, `clientMessageId`) enqueues/steers nothing and returns the ORIGINAL `turnId` and `delivery` with the turn's CURRENT `queuePosition` (`0` once it runs or is held for editing); the repeat's `message` is ignored (mention and archived checks still run first, so a retry of an accepted send can still get 400/409 for those). A failed first send records nothing. 400 `BAD_REQUEST` on an empty or >64-char id (counted in characters). Echoed as `clientMessageId` on the turn's `user` NormalizedEvent (live `session:message`, `chat:replay`, persisted history, and its `cancelled` row) and on `SessionMeta.queuedTurns[].clientMessageId`; omitted everywhere when the sender sent none. Seen ids live in daemon memory only: ≤256 per session, oldest evicted, lost on restart; a single-session delete forgets that session's ids (a worktree/project delete leaves them to the size bounds). Turns re-created by reset-carry or fork are new turns and carry no id. |
| POST | `/sessions/:id/schedule` | `+ threadIds` | existing | Comments stay `sending` until the fire; cancel or dismiss makes them drafts. A failed row keeps them for Retry. Terminal target over 32 KB: 413 `comments_too_large`. |
| POST | `/sessions/:id/start` | `+ threadIds` | existing | `draftPrompt` may be empty with `threadIds`. 409 `scope_changed` when the promotion would leave the comments' scope (new worktree, another worktree). |
| POST | `/worktrees/:id/terminal-deliveries` | `{ terminalDeliveryId, sessionId, threadIds, message? }` | `202 { delivery }` | Idempotent by `terminalDeliveryId`. 400 `TERMINAL_DELIVERY_UNSUPPORTED` (not a Terminal agent whose CLI takes multi-line pastes), 400 `no_comments`, 409 `delivery_in_flight` (one pending send per session), 409 `comments_changed`/`id_taken`, 413 `comments_too_large`. |
| DELETE | `/terminal-deliveries/:id` | — | `{ ok }` | Stops the job; the comments become drafts. 409 `delivery_pasting` once pasting started, 404 `not_found`. |
| GET | `/sessions/:id/terminal-readiness` | — | `{ readiness: "ready" \| "awaiting_approval" \| "unknown" }` | One bounded (2 s) pane probe; nothing is pasted. |

### Sessions (= Tabs)

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/sessions` | `?worktree=<id>` \| `?project=<id>` \| `?vibeId=<id>` | `Session[]` | |
| POST | `/sessions` | `{ worktreeId \| (target:"direct", projectId) \| (target:"vibe", vibeId), type, modeId?, cli?, model?, dir?, spaceId?, prompt?, channel? }` | `Session` | `type`: `agent` (requires `modeId` or `cli`; `400 mode_cli_mismatch` if both disagree) or `terminal`. `prompt?` (agent only) delivered to the new agent via the plugin's `promptDelivery` mode. `channel?: "tmux"\|"pty"\|"json"` — `json` forces `useTmux=false` and renders as agent chat. With `sourceAgentId`, the parent's `dir` is inherited only in the parent's own worktree (or project without a worktree). A mode inherited from the parent or a Vibe default that was deleted or now uses another CLI is dropped and the CLI kept; a `modeId` the caller sends stays strict. Creating a session or starting a draft in a `dir` that does not exist creates the folder (worktree or project target; never outside the checkout or under `.git`); a file in the way is `400 dir_not_found`. Resume, folder pin/hide and the file routes still require it to exist. |
| DELETE | `/sessions/:id` | — | `{ ok }` | Rejected with 400 for the `m` slot (main is un-closeable). For a JSON session, aborts any active turn + kills its process group before purge. |
| POST | `/sessions/:id/resume` | — | `Session` | Spawns new tmux + plugin's restore command for an `exited` session (re-checks `dir` containment). `404` if the session is deleted while it spawns (also on a channel switch). |
| PATCH | `/sessions/:id/mode` | `{ modeId: string \| null }` | `{ ok, session, appliesOnNextSpawn }` | Allowed in any state; `400 mode_cli_mismatch` if mode CLI differs; no respawn. |
| PATCH | `/sessions/:id/parent` | `{ parentSessionId: string \| null }` | `{ ok, session }` | Cross-home allowed; rejects self, superseded, archived, drafts, terminals, and cycles. |
| POST | `/sessions/:id/viewed` | — | `{ ok, lastViewedAt }` | Server time, monotonic; emits `session:viewed`. |
| POST | `/sessions/:id/undone` | — | `{ ok, session }` | Resumes a `done` session with no message (`400 not_done` otherwise). |
| POST | `/sessions/:id/send` | `{ data, sendEnter?, attachmentIds?, queue? }` | `{ ok }` | **Full-message send**, channel-agnostic: tmux/pty → named paste buffer (`tmux load-buffer -b _vst_send-<sid>` + `paste-buffer -b ... -d`, so it does not stomp on the user's clipboard); json → enqueues/steers a chat turn (steers by default unless `queue: true`). `attachmentIds` json-only — 400 on a tmux/pty target. On a tmux/pty target, empty `data` without `sendEnter` returns 400; empty `data` with `sendEnter` sends Enter only (no paste). Used by CLI (`vst agent send`). There is no `/input` alias; the browser's WS `session:input` (per-keystroke typing) is a separate path. |
| GET | `/sessions/:id/output` | `?lines=<n>` | `{ id, output: string }` | Recent output, channel-agnostic: tmux/pty pane capture, or json assistant prose (bounded by turns, not lines). Default `lines=100`, capped at 10000. Not an event log — see `/sessions/:id/transcript`. |
| GET | `/sessions/:id/spawns` | — | `{ spawns: SpawnRecord[] }` | Agents this session spawned, `spawnedAt` ascending, including those spawned by sessions it replaced (`supersededBy` chain) and ones since deleted (`endedAt` set). An unknown id returns an empty list, not 404. |

### JSON agent chat (`channel: "json"` sessions)

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| POST | `/sessions/:id/chat` | `{ message, attachmentIds?, queue?, mentions?: Mention[] }` | `202 { turnId, queuePosition, delivery? }` | **Always accepted** — never 409. Queued FIFO behind a running turn. 400 on empty message / unknown attachment / invalid mentions (cap 50, ≤1024 B, no control chars); 400 on unknown mention kind; 404 unknown session. **Note:** a request with non-file `mentions` (agent, worktree, project, unknown) never steers; it enqueues (delivery `"queued"`). File-only mentions may steer. |
| POST | `/sessions/:id/chat/queue/:turnId/edit` | — | `EditQueuedResult { turnId, message, attachments, queueIndex, mentions?: Mention[] }` | Withdraws a queued turn into the editing hold (queue-controls). Returns its raw content, attachments, mentions, and queue index. |
| POST | `/sessions/:id/chat/queue/:turnId/resubmit` | `{ edited: boolean, message?, attachmentIds?, mentions?: Mention[], keepComments?: boolean }` | `TurnActionResult { ok, turnId }` | Re-enqueues a held turn after editing. `keepComments: false` drops the turn's comments, which become drafts again (default `true`). When `edited: true`, validates mentions (cap 50, ≤1024 B, no control chars) and updates turn message, attachments, and mentions. |
| POST | `/sessions/:id/chat/stop`<br>`/sessions/:id/chat/stop/:turnId` | — | `StopTurnResult { ok, stopped }` | Aborts the **active** turn (queued turns kept). When `:turnId` is provided, stops only if that turn is currently running (stale turn returns `stopped: false` without aborting newly promoted queued turns). 409 if no JSON agent has run; no-op 200 `{ ok: true, stopped: false }` when only queued turns exist or session is idle. |
| DELETE | `/sessions/:id/chat/queue/:turnId` | — | `{ ok }` | Cancels one not-yet-started queued turn. 404 if not queued. |
| POST | `/sessions/:id/attachments` | `multipart/form-data` `files[]` | `201 { attachments: Attachment[] }` | Saved under `sessionDataDir/uploads/` (outside the checkout). 413 too big; 400 no files. |
| GET | `/sessions/:id/transcript` | `?all=1` \| `?since=` \| `?beforeSeq=&limit=` \| `?aroundSeq=&limit=` \| `?limit=` | see [transcript paging](#transcript-paging) | Normalized history (replay / fallback); only `?all=1` is the full history. **404** if the target session's channel is not `json` (a tmux/pty session has no event log — was previously a convincing empty `200 {events:[]}`). |
| POST | `/sessions/:id/schedule` | `{ message, fireAt, attachmentIds? }` | `202 { id, fireAt }` | **Schedule a message** (text ≤ 64 KB, ≤ 100 pending per session) for later delivery to a Rich Chat (json) session or a Terminal (tmux) agent whose CLI plugin supports terminal delivery (`SupportedCli.supportsTerminalDelivery`; claude today). A Terminal schedule is sanitized, ≤ 32 KB, no attachments, single-line unless the CLI allows multi-line; at fire time the daemon waits until the CLI is provably at its prompt (up to 10 min, never answering approvals), then pastes once and presses Enter. `fireAt` is any RFC 3339 timestamp; it is normalised to UTC (second precision) and must be in the future (400 otherwise; 400 on an archived session). Pending rows are persisted in SQLite, so they survive a daemon restart; anything that came due while the daemon was down is delivered shortly after boot (never dropped for being late). Delivery behaves exactly like the user pressing Send on freshly typed text: steers a running turn when possible, otherwise queues FIFO, and marks the session working. |
| GET | `/sessions/:id/schedule` | — | `{ scheduledSends, scheduledFailed, scheduledSent }` | Schedule snapshot for the strip (both channels). `scheduledSends` rows carry `channel?`, `phase?` (`scheduled`/`waiting`/`pasting`), `commentCount?`, `origin?`; `scheduledFailed` rows carry `failureKind?` (`timed_out`/`agent_exited`/`archived`/`restarted_mid_paste`/`channel_unsupported`/`error`); `scheduledSent` = terminal pastes of the last 10 min (max 3). 404 `NOT_FOUND` for an unknown session. |
| DELETE | `/sessions/:id/schedule/:msgId` | — | `{ ok }` | Cancels (deletes) a pending scheduled message. 404 `TURN_NOT_FOUND` if it isn't pending (or a Rich Chat delivery is already in flight); 409 `ALREADY_DELIVERING` if a Terminal row is mid-paste. A `waiting` Terminal row is cancelled immediately. |
| POST | `/sessions/:id/schedule/:msgId/edit` | `{ fireAt }` | `{ ok }` | Reschedules a pending scheduled message — only the fire time is editable (same `fireAt` rules as create). 404 if not pending / in flight. |
| POST | `/sessions/:id/schedule/:msgId/send-now` | — | `{ ok }` | Delivers a pending scheduled message immediately (same steer-or-queue behaviour). Atomically claims the row, so it cannot double-deliver against the poller. On a delivery failure (e.g. the session was archived) the message is kept as *failed* and the call returns 400 with the reason. |
| POST | `/sessions/:id/schedule/:msgId/retry` | — | `{ ok }` | Re-queues a *failed* scheduled message to fire immediately. 404 if it isn't failed. |
| POST | `/sessions/:id/schedule/:msgId/dismiss` | — | `{ ok }` | Deletes a *failed* scheduled message. 404 if it isn't failed. |
| GET | `/sessions/:id/meta` | — | `SessionMeta` | Latest tokens/model/turn-state/queueDepth; rebuilt from the transcript tail after a restart. Also carries the session's scheduled-send state, authoritative (an empty array clears it; absent on a live `session:meta` means "not carried — keep what you have"): `scheduledSends` (pending, not yet in flight), `scheduledFailed` (`{ id, message, attachments?, fireAt, failureReason }[]`, newest 20 — Retry / Dismiss in the UI) and `scheduledTurnIds` (turn ids that originated from a schedule — the newest 200 — used to badge them in the transcript and mark them in the queued tray). `meta.commands?: { name, description, argumentHint? }[]` is the session's slash-command/skill catalog — the CLI's own ACP `available_commands_update` (full-replace, captured in-turn AND out-of-band) merged per-field with the directories scanned from `skillPaths`: on a name collision ACP wins `description`/`argumentHint`, and directory-only entries are withheld from CLIs whose plugin cannot dispatch them. Absent until either source has answered; `[]` once one has and the catalog is genuinely empty. `meta.plan?: { entries: { content, status, priority? }[], eventId, turnId?, ts, turnsSincePlan }` is the session's current plan (todo list): `status` is `pending` \| `in_progress` \| `completed` \| `cancelled` (a value a client does not know reads as `unknown`), `priority` is `high` \| `medium` \| `low`. It is derived from the newest TOP-LEVEL `plan` transcript row (a row with no `parentToolUseId`; a subagent's plan never becomes `meta.plan`) after the newest live `session_break`, by the one `vst_types::plan_projection` predicate used live, from the last-meta cache and when rebuilding from the transcript; absent when there is no plan or it was cleared (reset, account switch, revert, channel toggle). `turnsSincePlan` is server-owned: the number of distinct top-level user turns (silent and `parentToolUseId` rows never count; a steer shares its turn id) persisted after the plan row — 0 on a fresh plan, one primary-key range count in the store on rebuild, advanced when a user turn is persisted (`session:meta` is sent on that change only); it defaults to 0 when absent (old daemon), and the client then counts its own loaded window. There is no plan route and no plan WS event: it travels inside `session:meta`. |

#### Fork and Revert

Behaviour: [Fork and Revert](FORK-AND-REVERT.md). Shapes: `rust/vst-types/src/rest/revert.rs`, mirrored in `web-ui/src/api/types.ts`. Only the user may call these.

| Method | Path | Query / Body | Returns |
|---|---|---|---|
| POST | `/sessions/:id/fork` | `{ turnId, include: "before" \| "through" }` | `{ session, message?, memory }` |
| GET | `/sessions/:id/revert/preview` | `?turnId=` | `{ turnId, messageText, messagesRemoved, memory, files }` |
| GET | `/sessions/:id/revert/diff` | `?turnId=&path=` | `{ oldText?, newText?, omitted? }` (old = now) |
| POST | `/sessions/:id/revert` | `{ turnId, files: [{ path, verdict }], replacedDraft? }` | `{ revertId, message, memory, filesReverted }` |
| GET | `/sessions/:id/revert/undo/preview` | — | `{ revertId, messagesRestored, files, message, replacedDraft? }` |
| GET | `/sessions/:id/revert/undo/diff` | `?path=` | as `revert/diff` |
| POST | `/sessions/:id/revert/undo` | `{ revertId, files }` | `{ ok }` |

- `files` in a POST are the ticked rows with the verdict the user saw; `[]` leaves every file as it is.
- Errors are `{ error, code }`; `plan_changed` also carries a fresh `preview`.

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request` | the turn is steered, cancelled or queued |
| 403 | `user_only` | the caller is an agent session |
| 404 | `not_found` | unknown session or turn; no change for the diffed path |
| 409 | `not_json`, `archived` | not Rich Chat; archived |
| 409 | `agent_busy`, `tasks_running` | a turn runs or is queued; background tasks or subagents run |
| 409 | `repo_busy` | merge or rebase in progress and files are ticked |
| 409 | `revert_unavailable` | no checkpoint reaches back to this turn |
| 409 | `plan_changed` | a ticked file differs from what was shown |
| 409 | `undo_expired` | not the active revert |
| 409 | `undo_available` | returned by mode, account and channel switches, and by a reset that carries history, while Undo is offered |
| 502 | `fork_failed` | the harness refused; nothing changed |
| 500 | `internal` | anything else |

`SessionMeta` adds `revert?: { fromSeq?, offReason?, undoRevertId? }` (rows with `logSeq >= fromSeq` can be reverted to) and `chatMemory?: "exact" | "approximate"` (live sessions only). The transcript gains kind `revert` with `revertCard`; `text` rows carry `nativeMessageId?`, steered `user` rows `steeredInto?`.

#### Transcript paging

`B` = 300 KB of stored payload (UTF-8 bytes). Only live (non-superseded) rows count. A page is a contiguous `logSeq` range, every non-empty page has at least one row, and one row larger than `B` is sent alone. **Pages may start and end inside a turn**: clients must not assume a page starts at a `user` row, or that a `tool_result`'s `tool_use` is in the window.

| Query | Returns | Bound |
|---|---|---|
| `?all=1` | `{ events }` | none — the whole transcript |
| `?since=<logSeq>` | `{ events, nextSeq, hasMore }` | rows after the cursor up to `B`, no row cap; `nextSeq` = last included `logSeq` |
| `?beforeSeq=<n>&limit=<n>` | `{ events, oldestSeq, hasMore, turnsBefore }` | at least `limit` rows (default 20) when they exist, extended back to the turn start while that fits `B`; may exceed `B` only to return `limit` rows |
| `?aroundSeq=<n>&limit=<turns>` | `{ events, oldestSeq, hasMore, turnsBefore }` | up to `limit` whole turns within `B`; a turn larger than `B` is returned in part, always containing `aroundSeq` |
| no cursor, `?limit=<turns>` (default 20) | `{ events, oldestSeq, hasMore, turnsBefore }` | the newest turns within `B`; a newest turn larger than `B` is cut |

`oldestSeq` is the first included row, `hasMore` says live rows exist before it, and `turnsBefore` counts the user turns whose first `user` row is before it (including a cut turn).

Errors on every schedule route are `{ error, code }`: `BAD_REQUEST`, `ARCHIVED`, `AGENT_EXITED`, `DONE` (409), `TERMINAL_DELIVERY_UNSUPPORTED`, `NOT_SCHEDULABLE`, `NOT_FOUND`, `TURN_NOT_FOUND`, `ALREADY_DELIVERING`. Review refusals on `/schedule` and `/chat` (and `/start`, `/reset`) instead keep the comments-route shape `{ error: <lower-case code>, message, code, ...detail }` (e.g. `comments_changed` + `remaining`, `comments_too_large` + `limit`/`unit`); a store failure is logged and answered as `internal` / `store error`.

WS `session:scheduled` (sent to subscribed connections) carries `scheduledSends`, `scheduledFailed`, `scheduledTurnIds` and `scheduledSent?`; an absent `scheduledSent` means "keep what you have", an empty array clears it.

#### Plan rows (`kind: "plan"`)

A `NormalizedEvent` of `kind: "plan"` is a full snapshot of the agent's todo list: `planEntries: { content, status, priority? }[]` (at most 200 entries, 2,000 chars each) and `text` = `"Plan updated · {done} of {total}"` (absent when empty). `planEntries: []` is a clear. It is persisted only when it differs from the previous plan of the same scope (top level, or one subagent via `parentToolUseId`), is replayed in `chat:replay`/history like any row, and is never rendered in the transcript or treated as a status line. Clients read the current plan from `SessionMeta.plan`, not by scanning rows; a plan row is never a lifecycle input (see `docs/STATUS-INDICATORS.md`).

#### Mentions

- **Mention shape:** `{ kind: "file" | "agent" | "worktree" | "project", id: string, label: string }`.
- **Validation:** at most 50 mentions per turn; `id` and `label` must be non-empty, at most 1024 bytes, and contain NO control characters. Unknown `kind` produces 400 (`unknown mention kind`); stored history containing an unknown kind still loads.
- **Steering:** a turn request carrying any non-file mention (agent/worktree/project, or an unknown kind) never steers; it enqueues FIFO (delivery `"queued"`). File-only mentions may steer and keep their `mentions` sidecar on the stored user row.
- **Plain-text grammar:**
  - `q(x) = x` if `x` matches `/^[^\s"\\]+$/`, else `'"' + x.replace(\ -> \\, " -> \") + '"'`
  - `plain(file) = "@" + q(id)` (e.g. `@src/a.ts`, `@"my dir/a b.ts"`)
  - `plain(agent) = "@agent:" + q(label)`
  - `plain(worktree) = "@worktree:" + q(label)`
  - `plain(project) = "@project:" + q(label)`
  - Sent text (with or without the `mentions[]` sidecar) writes non-file mentions as `plain(m) + ' (id=' + m.id + ')'`, e.g. `@agent:"Fix login" (id=3f2a)`; file mentions stay `@path` (the path is the identity). The id is inlined only if it matches `/^[A-Za-z0-9._:/-]{1,128}$/`; otherwise the suffix is omitted and the id travels only in the sidecar and the `[Mentions:]` block, **on paths that send a sidecar**. Sidecar-less paths (scheduled messages, fork, `DraftComposer` prompt/`draftPrompt`) use `toPlainText`, where an unsafe id is dropped outright. Real ids (UUIDs, slugs) always pass the safe-id check, so this only affects hand-crafted ids. The sidecar is still always sent; old clients simply show the suffix as text.
  - Pairing text spans to sidecar entries is by id first (`(id=X)` binds to the entry with id X, regardless of label); label matching is only the fallback for spans without a suffix (old messages). A suffix whose id is not in the sidecar still renders as a chip from the inline id + label. Mention identity is `{kind, id}`; never resolve by name. Consequence: `fromWire` turns a literal `@agent:x (id=y)` typed as plain text into a chip whenever the message carries any sidecar mention (chips are keyed by id, never by name); this is acceptable.

### Settings & Skills

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/settings` | — | `{ defaultProjectsDir, homeDir, skillPaths, defaultChannelByCli? }` | User settings from `~/.vibe-station/config.json`, with defaults filled in for missing fields (`skillPaths` defaults to `~/.claude/skills` + `~/.gemini/skills`). `defaultChannelByCli` maps a `CliId` to its default-channel override (`{ claude: "tmux" }`) and is omitted when no overrides are set. |
| PATCH | `/settings` | `{ defaultProjectsDir?, skillPaths?, defaultChannelByCli? }` | `{ ok }` | `defaultProjectsDir`/`skillPaths` must be absolute paths — 400 otherwise. `skillPaths` is deduped on write and triggers an immediate rescan + rewatch of the new directory set (awaited, so a following `GET /skills` sees the fresh scan). `defaultChannelByCli` is a **per-key merge**: `{ cli: "tmux"\|"json" }` sets that CLI's override, `{ cli: null }` clears it, and other keys are untouched. Values are limited to `{tmux, json}` (`pty` is rejected, 400); a `json` override for a CLI whose plugin can't run Rich Chat is also rejected (400). |
| GET | `/skills` | — | `{ skills: Skill[], directories: SkillDirectory[] }` | Settings-panel view of the DIRECTORY-scanned user skill catalog (`<dir>/<name>/SKILL.md` under each `skillPaths` entry). `Skill = { name, description, argumentHint?, path }`. **Never returns a 4xx/5xx for a scan problem** — a per-directory outcome is reported in `directories[]` instead: `{ path, skillCount, error?, missing? }`, where `missing: true` (directory absent) is normal for a shipped default whose CLI is not installed and is not an error. The composer's `/` popover does NOT read this route — it reads `SessionMeta.commands`, which is the merged (ACP + directory) view. |

### Harness limits

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/limits` | — | `LimitsSnapshot` | Cached harness subscription-limit snapshot: `{ host, slots: [LimitSlotRef, LimitSlotRef], harnesses: LimitsResult[] }`. `LimitSlotRef = { harness, windowId, accountId? }`; `LimitsResult = { harness, accountId?, status, message: string \| null, asOf, windows[] }`; `LimitWindow = { harness, windowId, accountId?, cadenceMinutes: number \| null, usedPct: number \| null, resetsAt: string \| null, asOf, status, label?: string \| null, dollars?: { limit?, used?, remaining? } \| null }` (the nullable fields before `label` are always present, `null` when unknown; `accountId`, `label` and `dollars` are omitted when absent: `accountId` absent = the CLI's System login, otherwise the named account the result/window was probed under (one `LimitsResult` per harness × account, System first within a harness; a slot persists as `<harness>/<windowId>` or `<harness>/<windowId>@<accountId>`), `label` names a window the UI can't name from `windowId`, `dollars` marks a dollar-denominated bucket whose `usedPct` is its percent of `dollars.limit`) where `status` is `ok \| not_installed \| signed_out \| no_plan_limits \| no_data \| error` (internal `unsupported` harnesses are hidden). A stale (`>5 min`) or never-probed cache kicks a background probe — the fresh value arrives over WS as `limits:updated`. `claude` always lists `five_hour` and `seven_day` (placeholders with `usedPct: null` when the vendor sends null) and adds a window only for other buckets that carry data: model/scope-scoped weekly meters from the vendor's `limits[]` / `model_scoped[]` (id `seven_day:model:<slug>`, e.g. `seven_day:model:fable`, `label` = the vendor display name) and any other `rate_limits` object with a numeric `utilization` (id = slugged key, `label` = prettified key; vendor codenames are opaque and rotate). Ids never contain `/` or `@` (the slot-key separators); a named account gets the same ids, distinguished by `accountId`. `no_plan_limits` is what Claude reports (`rate_limits_available: false`, null `subscription_type`) for a signed-out CLI, an API key, **and** a long-lived `claude setup-token` login (inference-only, no plan attached), so the message names all three and suggests `claude login`. `agy` windows use ids normalized from the vendor's `/usage` bucket ids (currently `gemini_5h`, `gemini_weekly`, `3p_5h`, `3p_weekly`, `gemini_argon_wtu_weekly`; vendor-defined and may change). Each agy probe launches `agy -p "/usage"` (~4 s, no conversation created). |
| POST | `/limits/refresh` | — | `LimitsRefreshResult = { started, retryAfterSecs?, snapshot }` | Awaits the probes (each plugin self-bounds at 20 s). `started:false` + `retryAfterSecs` (1..30) when inside the 30 s cooldown (snapshot = current cache). |
| PUT | `/limits/slots` | `{ slots: [LimitSlotRef, LimitSlotRef] }` (`{ harness, windowId, accountId? }`) | `LimitsSnapshot` | Persists the two pinned slots (scope `limits-slots`), then broadcasts `limits:updated` to all clients. 400 `{ error: "validation_error: …" }` when `slots` length ≠ 2, any harness/windowId empty or containing `/`, or the two slots are identical. |

### Dashboard grouping

Server-owned, revisioned dashboard preference (`vst-daemon/src/dashboard_grouping/`, stored in `shared_prefs` key `dashboardGrouping`; not in `config.json`).

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/dashboard-grouping` | — | `DashboardGroupingDoc { grouping: "agents" \| "worktrees", revision, updatedAt, clientId }` | An absent row reads as `worktrees` / `0` / `null` / `null` (nulls are always serialized). A daemon without the route answers the SPA HTML (200) or 404: clients treat a non-OK or non-JSON reply as "unsupported". |
| PUT | `/dashboard-grouping` | `{ grouping, clientId }` | `DashboardGroupingDoc` | `revision` +1 only on a real change (an equal value changes nothing and broadcasts nothing). 400 `{ code: "bad_grouping" \| "bad_client_id", message }` (`grouping` must be `agents`/`worktrees`; `clientId` 1..=64 bytes); 500 `store_error`. |
| GET | `/dashboard-layout` | — | `DashboardLayoutDoc { expandedWorktrees: string[], hiddenDirectAgentProjects: string[], hideDirectAgentsOnHome: bool, revision, updatedAt, clientId }` | `hiddenDirectAgentProjects` holds the projects whose project-dashboard "Show direct agents" filter is unchecked; `hideDirectAgentsOnHome` is Home's own filter (one flag for the whole Home list). The two are independent. An absent row reads as `[]` / `[]` / `false` / `0` / `null` / `null` (nulls are always serialized); a stored row from before `hideDirectAgentsOnHome` reads it as `false`. Clients treat a non-OK or non-JSON reply as "unsupported". |
| PUT | `/dashboard-layout` | `{ clientId, expandWorktrees?: string[], collapseWorktrees?: string[], hideDirectAgentProjects?: string[], showDirectAgentProjects?: string[], hideDirectAgentsOnHome?: bool }` | `DashboardLayoutDoc` | PATCH-style merge under one owner lock; prunes against live worktree and project ids on every write (unknown `expandWorktrees` / `hideDirectAgentProjects` ids ignored). `revision` +1 only on a real change (no-op patch = same doc, no event). 400 `{ code: "bad_client_id" \| "empty_patch" \| "conflicting_ids" \| "too_many_ids" \| "bad_id", message }`; 500 `store_error`. |

### Modes

| Method | Path | Query / Body | Returns | Notes |
|---|---|---|---|---|
| GET | `/supported-clis` | — | `SupportedCli[]` | One entry per known CLI. `SupportedCli = { id, defaultModel, supportsJson, supportsTerminalDelivery, supportsTerminalComments, importsNativeHistory, supportsJsonToTerminalResume, detected, starterBundleNames, usingFallbackOnly, defaultChannel, defaultChannelOverridden }`. `supportsTerminalComments` is `true` when Terminal delivery accepts multi-line pastes; it gates Send-to-Terminal for review comments. `defaultChannel` is the CLI's **effective** default execution channel (a `defaultChannelByCli` override if set, else the plugin's own default: `json` for claude/cursor/opencode/omp, `tmux` for agy/pi). `defaultChannelOverridden` is `true` when `defaultChannel` reflects a user override rather than the plugin's hardwired default. |
| GET | `/modes` | — | `Mode[]` | Max 10 per user. |
| POST | `/modes` | `{ name, cli, context, presetId? }` | `Mode` | 409 on duplicate name. |
| PUT | `/modes/:id` | `{ name?, context? }` | `Mode` | `cli` is **immutable** post-create (cli switch would invalidate every session that's already running this mode). |
| DELETE | `/modes/:id` | — | `{ ok }` | 409 if any session currently references this mode. Caller must terminate those sessions first. |

### MCP server

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/mcp` | — | `{ status, canManage }` |
| POST | `/api/mcp/enable` | `{ kind, hostname?, tunnelToken?, customUrl?, port? }` | `McpStatus` |
| POST | `/api/mcp/disable`, `/api/mcp/retry` | — / `{ tunnelToken?, port? }` | `McpStatus` |
| POST | `/api/mcp/sign-in` | — | `{ loginUrl }` |
| POST | `/api/mcp/connect-code` | `{ access }` | `{ code, expiresAt }`; 409 while MCP is off |
| DELETE | `/api/mcp/connect-code` | — | `McpStatus` |
| PATCH, DELETE | `/api/mcp/apps/:clientId` | `{ access }` / — | `McpStatus` |

- Enable, disable, retry, sign-in and the connect code are local-only; these and every change are refused (403) for the CLI token and agent calls.
- Changes arrive as `{ type: "mcp:changed", status }` on `/ws` (full snapshot).
- `/api/internal/mcp/*` is for the `mcp-serve` child only. The public app-facing routes are in [MCP server](MCP.md#public-routes-everything-else-is-404).

### Error codes

| Status | Meaning | Body shape |
|---|---|---|
| 400 | Validation error | `{ error, details }` |
| 404 | Entity not found | `{ error }` |
| 409 | Conflict (duplicate name or prefix) | `{ error, conflictWith }` |
| 422 | File too large / binary refused / preview unavailable | `{ error, reason }` |
| 500 | Internal | `{ error }` |

---

## WebSocket — `/ws`

One connection per browser tab. JSON text frames. Same-origin endpoint.

Two distinct subscription models multiplexed on one socket:
1. **State subscription** (`subscribe`) — receive lifecycle and broadcast events for chosen sessions.
2. **Output stream** (`session:open` / `session:close`) — actively stream pty bytes for a session and accept its keystrokes/resize. Independent of state subscription so a background tab can stay subscribed to state changes without paying the bandwidth cost of output.
3. **File / tree watching** (`file:watch`, `tree:watch`) — push notifications when a watched file or tree mutates on disk. v1 server impl uses `chokidar` with `ignore` for gitignore. Falls back to client-side ETag polling for filesystems where chokidar is unreliable (NFS, SMB, certain Docker mounts).

### Stream attach / scrollback / backpressure

When the client sends `session:open { sessionId, cols, rows }`:
1. Server attaches to the tmux pane (or rejects with `session:error`).
2. Server emits `session:opened { sessionId }`.
3. **Server immediately emits a `session:output` containing `tmux capture-pane -p -S -10000 -e`** — last ~10k lines of scrollback, ANSI-preserving. Without this xterm.js renders blank until the next byte. The client should `term.write()` this chunk just like any other.
4. Then live output streams as `session:output` frames.

Backpressure: if the server's WS write buffer exceeds ~1 MB queued (slow consumer), it disconnects with WS close code `1009 (Message Too Big)`. Client reconnects + re-opens to recover. v1 does not implement application-level flow control.

### Client → Server

| Event | Payload sketch | Purpose |
|---|---|---|
| `subscribe` | `{ sessionIds: [] }` | Receive **state** events (lifecycle, structural) for these sessions. |
| `unsubscribe` | `{ sessionIds: [] }` | |
| `session:open` | `{ sessionId, cols, rows }` | Start streaming **output** for this session; declare initial pty size. |
| `session:input` | `{ sessionId, data }` | Keystrokes → pty stdin. |
| `session:resize` | `{ sessionId, cols, rows }` | Viewport changed → server applies `TIOCSWINSZ`. |
| `session:close` | `{ sessionId }` | Stop streaming output (state subscription unaffected). |
| `file:watch` | `{ worktreeId, path, scope? }` | Watch one file (preview pane just opened it). |
| `file:unwatch` | `{ worktreeId, path }` | |
| `tree:watch` | `{ worktreeId, path?, scope? }` | Watch tree under `path` (default = worktree root). |
| `tree:unwatch` | `{ worktreeId, path? }` | |
| `chat:open` | `{ sessionId, sinceSeq? }` | Subscribe to a JSON session's normalized event stream → triggers a `chat:replay` + initial `session:meta`. |
| `chat:close` | `{ sessionId }` | Unsubscribe from the JSON event stream. |
| `browser:pane-focus` | `{ targetId, scopeKind, scopeId, active }` | Register/clear which open Browser pane receives `browser:command` (cleared on disconnect). |
| `ping` | — | Server replies `pong`. |

`scope` is `"worktree"` (default), `"project"` or `"vibe"`; `worktreeId` then carries the project or Vibe id.

### Server → Client — per-session (subscribers / open streams, high-frequency)

| Event | Payload sketch | Purpose |
|---|---|---|
| `session:created` | `{ sessionId, worktreeId?, type, mode?, snapshot? }` | Also delivered when daemon auto-creates main. `snapshot` carries `projectId`, `vibeId`, `dir`, `cli`, `modelOverride`, `lastTurnEndedAt`, `lastViewedAt`, etc. |
| `session:updated` | `{ sessionId, modeId?: string \| null, ... }` | `modeId: null` is explicitly emitted when mode is cleared (tri-state). |
| `session:state` | `{ sessionId, state, reason? }` | `state`: `not_started \| working \| idle \| done \| exited`. |
| `session:opened` | `{ sessionId }` | Stream attached after `session:open`. |
| `session:output` | `{ sessionId, chunk }` | Streaming pty bytes. Encoding TBD (utf8 vs base64-fallback). |
| `session:exited` | `{ sessionId, exitCode? }` | Triggers UI Resume banner. |
| `session:resumed` | `{ sessionId, restoredFromHistory }` | Emitted after `POST /sessions/:id/resume`. |
| `session:deleted` | `{ sessionId }` | |
| `session:error` | `{ sessionId, message }` | Attach / stream failure. |
| `chat:replay` | `{ sessionId, events: NormalizedEvent[], oldestSeq?, hasMore?, nextSeq? }` | Tail frame (`hasMore`/`oldestSeq` set) on `chat:open`, or a delta (rows after the cursor up to 300 KB of payload, no row cap, no `hasMore`) when `sinceSeq` was given; a delta that does not fit is answered with a tail frame. A page may start and end inside a turn — see [transcript paging](#transcript-paging). |
| `session:message` | `{ sessionId, event: NormalizedEvent }` | One live normalized JSON-chat event (user/thinking/text/tool_use/tool_result/result/error). |
| `session:meta` | `{ sessionId, meta: SessionMeta }` | JSON-chat usage/model/turn-state/queueDepth update. Also fires on a `commands_update` (and only on that event kind, including out-of-band before turn 1) so the composer's skill catalog stays current. |

### Server → Client — file / tree (file or tree watchers only)

| Event | Payload sketch | Purpose |
|---|---|---|
| `file:changed` | `{ worktreeId, path }` | File contents changed → client refetches via REST. |
| `file:deleted` | `{ worktreeId, path }` | File removed. |
| `tree:changed` | `{ worktreeId, path, kind, from?, to? }` | `kind`: `added \| deleted \| renamed`. `from/to` filled for renames. |

Coalescing: server debounces rapid changes (~200ms) so 5 saves in a burst → 1 event. Watchers torn down automatically on socket disconnect.

### Server → Client — broadcast (all clients, low-frequency)

| Event | Payload sketch |
|---|---|
| `project:created` | `{ project }` |
| `project:updated` | `{ project }` |
| `project:deleted` | `{ projectId }` |
| `worktree:created` | `{ worktree }` |
| `worktree:deleted` | `{ worktreeId }` |
| `folder:changed` | `{ folder }` |
| `base:layout` | `{ baseKind, baseId, dir, rev, clientId }` |
| `space:upserted` | `{ space }` |
| `space:deleted` | `{ spaceId }` |
| `space:members` | `{ spaceId, rev, members }` |
| `vibe:upserted` | `{ vibe }` |
| `vibe:deleted` | `{ vibeId }` | No guaranteed order relative to per-chat `session:deleted` events. |
| `vibe:external` | `{ vibeId, file, changedLines, previous? }` | No file watcher; external edits are detected on the next read or write (keep/revert clears `externalPending`). |
| `session:viewed` | `{ sessionId, lastViewedAt }` | |
| `session:history_changed` | `{ sessionId, removedTurnIds, reload }` (Revert: drop those turns. Undo: `reload`, load the chat again) |
| `session:activity` | `{ sessionId, lastActivityAt, lastLine?, lastTool?, lastTurnEndedAt? }` | `lastLine` (also on the REST session, where `null` or `""` = none): first plain-text line of the Rich Chat agent's latest message, at most 200 chars. Absent = unchanged, `""` = cleared. Never log it. |
| `navigate` | `{ projectId?, worktreeId?, dir?, spaceId?, newWindow }` | `/open` 3 s replay sends `newWindow: false`. |
| `orderedList:updated` | `{ scopeKey, itemIds, updatedAt }` (`scopeKey` in `pinned-all`, `projects`, `spaces`, `vibes`) |
| `mode:created` | `{ mode }` |
| `mode:updated` | `{ mode }` |
| `mode:deleted` | `{ modeId }` |
| `limits:updated` | `{ limits: LimitsSnapshot }` |
| `artifact:upserted` | `{ scopeKind, scopeId, rev, rows: (ArtifactRow & { created })[] }` (batched) |
| `artifact:removed` | `{ scopeKind, scopeId, rev, ids, reason: "cap" \| "removed" \| "merged" }` |
| `comment-threads:changed` | `{ scopeKind, scopeId, upserted: CommentThread[], deleted: string[] }` (whole threads, coalesced ~250 ms per scope; refetch on `ws:open` / `ws:resync`) |
| `terminal-delivery:updated` | `{ delivery: TerminalDelivery }` (`state`: `waiting` \| `pasting` \| `sent` \| `timed_out` \| `failed` \| `cancelled`; global, not subscription-gated) |
| `browser:command` | `{ requestId, targetId, command, args }` — sent to the one connection that focused the Browser pane last (replies via REST `POST /browser/command-result`) |
| `browser:open` | `BrowserOpen` `{ openId, scopeKind, scopeId, kind, url?, path?, targetId?, openedBy? }` — a window showing the scope takes it with `POST /browser/opens/take` |
| `dashboard-grouping:changed` | `{ grouping, revision, updatedAt, clientId }` (all connections, only on a real change; clients keep the highest `revision` and ignore their own `clientId` echo) |
| `dashboard-layout:changed` | `{ expandedWorktrees, hiddenDirectAgentProjects, hideDirectAgentsOnHome, revision, updatedAt, clientId }` (all connections, only on a real change; GC writes carry `clientId: null`; clients keep the highest `revision` and ignore their own `clientId` echo) |
| `ws:resync` | — (event fan-out lagged: refetch every loaded artifact scope) |
| `pong` | — |
| `machine:updated` | `{ machine: Machine }` (override set or cleared, or detection landed) |
| `auth:session_updated` | `{ tokenId, client?, label?, deviceName? }` (identity only; an omitted field means the row no longer has it) |

---

## Conventions

| Topic | Rule |
|---|---|
| Path params | `:id` = single segment; `*path` = any remaining segments (URL-encoded client-side). |
| Slot identifiers | `m` (main, fixed first), `a{n}` (additional agent), `t{n}` (terminal). `n` series monotonic per worktree per type. |
| ID alphabet | `[a-zA-Z0-9_-]`; project IDs additionally allow `.`. |
| Event scoping | Per-session events go to subscribers only; structural events broadcast to all. |
| Draft prompt | `draftPrompt` (REST, camelCase; `draft_prompt` in stored records) is **draft-form** text: it may contain `{@kind ["id","label"]}` mention tokens and `{/skill}` tokens exactly as typed in the composer. It is converted to plain text + `mentions` (wire form) only when the draft is started (`POST /sessions/:id/start`); consumers other than the web UI composer must not treat it as plain prompt text. |
| User-message text (skill grammar) | Every user-authored message string a client sends — chat `message` (`POST /sessions/:id/chat`, `/send` `data`, queue `resubmit`), session/worktree/project create `prompt`, scheduled-message text, and the prompt a draft is started with (`draftPrompt`-derived) — is in **skill grammar** ("wire text"): in plain text `\` -> `\\` and `{` -> `\{`, plus `{/name args}` skill tokens. The daemon converts it to plain agent-facing text **exactly once, at the point of delivery to the agent** (Rich Chat turn run, including instant and queued-head steer; tmux/pty launch prompts; `/send` to a terminal). Rich Chat resolves skill tokens against the catalog; terminal deliveries have no skill directive, so they flatten each `{/name args}` token to `/name args` exactly as Rich Chat does for an unresolved token; stored, echoed, queued and edit-returned text stays in wire form, which clients re-hydrate with `fromWire`/`parseSkillSegments`. Raw senders (old CLIs, old mobile versions, ad-hoc scripts) that send unescaped text get any `\\` / `\{` sequences in it un-escaped (a lone `\d` is unchanged); the `vst` CLI escapes its own `--prompt`/`--file`/`send` text (including `POST /sessions/:id/reset` `prompt`, which is wire form; `handoffText` there is PLAIN text and is escaped by the daemon when it joins the new session's prompt). The `carry=transcript` export un-escapes user rows to plain text for the agent that reads it. Version skew: a new CLI against an old daemon shows the agent `\\` / `\{` (the old daemon does not un-escape); an old CLI against a new daemon only has literal `\\` / `\{` sequences collapsed. Daemon-generated text that enters the same pipeline (notice turns, handoff instruction/summary) is escaped by the daemon before it is enqueued. |
| Auth | None in v1. v1.1 adds `Authorization: Bearer <token>` on REST + token on WS handshake. |

---

## CLI — every REST route lives under `/api`; the CLI must prefix every path with it

**Files:** `rust/vst-daemon/src/server.rs` (`.nest("/api", api)`) · `rust/vst-cli/src/client.rs` (`api_path`)

### The invariant

The daemon mounts REST routes under `/api`. Exactly four protocol and bootstrap endpoints stay at
the root: `/health`, `/mobile-auth`, `/ws` and `/continue`. An unmatched root GET
can return SPA HTML with status 200. Without a UI, the fallback returns 404.

This bit us for real: every `vst-cli` call site built its request path root-relative (`"/sessions"`,
`"/worktrees"`, …) with no `/api` prefix anywhere, so every CLI command — including `vst session create` and
`vst worktree create`, which is literally how an agent following `skill/SKILL.md` spawns a subagent — silently
200'd against the SPA HTML instead of hitting its route. Worse, `client.rs`'s old response parsing swallowed
the real "this isn't JSON" error and replaced it with `serde_json::from_value(Value::Null)`, which then failed
with the misleading `invalid type: null, expected a sequence` — nothing in that message points at routing, so
an agent hitting it reasonably (but wrongly) suspects DB/daemon corruption instead. `vst doctor`/`vst status`
still reported "Daemon is running" throughout, because `/health` is one of the root routes that *does*
work, masking the outage from the one diagnostic an agent would naturally reach for.

The fix: `client.rs` has a single `api_path()` helper that every `daemon_request*` call routes through, which
prefixes `/api` onto anything except `ROOT_PATHS` (`/health`, `/mobile-auth`, `/ws` — three, not the daemon's
four root routes above, since the CLI itself never requests `/continue`; it's browser-opened only).
**Do not add `/api` at individual call sites** —
if a new CLI command needs a new route, add the route under `.nest("/api", ...)` in `server.rs` as usual and
call it root-relative from the CLI; `api_path()` handles the prefix.

### What to watch for

- **A non-2xx-looking response that still parses as valid JSON `null` is not proof of success.** If you ever
  need to loosen `client.rs`'s JSON-parse error again (e.g. to special-case another status code), keep it
  narrow — the whole point of surfacing the real parse error (status + content-type + body snippet) is so a
  routing/prefix mismatch like this one fails loudly instead of masquerading as a deserialization bug three
  layers away from the actual cause.
- **Mock servers in `vst-cli/tests/*.rs` must mount their routes under `/api/...`** to match what
  `daemon_request_with_base` actually requests (except `/health`, which stays at root) — a contract test with
  an unprefixed mock route will pass while encoding the wrong convention, which is exactly how this shipped
  undetected.
- **`vst doctor`/`preflight()` only prove `/health` works**, not that the rest of the API is reachable. Don't
  treat "daemon is running" as evidence that `vst session create`/`vst worktree create`/etc. will work.

---

## Draft promotion (`POST /sessions/:id/start`) — the HTTP response must be self-sufficient, not just the WS broadcast

**Files:** `rust/vst-routes/src/sessions.rs` (the `/sessions/:id/start` handler) · `web-ui/src/components/draft/DraftComposer.tsx`

### The invariant

When a draft is promoted to a live session, the web-ui navigates off the **HTTP response** of `startDraft` synchronously — it does not, and must not have to, wait for the corresponding `worktree:created`/`session:updated` WS broadcasts to be processed first. Those broadcasts exist for OTHER connected clients (other tabs, other devices); the client that made the request already has a perfectly good response to use immediately.

Two bugs shipped from forgetting this:

- The brand-new-worktree branch's response only ever included `worktreeId`, not the worktree record itself. The caller had no way to register the worktree in its own store without waiting on the `worktree:created` broadcast — which could lose the race against the client's own navigation (reconnect, event ordering), leaving the pane blank until a manual refresh re-fetched everything over REST.
- The already-existing-worktree branch (entryPoint `"tab"`, or `"worktree"` + `worktreeChoice: "existing"`) didn't return `worktreeId` in its response AT ALL. The caller saw `worktreeId: undefined` and fell through to the direct-session `/session/:id` route instead of `/worktree/:id`, even though the session was now living inside a worktree.

Return the worktree ID and record for a new worktree, only the ID for an existing worktree,
and neither for a direct start. `DraftComposer.tsx` applies the response before navigating.
See [first-turn ownership](agent-guide/views/session-start.md#start-response--live-pane).

### What to watch for

- **A new `/start`-like promotion path:** if the client needs to know about a worktree/session/anything-else right after the call succeeds, put it in the response body — don't make the client wait on a WS broadcast for data the server already has in hand while building the reply.
- **`serializeWorktree(projectId, worktree)` needs the worktree's REAL `sessions` array to compute `mainSessionId` correctly.** The brand-new-worktree branch builds its `WorktreeRecord` with `sessions: []` (via `buildSessions: () => []`) and only attaches the real session afterward via `mutateProject` — serializing the original (still-empty) object gives `mainSessionId: null` in both the HTTP response and the `worktree:created` broadcast. Serialize `{ ...worktree, sessions: [theRealSession] }`, not the pre-mutation object.

## Open files — the event says who changed the list

`POST`/`DELETE /worktrees|projects/:id/open-files` accept an optional `clientId`, echoed on `openFiles:changed`. The web
UI sends it; the CLI does not. An event without one (`vst files open`/`close`, or an older daemon) is a CLI change and
is the only kind that changes another window's tabs; UI changes reach other windows through the shared layout.
