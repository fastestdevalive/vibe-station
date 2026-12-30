#!/usr/bin/env node
// Minimal fake ACP agent for tests — NDJSON JSON-RPC over stdio.
// Behavior is driven by env vars so tests can exercise different paths
// without spawning a real CLI:
//   FAKE_ACP_MODE=normal (default) — initialize/session/new/session/prompt all succeed,
//     streaming one agent_message_chunk before resolving with stopReason "end_turn".
//   FAKE_ACP_MODE=cancel — session/prompt hangs until it receives session/cancel,
//     then resolves with stopReason "cancelled".
//   FAKE_ACP_MODE=exit_before_ready — exits immediately without responding to anything.
//   FAKE_ACP_MODE=no_load_session — initialize does not advertise loadSession.
//   FAKE_ACP_MODE=hang — never responds to ANYTHING (simulates a wedged adapter, 4.T2).
//   FAKE_ACP_MODE=bg_terminal — the FIRST session/prompt starts a host-managed
//     background terminal (client-side `terminal/create`) and then hangs until
//     session/cancel, resolving "cancelled"; every LATER prompt resolves
//     "end_turn" immediately. Models "a turn that backgrounded a dev server is
//     interrupted, and the next turn runs on the same connection" (1.T6).
//   FAKE_ACP_MODE=permission_request — session/prompt sends a
//     session/request_permission client-request (offering reject_once,
//     allow_once, allow_always in that order) before resolving; the daemon's
//     outcome is sent as an agent_message_chunk ("selected:<optionId>" or
//     "cancelled") followed by stopReason "end_turn".
//   FAKE_ACP_MODE=permission_request_reject_only — same, but every offered
//     option is reject-kind (no allow_once/allow_always at all) — asserts the
//     daemon cancels rather than ever "selecting" a rejection as an approval.
//   FAKE_ACP_MODE=permission_request_allow_always_only — offers reject_once
//     and allow_always (no allow_once) — asserts fallback to allow_always.
//   FAKE_ACP_MODE=permission_request_switch_mode — toolCall.kind = "switch_mode"
//     with reject_once, allow_once, allow_always — asserts switch_mode still
//     prefers allow_always.
//   FAKE_ACP_MODE=prompt_hang — initialize/session/new succeed normally, but
//     session/prompt NEVER responds and ignores session/cancel too (unlike
//     "cancel" mode) — simulates a connection that looks alive (child process
//     still running) but has stopped answering, so the per-request timeout
//     (not process death) must be what eventually rejects the turn.
//   FAKE_ACP_MODE=prompt_stream_then_hang — session/prompt sends a
//     session/update notification every PROMPT_STREAM_INTERVAL_MS (default
//     30ms) for PROMPT_STREAM_COUNT updates (default 5), then goes silent
//     forever without ever responding or observing session/cancel. Models an
//     agent that is actively streaming (so an IDLE timeout must NOT fire
//     while updates keep arriving) and then genuinely hangs (so it must
//     eventually fire once updates stop).
//   FAKE_ACP_MODE=tool_open_then_silent — session/prompt sends a tool_call
//     (in_progress), stays silent TOOL_SILENT_MS (default 400), then sends
//     tool_call_update completed and resolves end_turn.
//   FAKE_ACP_MODE=tool_open_forever — tool_call (in_progress) then silence
//     forever; never answers the prompt (even after session/cancel).
//   FAKE_ACP_MODE=silent_no_tool — no updates, never answers the prompt.
//   PROMPT_LOG_FILE (any mode) — append each session/prompt's first text block.
//   CANCEL_OUT_FILE (any mode) — append a line per received session/cancel.
//   FAKE_ACP_MODE=wait_then_kill — session/prompt starts a never-exiting host
//     terminal, sends `terminal/wait_for_exit` and then, with the wait still
//     pending, `terminal/kill`. Resolves end_turn once both are answered.
//   FAKE_ACP_MODE=cancel_awaited_terminal — session/prompt starts a background
//     and a foreground host terminal in grok 1.0.112's order: a
//     `terminal/wait_for_exit` on BOTH, then `_x.ai/task_backgrounded` naming
//     the background one and its completed tool_call_update. Appends "waiting"
//     to TERM_OUT_FILE. session/cancel sends no terminal/kill. When the
//     foreground wait answers, it appends `waited <exit code>`, and 500ms later
//     `background <running|exited>` (exited if its wait answered or
//     terminal/output says so) and ends the turn `cancelled`.
//     FAKE_BG_FORM=timeout sends the notification in grok's timeout form
//     instead: the background terminal runs `/bin/bash -lc 'sleep 300'`, and
//     `task_id` is a tool-call id with `command`/`cwd` naming it.
//     FAKE_BG_FORM=timeout_same also runs the foreground as that same command.
//   FAKE_ACP_MODE=steering_supported — initialize includes _meta.steering.supported=true;
//     session/prompt behaves like normal mode.
//   FAKE_ACP_MODE=steering_method_not_found — _session/steering returns a
//     JSON-RPC method-not-found error (-32601); everything else behaves normally.
//   FAKE_ACP_MODE=echo_meta — on every session/new and session/load, write the
//     `_meta` field exactly as it arrived on the wire to the file named by
//     META_OUT_FILE, as `{ hasMeta, meta }`. The file is ALWAYS written (with
//     hasMeta:false when `_meta` was omitted) so tests can assert absence
//     positively rather than relying on a missing file.
//   PROMPT_META_OUT_FILE (any mode) — the `_meta` of the last session/prompt,
//     `null` when there was none.
//   META_LOG_FILE (any mode) — append one JSON line per session/new and
//     session/load, `{ method, meta }`, so a test sees every round, not just
//     the last.
//   SESSION_NEW_DELAY_MS (any mode) — answer session/new only after this many
//     ms (its _meta is recorded on arrival), to hold setup open.
//   ENV_ECHO_VAR + ENV_OUT_FILE (any mode) — on every session/new and
//     session/load, write `{ value }` (the spawn-time value of the env var
//     named by ENV_ECHO_VAR, or null) to ENV_OUT_FILE.
//   FAKE_ACP_MODE=whole_file_diff — like normal, but session/prompt first sends a
//     pending `tool_call` with no content followed by a `tool_call_update` whose
//     content is one `diff` whose oldText AND newText are the ENTIRE 120-line
//     file (two changed lines) — the shape opencode v2 actually sends. Lets a
//     test drive the live ACP path (adapter → run_turn_acp → normalize) and
//     assert the daemon keeps only the changed hunks with real line numbers
//     (normalize::tool_diffs_from_content) on the ToolResult branch.
//   FAKE_ACP_MODE=usage_update — like normal, but session/prompt first sends a
//     mid-turn `usage_update` session/update (used/size/cost from
//     FAKE_ACP_USAGE_USED / FAKE_ACP_USAGE_SIZE / FAKE_ACP_USAGE_COST_USD,
//     defaults 12000/200000/0.5) before the agent_message_chunk, so a test can
//     exercise the mid-turn context-window path (normalize → Usage event →
//     events.rs merge) end to end.
//   FAKE_ACP_MODE=model_options — session/new AND session/load results carry a
//     `category: "model"` select in `configOptions` (ids m-a, m-b; currentValue
//     m-b) so a test can assert both calls report the model list + current model.
//   FAKE_ACP_MODE=replay_on_load — before answering `session/load`, send 2
//     `session/update` agent_message_chunk notifications (modelling the adapter
//     replaying history as part of load). The out-of-band sink is attached only
//     AFTER load, so these must NOT be delivered to it (2.T1).
//   FAKE_ACP_MODE=out_of_band — session/prompt behaves like normal mode, but
//     AFTER resolving it sends one more `session/update` agent_message_chunk
//     notification 200ms later. Models an agent that keeps working after its
//     prompt ended, so the update arrives with no prompt in flight and must be
//     routed to the out-of-band sink (2.T2).
//   FAKE_ACP_MODE=unknown_update — like normal, but session/prompt first sends a
//     `session/update` whose `sessionUpdate` is `async_task_spawned` (a variant
//     the vendored adapter 0.98.0 emits only to a client that lists `asyncTasks`
//     in `_meta.jetbrains.air.capabilities`, which the daemon does not). The typed
//     handler cannot parse it; the turn and the connection must survive (F6).
//   FAKE_ACP_MODE=raw_sdk_tasks — like normal, but session/prompt first sends `_claude/sdkMessage`
//     ext notifications (the messages in the capture file RAW_SDK_CAPTURE, produced by
//     scripts/claude-acp-raw-harness from the REAL adapter) for the current session,
//     interleaved with a `session/update` chunk; plus one for a DIFFERENT sessionId and one
//     whose params exceed 64 KiB. Both extras must be dropped by the connection.
//     Without RAW_SDK_CAPTURE a single built-in message is used.
//   FAKE_ACP_MODE=steering_strict — steering supported; every session/prompt holds for
//     STEER_PROMPT_MS (default 400; the FIRST prompt for STEER_FIRST_MS, default 20)
//     and `_session/steering` answers `outcome: "injected"` only while a prompt is
//     active (else `promptRequired`), after STEER_DELAY_MS (default 0). The first
//     STEER_REJECT_FIRST (default 0) requests get `promptRequired`. Each injected
//     steer's text is appended, one per line, to STEER_OUT_FILE when set.
//   FAKE_ACP_MODE=one_prompt_strict — models opencode: a second session/prompt while one
//     is still active is rejected with "Session already has an active ACP prompt". The
//     first prompt hangs until session/cancel, then takes CANCEL_UNWIND_MS (default 300)
//     to unwind before resolving "cancelled"; later prompts resolve end_turn at once.
//   FAKE_ACP_MODE=artifact_writes — session/prompt replays claude-shaped tool calls
//     (artifact capture, plan 03 phase 3): a `Write` of the relative path
//     `docs/plan.md` (empty pending tool_call, a mid-call update carrying the
//     location, a final `completed` update with none), a `Write` of `docs/failed.md`
//     that ends `failed`, and a kind=read call; then end_turn.
//   FAKE_ACP_MODE=fs_write — session/prompt sends an agent->client
//     `fs/write_text_file` request for FAKE_FS_WRITE_PATH (absolute), waits for the
//     response and, when FAKE_FS_WRITE_TOOLCALL=1, ALSO reports the same path as a
//     completed kind=edit tool call, then end_turn.
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const mode = process.env.FAKE_ACP_MODE ?? "normal";

