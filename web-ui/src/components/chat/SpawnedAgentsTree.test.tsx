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

describe("spawned agents tree", () => {
  it("goes from starting to an openable row in the same element, then Ended", async () => {
    const api = createMockApi();
    const list = (events: NormalizedEvent[], turnActive: boolean) => (
      <MessageList events={events} pending={[]} api={api} sessionId="me" turnActive={turnActive} />
    );
    const view = render(list([use], true));
    const row = screen.getByRole("button", { name: "Starting agent…" });
    row.focus();

    api.__test.setSpawns("me", [record]);
    setSessions([me, kid]);
    // The command's result arrives while its turn still runs; the row stays pending until the records refetch.
    view.rerender(list([use, result], true));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open Layout work" })).toBeInTheDocument());
    const resolved = screen.getByRole("button", { name: "Open Layout work" });
    expect(resolved).toBe(row);
    expect(document.activeElement).toBe(row);
    // The command is folded; the summary toggle shows it.
    const summary = screen.getByRole("button", { name: /Started 1 agent/ });
    expect(summary).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(resolved);
    expect(useWorkspaceStore.getState().activeSessionId).toBe("kid");

    api.__test.setSpawns("me", [{ ...record, endedAt: at(30) }]);
    setSessions([me]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Layout work, ended" })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Layout work, ended" })).toHaveAttribute("aria-disabled", "true");
  });

  it("stays a spawn-only run while a parallel call has no command yet", () => {
    const api = createMockApi();
    const second = (toolInput: Record<string, string>): NormalizedEvent => ({
      ...base, id: "e3", ts: at(1), kind: "tool_use", toolId: "tc2", toolName: "Bash", toolKind: "execute", toolInput,
    });
    const list = (next: NormalizedEvent) => (
      <MessageList events={[use, next]} pending={[]} api={api} sessionId="me" turnActive />
    );
    const view = render(list(second({})));
    const summaries = document.querySelectorAll(".chat-tool-run__summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(".spawn-fold")).toBeNull();

    view.rerender(list(second({ command: "ls" })));
    expect(document.querySelector(".spawn-fold")).not.toBeNull();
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

  it("shows today's open run when there are no records", async () => {
    const api = createMockApi();
    render(<MessageList events={[use, result]} pending={[]} api={api} sessionId="me" />);
    await waitFor(() => expect(screen.getByRole("button", { name: /Ran 1 shell command/ })).toHaveAttribute("aria-expanded", "true"));
    expect(document.querySelector(".spawn-tree")).toBeNull();
  });

  it("folds only the spawn command in a mixed run", async () => {
    const api = createMockApi();
    api.__test.setSpawns("me", [record]);
    useServerStore.setState({ sessions: [me, kid] });
    const read: NormalizedEvent = { ...base, id: "e3", ts: at(6), kind: "tool_use", toolId: "tc2", toolName: "Read", toolKind: "read", toolInput: { file_path: "a.ts" } };
    render(<MessageList events={[use, result, read]} pending={[]} api={api} sessionId="me" />);
    const fold = await screen.findByRole("button", { name: /Started 1 agent/ });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("a.ts")).toBeInTheDocument();
    expect(screen.queryByText("vst agent create p-1")).toBeNull();
    // The tree sits under its fold line, above the run's other tools, and survives collapsing the run.
    const tree = screen.getByRole("list", { name: "Started agents" });
    expect(tree.compareDocumentPosition(screen.getByText("a.ts"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(fold);
    expect(screen.getByText("vst agent create p-1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Read 1 file/ }));
    expect(screen.queryByText("a.ts")).toBeNull();
    expect(screen.getAllByRole("list", { name: "Started agents" })).toHaveLength(1);
  });
});
