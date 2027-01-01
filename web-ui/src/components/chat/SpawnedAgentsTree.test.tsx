import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMockApi } from "@/api/mock";
import type { NormalizedEvent, Session, SpawnRecord } from "@/api/types";
import { __resetSpawnRecordsForTests } from "@/hooks/useSpawnRecords";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { MessageList } from "./MessageList";
import { SpawnedAgentsTree } from "./SpawnedAgentsTree";
import type { SpawnRow } from "./spawnedAgents";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const base = { sessionId: "me", provider: "claude", turnId: "turn1" } as const;
const use: NormalizedEvent = {
  ...base, id: "e1", ts: at(0), kind: "tool_use", toolId: "tc1", toolName: "Bash", toolKind: "execute",
  toolInput: { command: "vst agent create p-1" },
};
const result: NormalizedEvent = {
  ...base, id: "e2", ts: at(5), kind: "tool_result", toolId: "tc1", toolResult: { content: "Created session: kid", isError: false },
};
const record: SpawnRecord = {
  sessionId: "kid", spawnedBy: "me", spawnedAt: at(2), name: "Layout work", nameSource: "user", modeIcon: null,
  cli: "claude", channel: "json", isMain: false, projectId: "p", vibeId: null, worktreeId: "p-1", dir: null,
  worktreeName: null, branch: null, supersededBy: null, createdNewWorktree: false, endedAt: null,
};
const agent = (id: string, name: string) =>
  ({ id, name, type: "agent", isMain: false, projectId: "p", worktreeId: "p-1", channel: "json", cli: "claude", state: "idle" }) as Session;
const me = agent("me", "Parent");
const kid = agent("kid", "Layout work");
const setSessions = (sessions: Session[]) => act(() => useServerStore.setState({ sessions }));

beforeEach(() => {
  __resetSpawnRecordsForTests();
  useServerStore.setState({ sessions: [me] });
});
afterEach(() => useServerStore.setState({ sessions: [] }));

const ev = (o: Partial<NormalizedEvent> & { id: string; kind: NormalizedEvent["kind"] }): NormalizedEvent => ({ ...base, ts: at(0), ...o }) as NormalizedEvent;
const spawnUse = (id: string, toolId: string, turnId = "turn1") =>
  ev({ ...use, id, toolId, turnId });
const spawnDone = (id: string, toolId: string, out: string, turnId = "turn1", isError = false) =>
  ev({ ...result, id, toolId, turnId, toolResult: { content: out, isError } });
const say = (id: string, text: string, turnId = "turn1") => ev({ id, kind: "text", text, turnId });
const trees = () => [...document.querySelectorAll(".spawn-turn")];
const inFooter = (tree: Element) => tree.parentElement!.classList.contains("chat-message-list");

describe("spawned agents tree", () => {
  it("draws one tree per reply: in the footer while it runs, then under the final message", async () => {
    const api = createMockApi();
    const second = { ...record, sessionId: "kid2", spawnedAt: at(3), name: "Docs work" };
    const list = (events: NormalizedEvent[], turnActive: boolean) => (
      <MessageList events={events} pending={[]} api={api} sessionId="me" turnActive={turnActive} />
    );
    const view = render(list([use], true));
    const row = screen.getByRole("button", { name: "Starting agent…" });
    expect(inFooter(trees()[0]!)).toBe(true);
    row.focus();

    api.__test.setSpawns("me", [record, second]);
    setSessions([me, kid, agent("kid2", "Docs work")]);
    const running = [use, result, say("e3", "Now the docs."), spawnUse("e4", "tc2"), spawnDone("e5", "tc2", "Created session: kid2")];
    view.rerender(list(running, true));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open Docs work" })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Open Layout work" })).toBe(row);
    expect(document.activeElement).toBe(row);
    expect(trees()).toHaveLength(1);
    expect(inFooter(trees()[0]!)).toBe(true);
    expect(trees()[0]!.textContent).toContain("Started 2 vst agents");

    view.rerender(list([...running, say("e6", "Both are running.")], false));
    expect(trees()).toHaveLength(1);
    expect(inFooter(trees()[0]!)).toBe(false);
    expect(trees()[0]!.closest(".chat-vrow")!.textContent).toContain("Both are running.");
    expect(screen.getByText("Both are running.").compareDocumentPosition(trees()[0]!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("button", { name: "Open Layout work" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open Layout work" }));
    expect(useWorkspaceStore.getState().activeSessionId).toBe("kid");

    api.__test.setSpawns("me", [{ ...record, endedAt: at(30) }, second]);
    setSessions([me, agent("kid2", "Docs work")]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Layout work, ended" })).toHaveAttribute("aria-disabled", "true"));
  });

  it("gives each turn its own tree, and a steered message adds none", () => {
    const api = createMockApi();
    const noop = () => {};
    const actions = { busy: true, onFork: noop, onRevert: noop, onUndo: noop, runningTurnId: "turn2" };
    // The steer's own turn id is the last one in the log; the daemon still reports turn2 as running.
    const events = [
      use,
      spawnUse("e2", "tc2", "turn2"),
      ev({ id: "e3", kind: "user", text: "also this", turnId: "steer" }),
    ];
    render(<MessageList events={events} pending={[]} api={api} sessionId="me" turnActive turnActions={actions} />);
    expect(trees().map(inFooter)).toEqual([false, true]);
    expect(screen.getAllByRole("button", { name: "Starting agent…" })).toHaveLength(1);
    expect(trees()[1]!.textContent).toContain("Starting agent…");
  });

  it("opens the failed command from Details", async () => {
    const api = createMockApi();
    const navRef = { current: null };
    render(<MessageList events={[use, spawnDone("e2", "tc1", "boom", "turn1", true)]} pending={[]} api={api} sessionId="me" navRef={navRef} />);
    expect(screen.queryByText("boom")).toBeNull();
    expect(document.querySelector(".spawn-turn__caption")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Agent did not start/ }));
    await waitFor(() => expect(screen.getByText("boom")).toBeInTheDocument());
  });

  it("moves focus to the first revealed row on 'Show more'", () => {
    const rows: SpawnRow[] = Array.from({ length: 11 }, (_, i) => ({ kind: "notStarted", key: `tc1:${i}`, callId: "tc1" }));
    render(<SpawnedAgentsTree rows={rows} selfId="me" onDetails={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
    expect(document.activeElement).toBe(screen.getAllByRole("button", { name: "Not started" })[8]);
  });

  it("resolves a placeholder in place while records load", async () => {
    const api = createMockApi();
    api.__test.setSpawns("me", [record]);
    useServerStore.setState({ sessions: [me, kid] });
    render(<MessageList events={[use, result]} pending={[]} api={api} sessionId="me" />);
    const placeholder = document.querySelector(".spawn-row--placeholder");
    expect(placeholder).toHaveAttribute("aria-hidden", "true");
    await waitFor(() => expect(screen.getByRole("button", { name: "Open Layout work" })).toBe(placeholder));
  });

  it("shows no tree when there are no records", async () => {
    const api = createMockApi();
    render(<MessageList events={[use, result]} pending={[]} api={api} sessionId="me" />);
    await waitFor(() => expect(screen.getByRole("button", { name: /Ran 1 shell command/ })).toHaveAttribute("aria-expanded", "true"));
    expect(document.querySelector(".spawn-tree")).toBeNull();
  });
});
