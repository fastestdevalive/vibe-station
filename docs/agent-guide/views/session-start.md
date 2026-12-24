# Draft to live session

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## DraftComposer or CLI → API router

- **CLI request** — Root-relative command path → `api_path()` → `/api/…`, except the CLI's explicit root routes. An unmatched GET can return HTTP 200 with SPA HTML. Inspect the JSON parse error and content type. [P/CLI client](../../../rust/vst-cli/src/client.rs) · [P/daemon router](../../../rust/vst-daemon/src/server.rs)
- **Draft request** — `sessionId` + `draftConfig` → `POST /api/sessions/:id/start` → the session service selects a direct session, existing worktree or new worktree. A rejected non-Git project takes the composer to its Git recovery dialog. [P/session service](../../../rust/vst-routes/src/sessions.rs) · [P/DraftComposer](../../../web-ui/src/components/draft/DraftComposer.tsx)

## Start response → live pane

- **Navigation** — `worktreeId` chooses the workspace. A new `worktree` payload hydrates `useServerStore` before navigation. Other clients learn through WebSocket events. Find the [draft promotion contract](../../API-CONTRACT.md#draft-promotion-post-sessionsidstart--the-http-response-must-be-self-sufficient-not-just-the-ws-broadcast). [P/DraftComposer](../../../web-ui/src/components/draft/DraftComposer.tsx)
- **First turn** — `threadIds` sends first-turn ownership to the daemon, which begins the send before spawn and cancels it if the spawn fails. A regular Rich Chat start sets `skipAutoTurn` and sends through `sendJsonFirstTurn` after the start response. The pane still derives its live state from the session key. [P/DraftComposer](../../../web-ui/src/components/draft/DraftComposer.tsx) · [Rich Chat handoff](rich-chat.md)
