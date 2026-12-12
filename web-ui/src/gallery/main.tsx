/**
 * DEV-ONLY visual gallery for the JSON agent chat UI.
 *
 * Renders the REAL chat components (ChatPane, MessageList, StatusBar,
 * AttachmentPicker/Chip, TabsStrip, DraftComposer) against the in-repo mock
 * API, one scene per `?scene=` query param. Not referenced by index.html, so it
 * is excluded from `vite build`; used only by the screenshot harness.
 */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { createMockApi } from "@/api/mock";
import type { Attachment, NormalizedEvent, Session, SessionMeta } from "@/api/types";
import { ChatPane } from "@/components/layout/ChatPane";
import { MessageList } from "@/components/chat/MessageList";
import { QueuedTray, type QueuedTrayRow } from "@/components/chat/QueuedTray";
import { ScheduleStrip } from "@/components/schedule/ScheduleStrip";
import type { ScheduleRowData } from "@/components/schedule/useScheduledSends";
import { StatusBar } from "@/components/chat/StatusBar";
import { AttachmentChip } from "@/components/chat/AttachmentChip";
import { AttachmentPicker } from "@/components/chat/AttachmentPicker";
import { TabsStrip } from "@/components/layout/TabsStrip";
import { useServerSync } from "@/hooks/useServerSync";
import { useDashboardLayoutSync } from "@/hooks/useDashboardLayoutSync";
import { DraftComposer } from "@/components/draft/DraftComposer";
import { DashboardPanel } from "@/components/layout/DashboardPanel";
import { SessionChip } from "@/components/layout/SessionChip";

import "@/styles/tokens.css";
import "@/styles/global.css";
import "@/styles/workspace.css";
import "@/styles/chat.css";
import "@/components/chat/motion/motion.css";
import "@/styles/tasks.css";
import "@/styles/mentions.css";

type MockApi = ReturnType<typeof createMockApi>;

const nowIso = () => new Date().toISOString();
let seq = 0;
function mk(sessionId: string, kind: NormalizedEvent["kind"], extra: Partial<NormalizedEvent>): NormalizedEvent {
  return { id: `e${++seq}`, sessionId, ts: nowIso(), provider: "claude", kind, ...extra };
}

function jsonSession(id: string): Session {
  return {
    id,
    worktreeId: "wt-1",
    projectId: "proj-a",
    modeId: "mode-1",
    type: "agent",
    isMain: true,
    state: "working",
    lifecycleState: "working",
    tmuxName: id,
    channel: "json",
    createdAt: nowIso(),
  };
}

const ASSISTANT_MD = `Here's the plan for refactoring \`parseConfig\`:

1. Switch validation to the **v2 schema**
2. Preserve legacy keys via \`normalizeLegacyKeys\`
3. Add a regression test for the empty-string fallback

\`\`\`ts
export function parseConfig(raw: string): Config {
  const json = JSON.parse(raw);
  const result = ConfigSchemaV2.safeParse(json);
  if (!result.success) {
    throw new ConfigError(result.error.issues);
  }
  return normalizeLegacyKeys(result.data);
}
\`\`\`

Applying the edit now, then I'll run the suite.`;

const THINKING_MD = `The old parser used \`ConfigSchemaV1\`, which silently dropped unknown keys — a migration hazard. I'll route unknown keys through \`normalizeLegacyKeys\` so downstream migrations keep them, and cover the empty-string branch that currently throws an opaque \`SyntaxError\`.`;

const EDIT_DIFF = `diff --git a/src/config/parseConfig.ts b/src/config/parseConfig.ts
index 8a1f2c3..b2d4e5f 100644
--- a/src/config/parseConfig.ts
+++ b/src/config/parseConfig.ts
@@ -1,8 +1,11 @@
-import { ConfigSchemaV1 } from "./schema";
+import { ConfigSchemaV2 } from "./schema";
+import { normalizeLegacyKeys } from "./legacy";

 export function parseConfig(raw: string): Config {
   const json = JSON.parse(raw);
-  return ConfigSchemaV1.parse(json);
+  const result = ConfigSchemaV2.safeParse(json);
+  if (!result.success) throw new ConfigError(result.error.issues);
+  return normalizeLegacyKeys(result.data);
 }
`;

