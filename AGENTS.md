# Agent / Coding Guidelines

Accumulated lessons from bugs that were painful to diagnose. Read before touching the listed areas.

Some guides record historical `daemon/src/…` and `cli/…` paths. Check the equivalent under `rust/` for the current contract and preserve the invariant it enforces.

## Use this index

Open each Where reference matching a relevant When tag once, regardless of skill choice. Read the parts relevant to your task and include System architecture for every new feature. Use the listed skills as starting points, choose applicable skills based on the task, session context and harness preferences, and invoke them independently or together.
If no optional skill fits, proceed with the matching guides and source. Explore other relevant sources as needed. If a reference is stale or unavailable, use current evidence and label unchecked findings.
For legacy `AGENTS.md` section citations, search the original heading in `docs/`.

## Rules

- Use **vibekit** for SDLC work. Run `/sdlc` for workflows and keep plans and state in `.vibekit/feature-plans/`.
- Give each state field one writer and keep harness-specific behavior in `AgentPlugin`. For new work, default to one owner per feature, one-way dependencies, thin routes and server-pushed client state. Record justified deviations in the PRD or plan.
- Mirror Rust REST/WS type changes in `web-ui/src/api/types.ts` in the same commit. Keep persisted data backwards-compatible.
- Use vendor binaries or documented APIs and bound external probes. Isolate unstable parsing in one tolerant, fixture-tested file per vendor surface. Leave vendor credentials, keychains, tokens and config alone. Store user-entered account API keys in a managed `0600` file and inject them only via spawn-time env. Exclude keys from API responses, logs, argv and `Debug`.
- Update the status matrix in the same commit as changes to status values, colors, glyphs, PR mappings or dashboard bucketing.
- Prefer Docker for daemon checks. If Docker is down, start it or ask before switching. Isolate a native daemon's `HOME`, verify a free port, and capture its PID. Stop processes you started by verified PID only. Guard daemon-spawning tests and run them inside Docker/CI with opt-in.
- Run the no-auth development sandbox only on trusted networks.

## Knowledge

| Who | Where | What | When |
| --- | --- | --- | --- |
| System overview | [vibe-station system map](docs/agent-guide/system-map.md) | session start, runtime, workspace data, CI, release | investigate, plan |
| System architecture | [Architecture](docs/ARCHITECTURE.md#architecture--modular-contained-boring-read-before-adding-any-feature) | crates, wiring, ownership, pollers, wire types | investigate, plan, api, content-access |
| CLI and REST contracts | [vibe-station — API Contract](docs/API-CONTRACT.md#cli--every-rest-route-lives-under-api-the-cli-must-prefix-every-path-with-it) | `/api` prefix, CLI mocks, draft promotion | api, session-start |
| Workspace layout | [Workspace layout](docs/agent-guide/workspace-layout.md) | terminal pane mounting, tools rail, actions chip, dashboard layout | workspace, terminal, status, preview |
| Session status | [Status indicators — the two-axis matrix](docs/STATUS-INDICATORS.md) | pane state reads, lifecycle, PR state, dots, buckets, terminal reaper | status |
| Harness integrations | [Agent plugins](docs/PLUGINS.md) | plugin methods, harness onboarding, history import, user skills, L1 prompt | harness, accounts |
| Agent accounts | [Multi-account — the mental map](docs/MULTI-ACCOUNT.md) | spawn env, sign-in, limits, keys, switching | accounts, session-start |
| Channel and ACP | [Rich Chat over ACP](docs/RICH-CHAT-ACP.md) | agy setup, channel naming, ACP transport, resume IDs | harness, composer, chat-navigation |
| Terminal runtime | [Terminal streaming and delivery](docs/agent-guide/terminal-runtime.md) | socket locks, PTY streams, tmux scheduling, paste safety | terminal, review-delivery |
| Content previews | [File previews and content boundaries](docs/agent-guide/content-preview.md) | HTML rendering, sandbox, artifact reads, LSP peeks, scroll map | content-access, preview |
| Workspace state | [Workspace state and reconnect](docs/agent-guide/views/workspace-state.md) | session snapshots, shared drafts, dashboard persistence | workspace |
| Composer and sends | [Composing and delivering messages](docs/agent-guide/composing-messages.md) | composer draft sync, mentions, inline reviews, scheduled sends | composer, session-start, review-delivery |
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
