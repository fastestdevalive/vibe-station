# Terminal streaming

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## Pane lifecycle → WebSocket subscription

- **Open** — A pane sends `session:open` with `sessionId`. `WsConnection::with_session_lock` holds the connection's session key through stale-stream teardown, attach and registration. [P/open handler](../../../rust/vst-ws/src/handlers/session_open.rs) · [P/WebSocket contract](../../../rust/vst-types/src/ws.rs)
- **Fullscreen** — Keep the mounted terminal at the same React position and change its wrapper CSS. A remount sends `session:close` followed by a fresh open and can expose a stream race. [P/Layout](../../../web-ui/src/components/layout/Layout.tsx) · [Workspace layout](../workspace-layout.md#terminal--never-unmount-terminalpane-during-ui-transitions)

## PTY stream → browser pane

- **Output and detach** — The stream forwards `session:output {sessionId, chunk}`. Close detaches under the same keyed lock. Diagnose double echo by comparing clients for one connection and session. Separate browser tabs may each attach one client. [P/close handler](../../../rust/vst-ws/src/handlers/session_close.rs) · [P/connection tests](../../../rust/vst-ws/tests/connection.rs)
- **Scheduled input** — After a previous delivery's Enter, require a changed pane and a three-second gap before counting readiness. Paste to the exact tmux target after two consecutive Ready reads. Unknown or approval resets the count. Attach success only establishes output streaming. [Terminal delivery safety](../terminal-runtime.md#terminal-delivery-safety--scheduled-pastes-into-a-tmux-agent) · [Review comment delivery](review-delivery.md)