const USER_ATTACHMENT: Attachment = {
  id: "att-legacy",
  name: "config.legacy.json",
  path: "/uploads/att-legacy",
  size: 2048,
  mime: "application/json",
};

function seedFullThread(api: MockApi, sid: string) {
  api.__test.pushChatEvent(sid, mk(sid, "user", {
    role: "user",
    turnId: "turn-1",
    text: "Refactor the `parseConfig` helper to use the v2 schema and add a test for the legacy-key fallback.",
    attachments: [USER_ATTACHMENT],
  }));
  api.__test.pushChatEvent(sid, mk(sid, "thinking", { turnId: "turn-1", text: THINKING_MD }));
  api.__test.pushChatEvent(sid, mk(sid, "text", { role: "assistant", turnId: "turn-1", text: ASSISTANT_MD }));
  api.__test.pushChatEvent(sid, mk(sid, "tool_use", {
    turnId: "turn-1",
    toolName: "Edit",
    toolId: "tool-edit-1",
    toolInput: {
      file_path: "src/config/parseConfig.ts",
      old_string: "return ConfigSchemaV1.parse(json);",
      new_string: "const result = ConfigSchemaV2.safeParse(json);",
    },
  }));
  api.__test.pushChatEvent(sid, mk(sid, "tool_result", {
    turnId: "turn-1",
    toolName: "Edit",
    toolId: "tool-edit-1",
    toolResult: { content: EDIT_DIFF, isError: false },
  }));
  api.__test.pushChatEvent(sid, mk(sid, "error", {
    turnId: "turn-2",
    text: "Turn interrupted: upstream rate limit reached (HTTP 429). Retry when ready.",
  }));
}

function seedRunningThread(api: MockApi, sid: string) {
  api.__test.pushChatEvent(sid, mk(sid, "user", {
    role: "user", turnId: "turn-1",
    text: "Run the full test suite and report any failures.",
  }));
  api.__test.pushChatEvent(sid, mk(sid, "text", {
    role: "assistant", turnId: "turn-1",
    text: "Running the suite now — this may take a moment.",
  }));
  api.__test.pushChatEvent(sid, mk(sid, "tool_use", {
    turnId: "turn-1",
    toolName: "Bash",
    toolId: "tool-bash-1",
    toolInput: { command: "pnpm test" },
  }));
}

function usage(total: number): SessionMeta["usage"] {
  return {
    inputTokens: 18240,
    outputTokens: 3120,
    cacheReadTokens: 40000,
    cacheCreateTokens: 0,
    totalTokens: total,
    contextWindow: 200000,
    model: "claude-sonnet-4-5",
  };
}

function meta(sessionId: string, turnState: SessionMeta["turnState"], queueDepth = 0, total = 61360): SessionMeta {
  return {
    sessionId,
    channel: "json",
    modeId: "mode-1",
    modeName: "Bugfix",
    cli: "claude",
    model: "claude-sonnet-4-5",
    turnState,
    queueDepth,
    queuedTurnIds: [],
    editingTurnIds: [],
    usage: usage(total),
  };
}

/** Emits a `session:meta` event after the ChatPane has subscribed. */
function MetaEmitter({ api, value }: { api: MockApi; value: SessionMeta }) {
  useEffect(() => {
    const t = window.setTimeout(() => {
      api.__test.emit({ type: "session:meta", sessionId: value.sessionId, meta: value });
    }, 80);
    return () => window.clearTimeout(t);
  }, [api, value]);
  return null;
}

function Pane({ children }: { children: React.ReactNode }) {
  return <div className="gallery-pane">{children}</div>;
}

// ── Scenes ──────────────────────────────────────────────────────────────────

function ChatScene({ running, total }: { running: boolean; total?: number }) {
  const sid = running ? "sess-running" : "sess-thread";
  // Seed inside the api factory so StrictMode's double-invocation seeds each
  // (discarded) instance exactly once — a separate memo would double-seed the
  // retained instance.
  const api = useMemo(() => {
    const a = createMockApi();
    if (running) seedRunningThread(a, sid);
    else seedFullThread(a, sid);
    return a;
  }, [sid, running]);
  const session = useMemo(() => jsonSession(sid), [sid]);
  const m = meta(sid, running ? "tool" : "idle", 0, total);
  return (
    <Pane>
      <MetaEmitter api={api} value={m} />
      <ChatPane api={api} session={session} visible />
    </Pane>
  );
}