if (mode === "exit_before_ready") {
  process.exit(1);
}
if (mode === "hang") {
  // Never respond, never exit — the connect/initialize timeout must fire.
  // (Don't wire up the readline handler below at all — even parsing/ignoring
  // input would still risk an accidental response path.)
  setInterval(() => {}, 60_000);
} else {
  setupNormalHandlers();
}

function setupNormalHandlers() {
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionId = "fake-session-1";
let cancelRequested = false;
let promptCount = 0;
let steerCount = 0;
let promptActive = false;
let nextClientReqId = 1000;

const modelConfigOptions = () =>
  mode === "model_options"
    ? [{
        id: "model", name: "Model", category: "model", type: "select", currentValue: "m-b",
        options: [{ value: "m-a", name: "A" }, { value: "m-b", name: "B" }],
      }]
    : undefined;

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

// echo_meta mode: record the `_meta` of a session/new|load request exactly as
// it arrived, so a test can assert both its contents and its absence.
function recordMeta(params, method) {
  if (process.env.META_LOG_FILE) {
    appendFileSync(process.env.META_LOG_FILE, JSON.stringify({ method, meta: params?._meta ?? null }) + "\n");
  }
  // Any mode: record the value of env var ENV_ECHO_VAR this process was
  // spawned with, so a test can assert on the adapter's launch env.
  if (process.env.ENV_ECHO_VAR && process.env.ENV_OUT_FILE) {
    writeFileSync(process.env.ENV_OUT_FILE, JSON.stringify({ value: process.env[process.env.ENV_ECHO_VAR] ?? null }));
  }
  if (mode !== "echo_meta" || !process.env.META_OUT_FILE) return;
  const meta = params?._meta;
  writeFileSync(process.env.META_OUT_FILE, JSON.stringify({ hasMeta: meta !== undefined, meta: meta ?? null }));
}

// Maps a client-request id we sent to a callback for its eventual response —
// used by permission_request mode to observe what the daemon auto-selected.
const pendingClientRequests = new Map();

let contextProbeCount = 0;
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // A RESPONSE to one of our own agent→client requests: dispatch to whoever
  // is waiting on it (permission_request mode), else ignore the payload
  // (terminal/create — we only care that the daemon now owns the child).
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = pendingClientRequests.get(msg.id);
    if (cb) {
      pendingClientRequests.delete(msg.id);
      cb(msg);
    }
    return;
  }
  if (msg.method === "_x.ai/session/info") {
    if (process.env.CONTEXT_OUT_FILE && (mode === "grok_context_timeout" || mode === "grok_context_missing")) appendFileSync(process.env.CONTEXT_OUT_FILE, "probe\n");
    if (mode === "grok_context_timeout") return;
    if (mode === "grok_context_missing") {
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const count = contextProbeCount++;
    const used = mode === "grok_context_zero" && count > 0 ? 0 : (count === 0 ? 123 : 456);
    if (process.env.CONTEXT_OUT_FILE) appendFileSync(process.env.CONTEXT_OUT_FILE, `probe:${used}/256000\n`);
    if (mode === "grok_context_delayed" && count > 0) {
      const timer = setInterval(() => {
        if (existsSync(process.env.CONTEXT_RELEASE_FILE)) {
          clearInterval(timer);
          write({ jsonrpc: "2.0", id: msg.id, result: { result: { context: { used, total: 256000 } } } });
        }
      }, 10);
      setTimeout(() => clearInterval(timer), 5000);
      return;
    }
    write({ jsonrpc: "2.0", id: msg.id, result: { result: { context: { used, total: 256000 } } } });
    return;
  }
  if (msg.method === "initialize") {
    // Record exactly what the daemon sent, unconditionally, so a test can
    // assert on the REAL do_initialize() call site's wire shape rather than
    // re-serializing the builder in isolation.
    if (process.env.CLIENT_CAPS_OUT_FILE) {
      writeFileSync(process.env.CLIENT_CAPS_OUT_FILE, JSON.stringify(msg.params?.clientCapabilities ?? null));
    }
    const result = { protocolVersion: 1, agentCapabilities: { loadSession: mode !== "no_load_session" } };
    if (mode === "steering_supported" || mode === "steering_strict" || mode === "steering_method_not_found" || mode === "permission_cuj") {
      result._meta = { steering: { supported: mode !== "steering_method_not_found" } };
    }
    write({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (process.env.CONFIG_LOG_FILE) {
      appendFileSync(process.env.CONFIG_LOG_FILE, JSON.stringify({ configId: msg.params?.configId, value: msg.params?.value }) + "\n");
    }
    write({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    return;
  }
  if (msg.method === "session/new") {
    recordMeta(msg.params, "session/new");
    const modes = mode === "permission_cuj" ? { currentModeId: "bypassPermissions", availableModes: [] } : undefined;
    const answer = () => write({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: modelConfigOptions(), modes } });
    const delay = Number(process.env.SESSION_NEW_DELAY_MS ?? 0);
    if (delay > 0) setTimeout(answer, delay);
    else answer();
    return;
  }
  // Appends this process's pid to FORK_PID_FILE; FORK_ERROR refuses instead.
  if (msg.method === "session/fork") {
    if (process.env.FORK_PID_FILE) {
      appendFileSync(process.env.FORK_PID_FILE, `${process.pid}\n`);
    }
    if (process.env.FORK_ERROR) {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: process.env.FORK_ERROR },
      });
    } else {
      write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "forked-1" } });
    }
    return;
  }

  if (msg.method === "session/load") {
    if (mode === "grok_context_resume" && process.env.CONTEXT_OUT_FILE) {
      appendFileSync(process.env.CONTEXT_OUT_FILE, "load\n");
    }
    if (msg.params.sessionId === "fail-me") {
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -1, message: "no such session" } });
    } else {
      recordMeta(msg.params, "session/load");
      // replay_on_load: replay the history as notifications BEFORE answering
      // the load request — the sink is attached only after load returns.
      if (mode === "replay_on_load") {
        for (let i = 0; i < 2; i++) {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `replay ${i}` } } },
          });
        }
        // The history also contains a finished write: replay must not capture it.
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "replayed-write", title: "Write", kind: "edit", status: "completed", locations: [{ path: "/replayed/old.md" }] } },
        });
      }
      write({ jsonrpc: "2.0", id: msg.id, result: { configOptions: modelConfigOptions() } });
    }
    return;
  }
  if (msg.method === "session/cancel") {
    cancelRequested = true;
    if (process.env.CANCEL_OUT_FILE) appendFileSync(process.env.CANCEL_OUT_FILE, "cancel\n");
    return;
  }
  if (msg.method === "session/prompt") {
    if (process.env.PROMPT_LOG_FILE) appendFileSync(process.env.PROMPT_LOG_FILE, `${msg.params.prompt?.[0]?.text}\n`);
    if (process.env.PROMPT_META_OUT_FILE) writeFileSync(process.env.PROMPT_META_OUT_FILE, JSON.stringify(msg.params._meta ?? null));
    if (mode.startsWith("grok_context") && process.env.CONTEXT_OUT_FILE) appendFileSync(process.env.CONTEXT_OUT_FILE, "prompt\n");
    const sid = msg.params.sessionId;
    if (mode === "one_prompt_strict") {
      if (promptActive) {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `Internal error: Session already has an active ACP prompt: ${sid}` } });
        return;
      }
      promptCount += 1;
      promptActive = true;
      if (promptCount > 1) {
        promptActive = false;
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
      const check = setInterval(() => {
        if (!cancelRequested) return;
        clearInterval(check);
        cancelRequested = false;
        setTimeout(() => {
          promptActive = false;
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        }, Number(process.env.CANCEL_UNWIND_MS ?? 300));
      }, 10);
      return;
    }
    if (mode === "steering_strict") {
      promptCount += 1;
      promptActive = true;
      const holdMs = promptCount === 1
        ? Number(process.env.STEER_FIRST_MS ?? 20)
        : Number(process.env.STEER_PROMPT_MS ?? 400);
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } },
      });
      setTimeout(() => {
        promptActive = false;
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { totalTokens: 12, inputTokens: 10, outputTokens: 2 } } });
      }, holdMs);
      return;
    }
    if (mode === "bg_terminal") {
      promptCount += 1;
      if (promptCount > 1) {
        // A later turn on the SAME connection — answer immediately.
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
      // Turn 1 backgrounds a long-lived process through the HOST (the daemon's
      // AcpTerminalManager owns the OS child, not this process), then hangs.
      write({
        jsonrpc: "2.0",
        id: nextClientReqId++,
        method: "terminal/create",
        params: {
          sessionId: sid,
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
        },
      });
      const bgCheck = setInterval(() => {
        if (cancelRequested) {
          clearInterval(bgCheck);
          cancelRequested = false;
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        }
      }, 20);
      return;
    }
    if (mode === "cancel_awaited_terminal") {
      const send = (method, params, onResponse) => {
        const id = nextClientReqId++;
        pendingClientRequests.set(id, onResponse);
        write({ jsonrpc: "2.0", id, method, params: { sessionId: sid, ...params } });
      };
      const note = (line) => appendFileSync(process.env.TERM_OUT_FILE, line + "\n");
      const forever = { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] };
      const form = process.env.FAKE_BG_FORM ?? "requested";
      const timedOut = form.startsWith("timeout");
      // grok's own form for a shell command: one quoted word, no args.
      const sleeper = { command: "/bin/bash -lc 'sleep 300'", cwd: process.cwd() };
      const backgroundLaunch = timedOut ? sleeper : forever;
      const foregroundLaunch = form === "timeout_same" ? sleeper : forever;
      send("terminal/create", backgroundLaunch, (bg) => {
        const background = { terminalId: bg.result.terminalId };
        send("terminal/create", foregroundLaunch, (fg) => {
          let backgroundExited = false;
          send("terminal/wait_for_exit", { terminalId: fg.result.terminalId }, (waited) => {
            note(`waited ${waited.result?.exitCode ?? waited.result?.signal ?? "error"}`);
            // Long enough for a killed background child to be reaped.
            setTimeout(() => {
              send("terminal/output", background, (out) => {
                const exited = backgroundExited || out.result?.exitStatus;
                note(`background ${exited ? "exited" : "running"}`);
                write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
              });
            }, 500);
          });
          send("terminal/wait_for_exit", background, () => { backgroundExited = true; });
          write({
            jsonrpc: "2.0",
            method: "_x.ai/task_backgrounded",
            params: {
              sessionId: sid,
              update: timedOut
                ? { sessionUpdate: "task_backgrounded", tool_call_id: "call-bg", task_id: "call-bg", command: "sleep 300", cwd: process.cwd(), background_reason: "timeout" }
                : { sessionUpdate: "task_backgrounded", task_id: background.terminalId, background_reason: "requested" },
            },
          });
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "call-bg",
                status: "completed",
                rawOutput: { type: "BackgroundTaskStarted", task_id: background.terminalId },
              },
            },
          });
          // Answered in order, so the daemon has read all of the above.
          send("terminal/output", background, () => note("waiting"));
        });
      });
      return;
    }
    if (mode === "wait_then_kill") {
      const send = (method, params, onResponse) => {
        const id = nextClientReqId++;
        pendingClientRequests.set(id, onResponse);
        write({ jsonrpc: "2.0", id, method, params: { sessionId: sid, ...params } });
      };
      const command = { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] };
      send("terminal/create", command, (created) => {
        const terminal = { terminalId: created.result.terminalId };
        let killed = false;
        send("terminal/wait_for_exit", terminal, (waited) => {
          const stopReason = killed && !waited.error ? "end_turn" : "refusal";
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason } });
        });
        send("terminal/kill", terminal, () => { killed = true; });
      });
      return;
    }
    if (mode === "artifact_writes") {
      const upd = (update) =>
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
      const toolSeq = (id, title, kind, path, finalStatus) => {
        upd({ sessionUpdate: "tool_call", toolCallId: id, title: "Preparing file…", kind, status: "pending", rawInput: {}, content: [], locations: [] });
        if (path) {
          upd({ sessionUpdate: "tool_call_update", toolCallId: id, title, kind, rawInput: { file_path: path }, locations: [{ path }] });
        }
        upd({ sessionUpdate: "tool_call_update", toolCallId: id, status: finalStatus });
      };
      toolSeq("tc-write", "Write plan.md", "edit", "docs/plan.md", "completed");
      toolSeq("tc-failed", "Write failed.md", "edit", "docs/failed.md", "failed");
      toolSeq("tc-read", "Read notes.md", "read", "docs/notes.md", "completed");
      setTimeout(() => {
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 100);
      return;
    }
    if (mode === "fs_write") {
      const reqId = nextClientReqId++;
      const path = process.env.FAKE_FS_WRITE_PATH;
      pendingClientRequests.set(reqId, () => {
        if (process.env.FAKE_FS_WRITE_TOOLCALL === "1") {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "tool_call", toolCallId: "tc-fs", title: "Write", kind: "edit", status: "completed", rawInput: { file_path: path }, locations: [{ path }] },
            },
          });
        }
        setTimeout(() => write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }), 50);
      });
      write({ jsonrpc: "2.0", id: reqId, method: "fs/write_text_file", params: { sessionId: sid, path, content: "hello fs\n" } });
      return;
    }
    if (
      mode === "permission_request" ||
      mode === "permission_request_reject_only" ||
      mode === "permission_request_allow_always_only" ||
      mode === "permission_request_switch_mode"
    ) {
      const reqId = nextClientReqId++;
      pendingClientRequests.set(reqId, (resp) => {
        // Report the daemon's actual outcome in an agent_message_chunk
        // ("selected:<id>" or "cancelled", or "error:<msg>") and finish with
        // stopReason: "end_turn" so strict ACP clients can parse it.
        const outcome = resp.result?.outcome;
        const text = outcome
          ? outcome.outcome === "selected"
            ? `selected:${outcome.optionId}`
            : outcome.outcome
          : `error:${resp.error?.message}`;
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        });
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
      const options =
        mode === "permission_request_reject_only"
          ? [
              { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
              { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
            ]
          : mode === "permission_request_allow_always_only"
            ? [
                { optionId: "reject_once", name: "Reject", kind: "reject_once" },
                { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
              ]
            : [
                { optionId: "reject_once", name: "Reject", kind: "reject_once" },
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
              ];
      const toolCall =
        mode === "permission_request_switch_mode"
          ? { toolCallId: "tc-1", kind: "switch_mode" }
          : { toolCallId: "tc-1" };
      write({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: { sessionId: sid, toolCall, options },
      });
      return;
    }
    if (mode === "tool_open_then_silent" || mode === "tool_open_forever") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-open", title: "schedule", kind: "other", status: "in_progress" } },
      });
      if (mode === "tool_open_then_silent") {
        setTimeout(() => {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-open", status: "completed" } },
          });
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, Number(process.env.TOOL_SILENT_MS ?? 400));
      }
      return;
    }
    if (mode === "permission_cuj") {
      const promptText = msg.params?.prompt?.[0]?.text ?? "";
      const permOpts = [
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      ];
      const sendPerm = (toolCallId, cb) => {
        const reqId = nextClientReqId++;
        pendingClientRequests.set(reqId, cb);
        write({
          jsonrpc: "2.0",
          id: reqId,
          method: "session/request_permission",
          params: { sessionId: sid, toolCall: { toolCallId, kind: "execute", title: toolCallId }, options: permOpts },
        });
        return reqId;
      };
      if (promptText === "turn1_auto") {
        sendPerm("tc-auto", (resp) => {
          const opt = resp.result?.outcome?.optionId ?? resp.result?.outcome?.outcome;
          write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `auto:${opt}` } } } });
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        });
        return;
      }
      if (promptText === "turn2_ask") {
        let answered = 0;
        const onBoth = () => {
          answered += 1;
          if (answered === 2) {
            sendPerm("tc-3", (resp3) => {
              const opt3 = resp3.result?.outcome?.optionId ?? resp3.result?.outcome?.outcome;
              write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `third:${opt3}` } } } });
              write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            });
          }
        };
        sendPerm("tc-1", onBoth);
        setTimeout(() => {
          write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "chunk_while_pending" } } } });
          sendPerm("tc-2", onBoth);
        }, 30);
        return;
      }
      if (promptText === "hold_past_timeouts") {
        sendPerm("tc-hold", () => {
          setTimeout(() => {
            write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "survived" } } } });
            write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }, Number(process.env.AFTER_ANSWER_DELAY_MS ?? 120));
        });
        return;
      }
      if (promptText === "withdraw_request") {
        const reqId = sendPerm("tc-withdraw", () => {});
        setTimeout(() => {
          pendingClientRequests.delete(reqId);
          write({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: reqId } });
          setTimeout(() => {
            write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }, 30);
        }, 50);
        return;
      }
      if (promptText === "hold_until_cancel") {
        sendPerm("tc-cancel", () => {});
        const check = setInterval(() => {
          if (cancelRequested) {
            clearInterval(check);
            cancelRequested = false;
            write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
          }
        }, 10);
        return;
      }
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo:${promptText}` } } } });
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (mode === "silent_no_tool") {
      return;
    }
    if (mode === "prompt_hang") {
      // Deliberately never write a response and never observe cancelRequested.
      return;
    }
    if (mode === "prompt_stream_then_hang") {
      const intervalMs = Number(process.env.PROMPT_STREAM_INTERVAL_MS ?? 30);
      const count = Number(process.env.PROMPT_STREAM_COUNT ?? 5);
      let sent = 0;
      const streamer = setInterval(() => {
        sent += 1;
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `chunk ${sent}` } },
          },
        });
        if (sent >= count) {
          clearInterval(streamer);
          // Then go fully silent — never respond, never observe cancel.
        }
      }, intervalMs);
      return;
    }
    if (mode === "cancel") {
      const check = setInterval(() => {
        if (cancelRequested) {
          clearInterval(check);
          write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        }
      }, 20);
      return;
    }
    if (mode === "whole_file_diff") {
      // A whole-file edit: both sides carry all 120 lines, only lines 20 and
      // 90 differ. The daemon's content-based trim must reduce this to two
      // hunks (±3 context) with old_start/new_start 17 and 87. Sent in the
      // shape real opencode uses: a PENDING tool_call with no content, then a
      // tool_call_update carrying the diff and the terminal status.
      const oldText = Array.from({ length: 120 }, (_, i) =>
        `line ${String(i + 1).padStart(3, "0")} ${".".repeat(60)}\n`,
      ).join("");
      const newText = oldText
        .replace("line 020 ", "line 020 CHANGED ")
        .replace("line 090 ", "line 090 CHANGED ");
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-whole-file",
            title: "Edit demo.ts",
            kind: "edit",
            status: "pending",
          },
        },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-whole-file",
            status: "completed",
            content: [{ type: "diff", path: "/tmp/demo.ts", oldText, newText }],
          },
        },
      });
    }
    if (mode === "unknown_update") {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "async_task_spawned", taskId: "t1", taskType: "bash", outputFilePath: "/tmp/x" },
        },
      });
    }
    if (mode === "raw_sdk_tasks") {
      let exts = [];
      try {
        exts = JSON.parse(readFileSync(process.env.RAW_SDK_CAPTURE, "utf8")).ext;
      } catch {
        exts = [{ method: "_claude/sdkMessage", params: { message: { type: "system", subtype: "task_started", task_id: "b1" } } }];
      }
      const ext = (params, method = "_claude/sdkMessage") => write({ jsonrpc: "2.0", method, params });
      exts.forEach((e, i) => {
        ext({ ...e.params, sessionId: sid }, e.method);
        if (i === 1) {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "between ext" } } },
          });
          ext({ sessionId: "some-other-session", message: { type: "system", subtype: "task_started", task_id: "foreign" } });
          ext({ sessionId: sid, message: { type: "system", subtype: "task_started", task_id: "huge", description: "x".repeat(70 * 1024) } });
        }
      });
    }
    if (mode === "usage_update") {
      // Mid-turn context-window snapshot BEFORE any content, so a test can
      // assert the Usage event (and its survival across the end-of-turn
      // merge) without racing the streamed text.
      const used = Number(process.env.FAKE_ACP_USAGE_USED ?? 12000);
      const size = Number(process.env.FAKE_ACP_USAGE_SIZE ?? 200000);
      const costUsd = Number(process.env.FAKE_ACP_USAGE_COST_USD ?? 0.5);
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used, size, cost: { amount: costUsd, currency: "USD" } },
        },
      });
    }
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi from fake agent" } } },
    });
    setTimeout(() => {
      const stopReason = mode === "refusal" ? "refusal" : "end_turn";
      if (mode.startsWith("grok_context")) {
        if (process.env.CONTEXT_OUT_FILE) appendFileSync(process.env.CONTEXT_OUT_FILE, "result\n");
        write({ jsonrpc: "2.0", id: msg.id, result: { stopReason } });
        return;
      }
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason,
          usage: { totalTokens: 12, inputTokens: 10, outputTokens: 2 },
        },
      });
      // out_of_band: keep working after the prompt resolved — emit one more
      // update with no prompt in flight.
      if (mode === "out_of_band") {
        setTimeout(() => {
          write({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late autonomous chunk" } } },
          });
        }, 200);
      }
    }, 20);
    return;
  }
  if (msg.method === "_session/steering") {
    const p = msg.params ?? {};
    if (typeof p.sessionId !== "string" || !Array.isArray(p.prompt) || p._meta?.steering?.idleBehavior !== "promptRequired") {
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params: expected sessionId, prompt[], _meta.steering.idleBehavior" } });
      return;
    }
    if (mode === "steering_method_not_found") {
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
    } else if (mode === "steering_strict") {
      steerCount += 1;
      // STEER_REJECT_FIRST=n: the first n steers answer promptRequired (the
      // prompt "isn't written yet"), without consuming the message.
      const active = promptActive && steerCount > Number(process.env.STEER_REJECT_FIRST ?? 0);
      setTimeout(() => {
        if (active && process.env.STEER_OUT_FILE) {
          const text = (p.prompt[0] && p.prompt[0].text) || "";
          appendFileSync(process.env.STEER_OUT_FILE, text + "\n");
        }
        write({ jsonrpc: "2.0", id: msg.id, result: { outcome: active ? "injected" : "promptRequired" } });
      }, Number(process.env.STEER_DELAY_MS ?? 0));
    } else {
      write({ jsonrpc: "2.0", id: msg.id, result: { outcome: "injected" } });
    }
    return;
  }
});
}
