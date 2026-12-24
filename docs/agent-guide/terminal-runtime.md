# Terminal streaming and delivery

[Agent / Coding Guidelines](../../AGENTS.md)

---

## WebSocket — serialize session:open / session:close per (connection, sessionId)

**Current files:** `rust/vst-ws/src/connection.rs` (`WsConnection::with_session_lock`) · `rust/vst-ws/src/handlers/session_open.rs` · `rust/vst-ws/src/handlers/session_close.rs`

> The TypeScript example below records the original race and lock scope.

### The invariant

`session:open` and `session:close` for the **same `(connection, sessionId)` pair** MUST be serialized. The `socket.on("message", async …)` dispatcher does NOT serialize concurrent handlers — it awaits each handler independently, so a close immediately followed by an open run interleaved.

A terminal remount fires `session:close` then `session:open` back-to-back. Without serialization both handlers park at their respective `await stream.detach` / `await stream.attach` calls concurrently. Both `open` calls can get past the stale-stream check before either registers its new stream, so both spawn a `tmux attach-session` client. Only the last is registered in `openStreams`; the orphaned client keeps forwarding tmux pane output to `conn.send` → browser receives duplicate ("double") echo.

### The mechanism: `WSConnection.withSessionLock`

`connection.ts` holds a per-session promise-chain lock (`sessionLocks: Map<string, Promise<void>>`). Wrap every `session:open` and `session:close` handler body with it:

```ts
export function handleSessionOpen(conn, msg): Promise<void> {
  return conn.withSessionLock(msg.sessionId, () => openSessionLocked(conn, msg));
}
// same shape for handleSessionClose
```

Keep the **entire** handler body — including the `await stream.attach` park point — inside the `fn` passed to `withSessionLock`. Moving the attach outside defeats the purpose.

The lock is scoped to one `WSConnection`. Two browser tabs legitimately hold two tmux clients (one per connection), so never serialize across connections.

### What to watch for

- **New open/close-like handlers:** any handler that calls `stream.attach()` or `stream.detach()` must be wrapped with `conn.withSessionLock`.
- **Don't move attach outside the lock:** the race occurs precisely because `attach` is an async park point. Splitting into "register then attach" outside the lock recreates the bug.
- **Symptom if violated:** `tmux list-clients -t <session>` shows >1 client for a single browser → duplicated ("double") echo that a page refresh temporarily clears.
- **Multiple devices are legitimate:** `tmux attach-session` deliberately has no `-d`, so >1 client on a session is normal when several connections (devices/tabs) are open; `-d` force-detached the other device ("[detached]"). The "one stream" rule below is per connection only.
- **Invariant:** for any `(conn, sessionId)`, at most one `TmuxOutputStream` should be live (i.e., have a non-killed PTY) at any moment. The stale-stream teardown in `sessionOpen.ts` reinforces this but only works reliably once the lock prevents interleaving across the attach await.

---

## Terminal delivery safety — scheduled pastes into a tmux agent

**Files:** `rust/vst-review/src/delivery/{mod,probe,sanitize}.rs` · `rust/vst-proc/src/tmux.rs` · `rust/vst-agents/src/plugin.rs` (`terminal_delivery`, `terminal_readiness`)

- **Stdin buffer only.** Text reaches tmux through a named buffer fed on stdin (`paste_buffer`/`paste_buffer_with`); never write a `/tmp` buffer file.
- **Exact targets.** Address tmux as `=name:`; a bare `-t name` prefix-matches another session.
- **Never answer approvals.** `AwaitingApproval`/`Unknown` keep waiting (then fail `timed_out`); the job never sends keys to dismiss a dialog.
- **Agent `/send` guard.** When an agent caller (`X-Vst-Session`) runs `POST /sessions/:id/send` targeting a Terminal agent on Ask (launched in Ask or resolving to Ask) whose pane currently shows `AwaitingApproval` (via `capture_screen` + `pane_cursor` + `plugin.terminal_readiness()`), the daemon refuses with 409 `AWAITING_APPROVAL` and performs no paste and no Enter. Human sends and Auto-approve targets are unchanged.
- **The probe lives in the plugin.** `terminal_readiness(pane)` and `terminal_delivery()` are `AgentPlugin` methods (default `Unknown`/`None`); `vst-review` is CLI-agnostic and gets them by injected closure.
- **Sanitize every body.** `sanitize_paste_text` strips C0/C1/bidi/zero-width, and normalises CR. Delivery rejects sanitized bodies over 32 KiB. Multiline requires `caps.multiline_ok`.
- **One in flight per session.** Per-session FIFO; the 10-minute timeout starts when a job heads its queue.
- **`deliveryPhase` is set only by `vst-review`** (`waiting`/`pasting`); store transitions clear it.
- **Every terminal transition of a `channel='tmux'` row goes through `TerminalDeliveryHandle`** (sent, failed, cancelled, re-armed, gone: job, poller, cancel route, session delete, boot recovery) so the outcome observer fires exactly once. A direct store write skips it.
- **Not serialized with jobs:** the immediate `/input` paste and the handoff paste. They share the pane but not the FIFO.