function EmptyScene() {
  const api = useMemo(() => createMockApi(), []);
  const session = useMemo(() => jsonSession("sess-empty"), []);
  return (
    <Pane>
      <MetaEmitter api={api} value={meta("sess-empty", "idle", 0, 0)} />
      <ChatPane api={api} session={session} visible />
    </Pane>
  );
}

function LoadingScene() {
  const api = useMemo(() => {
    const a = createMockApi();
    // Never emit chat:replay → useChat stays in its loading state.
    a.openChat = async () => {};
    return a;
  }, []);
  const session = useMemo(() => jsonSession("sess-loading"), []);
  return (
    <Pane>
      <ChatPane api={api} session={session} visible />
    </Pane>
  );
}

function StatusBarScene() {
  return (
    <div className="gallery-stack">
      <div className="gallery-label">idle</div>
      <div id="sb-idle" className="gallery-statusbar-wrap">
        <StatusBar meta={meta("s1", "idle")} />
      </div>
      <div className="gallery-label">responding (spinner + Stop)</div>
      <div id="sb-responding" className="gallery-statusbar-wrap">
        <StatusBar meta={meta("s2", "responding")} />
      </div>
      <div className="gallery-label">queued</div>
      <div id="sb-queued" className="gallery-statusbar-wrap">
        <StatusBar meta={meta("s3", "queued", 2)} />
      </div>
    </div>
  );
}

function QueuedScene() {
  const sid = "sess-queued";
  const events: NormalizedEvent[] = [
    mk(sid, "user", { role: "user", turnId: "turn-8", text: "Add the `--json` flag to the CLI and document it." }),
    mk(sid, "text", { role: "assistant", turnId: "turn-8", text: "Done — the flag is wired up and the README table is updated." }),
  ];
  return (
    <Pane>
      <div className="chat-pane__body">
        <MessageList
          events={events}
          pending={[{ turnId: "turn-9", message: "Also bump the version and update the changelog.", attachments: [], queued: true }]}
          turnActive
          hiddenTurnIds={new Set(["turn-9"])}
        />
      </div>
      <div className="chat-pane__footer">
        <StatusBar meta={meta(sid, "queued", 1)} />
      </div>
    </Pane>
  );
}

function chip(name: string, size: number): Attachment {
  return { id: `c-${name}`, name, path: `/uploads/${name}`, size, mime: "application/octet-stream" };
}

function AttachmentsScene() {
  const [files, setFiles] = useState<File[]>(() => [
    new File([new ArrayBuffer(2048)], "config.legacy.json", { type: "application/json" }),
    new File([new ArrayBuffer(15360)], "screenshot.png", { type: "image/png" }),
  ]);
  const sent: Attachment[] = [chip("failing-run.log", 348 * 1024), chip("config.json", 2048)];
  return (
    <div className="gallery-stack">
      <div className="gallery-label">Composer draft chips — mid-upload / error / ready</div>
      <div className="chat-composer" style={{ maxWidth: 460 }}>
        <div className="chat-composer__chips">
          <AttachmentChip attachment={chip("debug.log", 348 * 1024)} status="uploading" onRemove={() => {}} />
          <AttachmentChip attachment={chip("huge-trace.bin", 42 * 1024 * 1024)} status="error" onRemove={() => {}} />
          <AttachmentChip attachment={chip("config.json", 2048)} onRemove={() => {}} />
        </div>
      </div>

      <div className="gallery-label">AttachmentPicker — 2 files staged (create dialog)</div>
      <div style={{ maxWidth: 460 }}>
        <AttachmentPicker files={files} onChange={setFiles} />
      </div>

      <div className="gallery-label">Attachment shown in a sent user message</div>
      <div className="gallery-pane" style={{ height: "auto" }}>
        <div className="chat-pane__body" style={{ padding: "var(--space-3)" }}>
          <MessageList
            events={[mk("s", "user", {
              role: "user",
              text: "Here are the failing logs and the config — can you dig into the crash?",
              attachments: sent,
            })]}
            pending={[]}
          />
        </div>
      </div>
    </div>
  );
}

