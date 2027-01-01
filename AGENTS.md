# Agent / Coding Guidelines

Accumulated lessons from bugs that were painful to diagnose. Read before touching the listed areas.

Some guides record historical `daemon/src/…` and `cli/…` paths. Check the equivalent under `rust/` for the current contract and preserve the invariant it enforces.

## Use this index

When planning or implementing, read the relevant indexed references for each matching When tag; for every feature also read [Architecture](docs/ARCHITECTURE.md#architecture--modular-contained-boring-read-before-adding-any-feature). Choose applicable skills independently or together; if none fits, use the guides and source. If a guide is stale, follow current source and label unchecked findings. Code comments citing "AGENTS.md § <heading>" refer to sections now in `docs/`; find them with `rg -n -F '## <heading>' docs`. Tag meanings: [index rules](docs/agent-guide/index-rules.md#tags).

## Rules

- Never log message, draft or comment bodies. See [draft sync](docs/agent-guide/composing-messages.md#draft-text-sync--server-owned-composer-draft-text-one-owner-pushed-live) and [review comments](docs/agent-guide/composing-messages.md#review-comments--threads-stay-a-send-moves-their-state).
- Resolve pane status as `sessionStates[id] ?? session.state`, never `.lifecycleState`. See [pane status](docs/STATUS-INDICATORS.md#session-status-in-a-pane--always-sessionstatesid--sessionstate-never-sessionlifecyclestate).
- Never remount `TerminalPane` during UI transitions. See [terminal invariant](docs/agent-guide/workspace-layout.md#terminal--never-unmount-terminalpane-during-ui-transitions).
- Use “Rich Chat” in the UI and `json` in code. See [terminology](docs/RICH-CHAT-ACP.md#ui-terminology--rich-chat-in-the-ui-json-in-the-code).
- Never add `/api` at CLI call sites; `api_path()` prefixes it. See [CLI contract](docs/API-CONTRACT.md#cli--every-rest-route-lives-under-api-the-cli-must-prefix-every-path-with-it).
- Never give an HTML preview iframe `allow-scripts` or `allow-same-origin`; untrusted HTML reaches an iframe only through `buildHtmlSrcdoc`. Named exception: `PageFrame` frames a separate `vst-browser` listener origin (never the UI origin) with its own sandbox; `HtmlView` stays locked to `HTML_IFRAME_SANDBOX`. See [HTML rendering](docs/agent-guide/content-preview.md#html-rendering--untrusted-html-only-enters-an-iframe-via-htmldocumentbuildhtmlsrcdoc).
- tmux delivery never answers approval prompts. See [terminal delivery](docs/agent-guide/terminal-runtime.md#terminal-delivery-safety--scheduled-pastes-into-a-tmux-agent).
- Stop processes you started by verified PID only, never by name or pattern (`pkill`, `killall`); prefer the Docker sandbox for daemon checks. See [process safety](docs/agent-guide/development-sandbox.md#killing-processes-you-started--by-pid-only-never-by-name).
- Daemon-spawning tests are gated and guarded, and run only in Docker/CI. See [native-daemon tests](docs/agent-guide/development-sandbox.md#tests-that-start-a-real-binary--dockerci-only-always-behind-the-guard).
- Update the status matrix in the same commit as any status value, colour, glyph, PR-mapping or bucket change. See [status rule](docs/STATUS-INDICATORS.md#rule-a-status-change-is-a-two-file-change).
- Mirror Rust REST/WS type changes in `web-ui/src/api/types.ts` in the same commit; keep persisted data backwards-compatible. See [data flow](docs/ARCHITECTURE.md#data-flow--contracts).
- One writer per state field; CLI-specific logic only in `AgentPlugin`. See [architecture](docs/ARCHITECTURE.md#architecture--modular-contained-boring-read-before-adding-any-feature) and [agent plugin](docs/PLUGINS.md#agent-plugin--all-cli-specific-logic-lives-in-the-plugin-nowhere-else).
- Never read vendor credential files or keychains, reuse tokens, or edit users' CLI config; keep typed account API keys (the one documented exception) out of responses, logs, argv and `Debug`. See [data flow](docs/ARCHITECTURE.md#data-flow--contracts).
- Run the no-auth dev sandbox only on trusted networks. See [dev sandboxes](docs/agent-guide/development-sandbox.md#docker-dev-sandboxes--two-different-tools-dont-conflate-them).

## Knowledge

| Who | Where | What | When |
| --- | --- | --- | --- |
| System overview | [vibe-station system map](docs/agent-guide/system-map.md) | session start, runtime, workspace data, CI, release | investigate, plan |
| System architecture | [Architecture](docs/ARCHITECTURE.md#architecture--modular-contained-boring-read-before-adding-any-feature) | crates, wiring, ownership, pollers, wire types | investigate, plan, api, content-access |
| CLI and REST contracts | [vibe-station — API Contract](docs/API-CONTRACT.md#cli--every-rest-route-lives-under-api-the-cli-must-prefix-every-path-with-it) | CLI prefix, mocks, draft promotion | api, session-start |
| Workspace layout | [Workspace layout](docs/agent-guide/workspace-layout.md) | terminal mounting, tools rail, actions chip, Map view, dashboard | workspace, terminal, status, preview |
| Remote control | [MCP server](docs/MCP.md) | public process, app OAuth, access levels, tools, address options | api, investigate, plan |
| Session status | [Status indicators — the two-axis matrix](docs/STATUS-INDICATORS.md) | pane state, lifecycle, PR state, dots, buckets | status |
| Harness integrations | [Agent plugins](docs/PLUGINS.md) | plugin methods, harness onboarding, history import, user skills, L1 prompt | harness, accounts |
| Agent accounts | [Multi-account — the mental map](docs/MULTI-ACCOUNT.md) | spawn env, sign-in, limits, keys, switching | accounts, session-start |
| Channel and ACP | [Rich Chat over ACP](docs/RICH-CHAT-ACP.md) | channel naming, ACP transport, resume IDs | harness, composer, chat-navigation |
| Fork and Revert | [Fork and Revert](docs/FORK-AND-REVERT.md) | file checkpoints, verdicts, revert order, crash recovery, chat memory | harness, api, chat-navigation |
| Agent permissions | [Agent permissions](docs/AGENT-PERMISSIONS.md) | ask vs auto-approve, per-harness support, ACP permission requests, inheritance, carry-over | harness, session-start |
| Agent trust and caller identity | [Security: agent trust and caller identity](docs/SECURITY.md) | what Ask does not protect, caller identification, caller-from-process TODO | api, harness |
| Terminal runtime | [Terminal streaming and delivery](docs/agent-guide/terminal-runtime.md) | socket locks, PTY streams, tmux delivery | terminal, review-delivery |
| Devices | [Devices](docs/DEVICES.md#devices) | emulators/simulators, who is driving, `vst device`, video socket | api, preview |
| Content previews | [File previews and content boundaries](docs/agent-guide/content-preview.md) | HTML sandbox, artifact reads, LSP peeks | content-access, preview |
| Workspace state | [Workspace state and reconnect](docs/agent-guide/views/workspace-state.md) | session snapshots, shared drafts, dashboard persistence | workspace |
| Composer and sends | [Composing and delivering messages](docs/agent-guide/composing-messages.md) | draft sync, mentions, review comments, sends | composer, session-start, review-delivery |
| Comment threads | [Comment threads](docs/COMMENTS.md) | threads, send states, agent pick, data import, overlay kit | review-delivery, composer, api, preview |
| Transcript navigation | [Transcript search and navigation](docs/agent-guide/transcript-navigation.md) | transcript search, find overlays, turn outline, indexing | chat-navigation |
| Index maintenance | [Agent guide index rules](docs/agent-guide/index-rules.md) | records, tags, fallbacks, link check | agent-guide |

## SDLC processes

| Who | Where | What | When |
| --- | --- | --- | --- |
| vibekit workflow | [vibekit SDLC](docs/agent-guide/vibekit.md) | PRD, plan, implementation, verification, review, resume | plan, test, agent-guide |
| Local development environment | [Development sandboxes and process safety](docs/agent-guide/development-sandbox.md) | dev sandbox, native-daemon tests, seeds, process cleanup | test, build |
| Change verification | [Local checks and CI](docs/agent-guide/views/change-verification.md) | local CI, Rust gates, path filters, desktop workflow | test, pipeline |
| Build and runtime configuration | [Architecture](docs/ARCHITECTURE.md#build--run-modes) | development, sidecar, production package | build |
| Platform release | [Publishing and installing releases](docs/agent-guide/views/platform-releases.md) | tag preflight, packaging, asset signing, install verification | pipeline, release |
| Release notes authoring | [Release notes format](docs/RELEASE-NOTES.md) | notes, version tags, publishing | release |
| Release screenshot generation | [Screenshots](docs/screenshots/README.md#release-notes-screenshots) | release captures, image paths | release |
