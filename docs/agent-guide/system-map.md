# vibe-station system map

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[Agent / Coding Guidelines](../../AGENTS.md#knowledge)

## Session runtime

DraftComposer `POST /api/sessions/:id/start` → direct or worktree pane → ACP `session/prompt` with the ACP session ID or WebSocket `session:open` with the VST session ID → transcript events or PTY chunks.

- [Draft to live session](views/session-start.md) — request `sessionId` → direct pane, existing worktree by ID, or new worktree from the returned record.
- [Rich Chat turn and transcript](views/rich-chat.md) — `POST /api/sessions/:id/chat` → ACP `session/prompt` → persisted transcript rows.
- [Terminal streaming](views/terminal-streaming.md) — `session:open` + connection ID → locked attach → `session:output`.
- [Review comment delivery](views/review-delivery.md) — thread ids → one `sendId` (queued turn, schedule or Terminal) → sent, or drafts again.

## Workspace state and content

- [Workspace state and reconnect](views/workspace-state.md) — `ws:open` → session, draft and dashboard-layout snapshots + live patches → pane, dashboard and composer state.
- [File access and rendering](views/content-access.md) — worktree path, `artifactId` or LSP peek token → gated bytes → file or sandboxed HTML preview.

## Remote control

- [MCP server](../MCP.md) — app request → `mcp-serve` → `/api/internal/mcp/*` → access gate → session services → tool result.

## Change verification

- [Local checks and CI](views/change-verification.md) — worktree or commit SHA → local gates or a path-filtered GitHub check → result for the tested revision.

## Platform release

- [Publishing and installing releases](views/platform-releases.md) — `refs/tags/v<semver>` → signed `SHA256SUMS` → GitHub assets → verified asset bytes on install.