function QueueControlsScene() {
  const api = useMemo(() => createMockApi(), []);
  const sid = "sess-qc";
  const events: NormalizedEvent[] = [
    mk(sid, "user", { role: "user", turnId: "turn-8", text: "Add the `--json` flag to the CLI and document it." }),
    mk(sid, "text", {
      role: "assistant",
      turnId: "turn-8",
      text: "Done — the flag is wired up and the README table is updated.",
    }),
    mk(sid, "user", { role: "user", turnId: "turn-9", text: "Also bump the version and update the changelog." }),
  ];
  const noop = () => {};
  const trayProps = {
    api,
    sessionId: sid,
    onEdit: noop,
    onSendNow: noop,
    onCancel: noop,
    onSave: async () => {},
    onDiscard: noop,
    onSalvage: noop,
  };
  const queuedRows: QueuedTrayRow[] = [
    { turnId: "turn-9", text: "Also bump the version and update the changelog.", status: "queued" },
    { turnId: "turn-10", text: "Then run the test suite once more.", status: "queued" },
  ];
  const editingRows: QueuedTrayRow[] = [
    {
      turnId: "turn-9",
      text: "Also bump the version and update the changelog.",
      status: "editing",
      draft: { message: "Also bump the version and update the changelog, and tag the release.", attachments: [] },
    },
  ];
  // The inline chat log with queued turns hidden (they live in the tray below).
  const hidden = new Set(["turn-9", "turn-10"]);
  return (
    <div className="gallery-stack">
      <div className="gallery-label">Queued tray — oldest on top · Send now ⏭ · Edit ✎ · Cancel ✕</div>
      <div className="gallery-pane" style={{ height: "auto" }}>
        <div className="chat-pane__body" style={{ padding: "var(--space-3)" }}>
          <MessageList events={events} pending={[]} hiddenTurnIds={hidden} />
        </div>
        <div className="chat-pane__footer">
          <QueuedTray {...trayProps} rows={queuedRows} />
        </div>
      </div>

      <div className="gallery-label">Editing a queued message — inline editor (prefilled)</div>
      <div className="gallery-pane" style={{ height: "auto" }}>
        <div className="chat-pane__footer">
          <QueuedTray {...trayProps} rows={editingRows} />
        </div>
      </div>
    </div>
  );
}

function QueuedFailedScene() {
  const api = useMemo(() => createMockApi(), []);
  const noop = () => {};
  const inAnHour = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const strip = (rows: ScheduleRowData[], variant: "chat" | "overlay" | "inline" = "chat") => (
    <ScheduleStrip
      variant={variant}
      rows={rows}
      api={api}
      sessionId="sess-failed"
      sessionLive
      agentName="Agent 1"
      onEdit={noop}
      onHideSent={noop}
      onError={noop}
    />
  );
  return (
    <div className="gallery-stack">
      <div className="gallery-label">Scheduled strip (below Subagents) — pending, waiting, pasting, pasted, failed</div>
      <div className="gallery-pane" style={{ height: "auto" }}>
        <div className="chat-pane__footer">
          {strip([
            { kind: "pending", id: "sch-1", message: "Run the nightly benchmarks and summarize regressions.", fireAt: inAnHour, commentCount: 3 },
            { kind: "pending", id: "sch-w", message: "/review src/auth", fireAt: earlier, channel: "tmux", phase: "waiting" },
            { kind: "pending", id: "sch-p", message: "/review src/auth", fireAt: earlier, channel: "tmux", phase: "pasting" },
            { kind: "failed", id: "sch-0", message: "Check whether CI is green and rebase onto main if it is.", fireAt: earlier, failureReason: "Daemon restarted before delivery" },
            { kind: "failed", id: "sch-t", message: "Run the linter", fireAt: earlier, failureReason: "Not ready within 10 min", failureKind: "timed_out", channel: "tmux" },
            { kind: "sent", id: "sch-s", message: "/review src/auth", fireAt: earlier, sentAt: earlier, channel: "tmux" },
          ])}
        </div>
      </div>

      <div className="gallery-label">Only a failed row — the strip still renders</div>
      <div className="gallery-pane" style={{ height: "auto" }}>
        <div className="chat-pane__footer">
          {strip([
            {
              kind: "failed",
              id: "sch-2",
              message: "Open a PR for the composer revamp once tests pass.",
              fireAt: earlier,
              failureReason: "Agent could not be started: mode 'opus' no longer exists",
            },
          ])}
        </div>
      </div>
    </div>
  );
}

function TabStripScene() {
  const api = useMemo(() => {
    const a = createMockApi();
    a.listSessions = async () => ([
      { id: "a-json", worktreeId: "wt-1", projectId: "proj-a", modeId: "mode-1", type: "agent", isMain: true, state: "working", lifecycleState: "working", tmuxName: "a-json", channel: "json", createdAt: nowIso() },
      { id: "a-term", worktreeId: "wt-1", projectId: "proj-a", modeId: "mode-1", type: "agent", name: "agent-2", isMain: false, state: "idle", lifecycleState: "idle", tmuxName: "a-term", channel: "tmux", createdAt: nowIso() },
    ] as Session[]);
    return a;
  }, []);
  // Tabs read the shared server store; populate it from the scene's mock api.
  useServerSync(api);
  return (
    <div className="gallery-tabstrip">
      <TabsStrip api={api} worktreeId="wt-1" kind="agent" />
    </div>
  );
}

/** Real DashboardPanel over mock sessions decorated with Rich Chat tool calls. */
function DashboardScene() {
  const api = useMemo(() => {
    const a = createMockApi();
    const base = a.listSessions.bind(a);
    const tools = [
      { name: "Edit", detail: "parseConfig.ts" },
      { name: "Bash", detail: "cd" },
      { name: "Read", detail: "README.md" },
      { name: "Grep" },
      { name: "mcp__github__create_issue", detail: "github" },
      { name: "WebFetch" },
      { name: "TodoWrite" },
      { name: "FrobnicateTool" },
    ];
    const states = ["working", "waiting_for_human", "idle"] as const;
    a.listSessions = async (w?: string) => {
      const seed = await base(w);
      const all: Session[] = [];
      for (let i = 0; i < 9; i++) {
        const x = seed[i % seed.length]!;
        // Every third working card stays a terminal agent (no activity slot).
        const term = i === 3;
        all.push({
          ...x,
          id: `${x.id}-g${i}`,
          state: states[i % 3],
          lifecycleState: states[i % 3],
          channel: term ? "tmux" : "json",
          lastActivityAt: new Date(Date.now() - (i + 1) * 3 * 60_000).toISOString(),
          lastTool: term ? null : tools[i % tools.length],
        } as Session);
      }
      return all;
    };
    return a;
  }, []);
  useServerSync(api);
  useDashboardLayoutSync(api);
  return (
    <BrowserRouter>
      <div style={{ width: "100%", maxWidth: 1200 }}>
        <DashboardPanel api={api} />
      </div>
    </BrowserRouter>
  );
}

/** Agent-card stress matrix (path truncation, direct, terminal, PR chip) for visual QA. */
function AgentCardsScene() {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const prOf = (state: "open" | "draft" | "closed", number: number) =>
    ({ state, number, url: `https://github.com/acme/repo/pull/${number}`, checkedAt: ago(1) }) as const;
  type P = React.ComponentProps<typeof SessionChip>;
  const cases: Array<[string, P]> = [
    ["Long project + long branch", { status: "working", modeIconKey: "claude", channel: "json", sessionLabel: "Agent 12 · review-and-cleanup", projectLabel: "northstar-api-gateway-service", worktreeLabel: "gb/vs-269-dashboard-card-cohesion-footer-activity-label", lastTool: { name: "Edit", detail: "DashboardCardGroup.tsx" }, pr: prOf("open", 1287), activityAt: ago(5) }],
    ["Short project + very long branch", { status: "working", modeIconKey: "cursor", channel: "json", sessionLabel: "main", projectLabel: "forge-cli", worktreeLabel: "feat/plugin-system-loader-hot-reload-with-sandboxed-wasm-runtime", lastTool: { name: "Bash", detail: "cargo test --workspace" }, pr: null, activityAt: ago(0) }],
    ["Long project + short branch", { status: "working", modeIconKey: "opencode", channel: "json", sessionLabel: "Agent 4", projectLabel: "luminary-documentation-site", worktreeLabel: "fix/csp", lastTool: { name: "Read", detail: "README.md" }, pr: prOf("draft", 37), activityAt: ago(180) }],
    ["Direct agent, long project", { status: "working", modeIconKey: "claude", channel: "json", isDirect: true, sessionLabel: "Agent 7 · migrate-config-loader", projectLabel: "northstar-api-gateway-service", lastTool: { name: "mcp__github__x", detail: "github" }, pr: null, activityAt: ago(1) }],
    ["Terminal agent, long everything", { status: "working", modeIconKey: "codex", channel: "tmux", sessionLabel: "Agent 3 · image pipeline rewrite", projectLabel: "luminary-documentation-site", worktreeLabel: "feat/image-renderer-avif-fallback", pr: prOf("closed", 12), activityAt: ago(60 * 24 * 21) }],
  ];
  const w = Number(new URLSearchParams(window.location.search).get("w") ?? 300);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
      {cases.map(([label, props]) => (
        <div key={label} style={{ width: w }} data-case={label}>
          <div className="gallery-label" style={{ marginBottom: 6 }}>{label}</div>
          <SessionChip {...props} href="#x" onClick={() => {}} />
        </div>
      ))}
    </div>
  );
}

function CreateDialogScene() {
  const api = useMemo(() => createMockApi(), []);
  return (
    <BrowserRouter>
      <DraftComposer
        api={api}
        draftSessionId={null}
        onStarted={() => {}}
        onDiscard={() => {}}
      />
    </BrowserRouter>
  );
}

const GALLERY_CSS = `
  body { margin: 0; background: var(--bg-secondary); color: var(--fg-primary);
    font-family: var(--font-sans); }
  .gallery-root { padding: 24px; display: flex; flex-direction: column;
    align-items: flex-start; gap: 20px; min-height: 100vh; box-sizing: border-box; }
  .gallery-pane { width: 460px; height: 820px; display: flex; flex-direction: column;
    background: var(--bg-primary); border: 1px solid var(--border, #2a2a2a);
    border-radius: 10px; overflow: hidden; }
  .gallery-stack { display: flex; flex-direction: column; gap: 10px; }
  .gallery-label { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase;
    color: var(--fg-muted); font-family: var(--font-mono); }
  .gallery-statusbar-wrap { width: 460px; background: var(--bg-primary);
    border: 1px solid var(--border, #2a2a2a); border-radius: 8px; overflow: hidden; }
  .gallery-tabstrip { width: 640px; background: var(--bg-secondary);
    border: 1px solid var(--border, #2a2a2a); border-radius: 8px; overflow: hidden; }
`;

function App() {
  const scene = new URLSearchParams(window.location.search).get("scene") ?? "chat";
  let body: React.ReactNode;
  switch (scene) {
    case "chat": body = <ChatScene running={false} />; break;
    case "chat-warn-context": body = <ChatScene running={false} total={164000} />; break;
    case "chat-high-context": body = <ChatScene running={false} total={184000} />; break;
    case "chat-running": body = <ChatScene running />; break;
    case "empty": body = <EmptyScene />; break;
    case "loading": body = <LoadingScene />; break;
    case "statusbar": body = <StatusBarScene />; break;
    case "queued": body = <QueuedScene />; break;
    case "queue-controls": body = <QueueControlsScene />; break;
    case "queued-failed": body = <QueuedFailedScene />; break;
    case "attachments": body = <AttachmentsScene />; break;
    case "tabstrip": body = <TabStripScene />; break;
    case "dashboard": body = <DashboardScene />; break;
    case "agentcards": body = <AgentCardsScene />; break;
    case "create-json": body = <CreateDialogScene />; break;
    default: body = <div style={{ color: "#e5e5e5" }}>Unknown scene: {scene}</div>;
  }
  return (
    <>
      <style>{GALLERY_CSS}</style>
      <div className="gallery-root" data-scene={scene}>{body}</div>
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
