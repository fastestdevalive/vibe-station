import { DemoEnvProvider } from "@/context/DemoEnv";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { render, screen, act, within, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SubagentRow } from "./SubagentRow";
import { openSubagentSession } from "@/lib/openSession";
import { SubagentChips, freezeOrder } from "./SubagentChips";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore, DEFAULT_WORKTREE_LAYOUT } from "@/hooks/useStore";
import { createMockApi } from "@/api/mock";
import { useModesStore } from "@/store/modesStore";
import type { Session } from "@/api/types";

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    worktreeId: "wt-1",
    projectId: "proj-1",
    modeId: "m1",
    type: "agent",
    isMain: false,
    state: "working",
    lifecycleState: "working",
    tmuxName: `tmux-${overrides.id}`,
    createdAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function seedSessions(sessions: Session[]): void {
  useServerStore.getState().replaceAll({ projects: [], worktrees: [], sessions });
}

beforeEach(() => {
  useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
  useWorkspaceStore.setState({ sessionStates: {}, layoutByWorktree: {} });
  useModesStore.getState()._reset();
});

describe("SubagentRow — child rows (3.T1, 3.T1b, 3.T2, 3.T3)", () => {
  it("3.T1 — renders nothing when the parent has no children", () => {
    const parent = makeSession({ id: "p1" });
    seedSessions([parent]);
    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it("3.T1 — one row per child", () => {
    const parent = makeSession({ id: "p1" });
    const c1 = makeSession({ id: "c1", parentSessionId: "p1", name: "child-one" });
    const c2 = makeSession({ id: "c2", parentSessionId: "p1", name: "child-two" });
    seedSessions([parent, c1, c2]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(screen.getByText("child-one")).toBeInTheDocument();
    expect(screen.getByText("child-two")).toBeInTheDocument();
  });

  it("3.T1b — a child in state 'done' still renders, with a done dot", () => {
    const parent = makeSession({ id: "p1" });
    const done = makeSession({ id: "c1", parentSessionId: "p1", name: "finished-child", state: "done" });
    seedSessions([parent, done]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    const row = screen.getByText("finished-child").closest(".chat-subagent-row__item")!;
    expect(row.querySelector(".status-dot--done")).toBeTruthy();
  });

  it("3.T1c — a terminal child still renders but shows no status dot (terminals have no lifecycle status)", () => {
    const parent = makeSession({ id: "p1" });
    const term = makeSession({ id: "t1", parentSessionId: "p1", name: "my-shell", type: "terminal", state: "working" });
    seedSessions([parent, term]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    const row = screen.getByText("my-shell").closest(".chat-subagent-row__item")!;
    expect(row.querySelector(".status-dot")).toBeNull();
    expect(row.getAttribute("title")).toBe("my-shell");
  });

  it("3.T2 — a reset child shows once, as its successor; an archived-but-not-superseded child still shows, styled archived", () => {
    const parent = makeSession({ id: "p1" });
    const oldChild = makeSession({ id: "c1", parentSessionId: "p1", name: "old-child", supersededBy: "c2" });
    const newChild = makeSession({ id: "c2", parentSessionId: "p1", name: "new-child" });
    const archivedChild = makeSession({
      id: "c3",
      parentSessionId: "p1",
      name: "archived-child",
      archivedAt: "2024-01-02T00:00:00.000Z",
    });
    seedSessions([parent, oldChild, newChild, archivedChild]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(screen.queryByText("old-child")).not.toBeInTheDocument();
    expect(screen.getByText("new-child")).toBeInTheDocument();
    const archivedRow = screen.getByText("archived-child").closest(".chat-subagent-row__item")!;
    expect(archivedRow.className).toContain("chat-subagent-row__item--archived");
  });

  it("3.T3 — after a parent reset, children carrying the predecessor id still render", () => {
    const oldParent = makeSession({ id: "p1", supersededBy: "p2" });
    const newParent = makeSession({ id: "p2" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "still-here" });
    seedSessions([oldParent, newParent, child]);
    render(<SubagentRow session={newParent} onOpen={vi.fn()} />);
    expect(screen.getByText("still-here")).toBeInTheDocument();
  });
});

describe("SubagentRow — parent link (3.T6, 3.T7)", () => {
  it("3.T6 — a session with parentSessionId set renders exactly one '↑ Parent' row; a root session renders none", () => {
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1" });
    seedSessions([parent, child]);
    render(<SubagentRow session={child} onOpen={vi.fn()} />);
    const parentRows = screen.getAllByText(/Parent ·/);
    expect(parentRows).toHaveLength(1);
    expect(screen.getByText("Parent · the-parent")).toBeInTheDocument();

    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(container.querySelector(".chat-subagent-row__item--parent")).toBeNull();
  });

  it("3.T7 — a reset parent resolves through supersededBy to the live successor; a deleted parent renders nothing", () => {
    const oldParent = makeSession({ id: "p1", supersededBy: "p2" });
    const newParent = makeSession({ id: "p2", name: "resolved-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1" });
    seedSessions([oldParent, newParent, child]);
    render(<SubagentRow session={child} onOpen={vi.fn()} />);
    expect(screen.getByText("Parent · resolved-parent")).toBeInTheDocument();

    // Deleted parent: not present in the sessions list at all.
    const orphan = makeSession({ id: "c2", parentSessionId: "sess-gone" });
    seedSessions([orphan]);
    const { container } = render(<SubagentRow session={orphan} onOpen={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });
});

describe("SubagentRow — tap behavior (3.T5, 3.T8)", () => {
  it("3.T5/3.T8 — tapping a row calls onOpen with the target session", async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: "p1", name: "parent-sess" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "child-sess" });
    seedSessions([parent, child]);
    const onOpen = vi.fn();
    render(<SubagentRow session={child} onOpen={onOpen} />);

    await user.click(screen.getByText("Parent · parent-sess"));
    expect(onOpen).toHaveBeenCalledWith(parent);
  });
});

describe("SubagentRow — live WS update (3.T4)", () => {
  it("a session:created carrying parentSessionId adds a row with no refetch", () => {
    const parent = makeSession({ id: "p1" });
    seedSessions([parent]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(screen.queryByText("new-arrival")).not.toBeInTheDocument();

    // Mirrors what useServerSync's `session:created` handler does — a
    // targeted store patch, never a refetch.
    act(() => {
      useServerStore.getState().applySessionCreated(
        makeSession({ id: "c1", parentSessionId: "p1", name: "new-arrival" }),
      );
    });

    expect(screen.getByText("new-arrival")).toBeInTheDocument();
  });
});

describe("row wording (Subagents caption, waiting-for-agent phrasing)", () => {
  it("labels the chips with a 'Subagents:' caption, and omits it when there are none", () => {
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "kid" });
    seedSessions([parent, child]);
    const { rerender } = render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(screen.getByText("Subagents:")).toBeInTheDocument();

    seedSessions([parent]);
    rerender(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(screen.queryByText("Subagents:")).toBeNull();
  });

  it("a waiting subagent reads 'waiting for agent', never 'waiting for human'", () => {
    // It is blocked on the agent that spawned it, not on the person reading
    // the row — "waiting for human" would send them after their own agent's job.
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "kid" });
    seedSessions([parent, child]);
    useWorkspaceStore.setState({ sessionStates: { c1: "waiting_for_human" }, layoutByWorktree: {} });
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    const btn = screen.getByTitle(/kid/);
    expect(btn.getAttribute("title")).toContain("waiting for agent");
    expect(btn.getAttribute("title")).not.toContain("human");
  });
});

describe("SubagentRow delink UX (5.T1, 5.T2, 5.T3)", () => {
  it("5.T1 — ✕ button is present in child chip DOM when api is provided; clicking it enters confirm state", async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);
    const api = createMockApi();
    render(<SubagentRow session={parent} onOpen={vi.fn()} api={api} />);

    const delinkBtn = screen.getByLabelText("Detach worker");
    expect(delinkBtn).toBeTruthy();

    await user.click(delinkBtn);
    expect(screen.getByText("Detach worker?")).toBeInTheDocument();
    expect(screen.getByText("Detach")).toBeInTheDocument();
    expect(screen.getByText("Cancel")).toBeInTheDocument();
    expect(document.querySelector(".chat-subagent-row__confirm-popup")).toBeInTheDocument();
    expect(document.querySelector(".chat-subagent-row__item")).toBeInTheDocument();
  });

  it("5.T2 — confirming Detach calls the delink API; cancelling restores the chip", async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);
    const api = createMockApi();
    const delinkSpy = vi.fn().mockResolvedValue({ ok: true });
    api.delinkSession = delinkSpy;

    render(<SubagentRow session={parent} onOpen={vi.fn()} api={api} />);

    await user.click(screen.getByLabelText("Detach worker"));
    expect(screen.getByText("Detach worker?")).toBeInTheDocument();

    await user.click(screen.getByText("Cancel"));
    expect(screen.queryByText("Detach worker?")).toBeNull();
    expect(delinkSpy).not.toHaveBeenCalled();

    await user.click(screen.getByLabelText("Detach worker"));
    await user.click(screen.getByText("Detach"));
    expect(delinkSpy).toHaveBeenCalledWith("c1");
  });

  it("5.T3 — ✕ button not rendered when api is not provided (regression: existing tests pass)", () => {
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(screen.queryByLabelText("Detach worker")).toBeNull();
    expect(screen.getByText("worker")).toBeInTheDocument();
  });

  it("detaches a cross-worktree child cleanly: button works despite disabled chip and updates store", async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: "p1", worktreeId: "wt-1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker-remote", worktreeId: "wt-2" });
    seedSessions([parent, child]);
    const api = createMockApi();
    const delinkSpy = vi.fn().mockResolvedValue({ ok: true });
    api.delinkSession = delinkSpy;
    const onOpen = vi.fn();

    render(<SubagentRow session={parent} onOpen={onOpen} api={api} />);

    // A cross-worktree chip is not dimmed and opens like any other.
    const chip = screen.getByText("worker-remote").closest(".chat-subagent-row__item")!;
    expect(chip.className).not.toContain("disabled");
    await user.click(screen.getByText("worker-remote"));
    expect(onOpen).toHaveBeenCalledTimes(1);

    const delinkBtn = screen.getByLabelText("Detach worker-remote");
    await user.click(delinkBtn);
    expect(screen.getByText("Detach worker-remote?")).toBeInTheDocument();

    await user.click(screen.getByText("Detach"));
    expect(delinkSpy).toHaveBeenCalledWith("c1");
    expect(useServerStore.getState().sessions.find((s) => s.id === "c1")?.parentSessionId).toBeNull();
  });

  it("detaches a cross-worktree parent cleanly and updates store", async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: "p1", name: "parent-remote", worktreeId: "wt-2" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker", worktreeId: "wt-1" });
    seedSessions([parent, child]);
    const api = createMockApi();
    const delinkSpy = vi.fn().mockResolvedValue({ ok: true });
    api.delinkSession = delinkSpy;
    const onOpen = vi.fn();

    render(<SubagentRow session={child} onOpen={onOpen} api={api} />);

    await user.click(screen.getByText(/Parent · parent-remote/));
    expect(onOpen).toHaveBeenCalledTimes(1);

    const delinkBtn = screen.getByLabelText("Leave parent parent-remote");
    await user.click(delinkBtn);
    expect(screen.getByText("Leave parent parent-remote?")).toBeInTheDocument();
    // Cancel has focus
    expect(document.activeElement?.textContent).toBe("Cancel");

    await user.click(screen.getByText("Leave"));
    expect(delinkSpy).toHaveBeenCalledWith("c1");
    expect(useServerStore.getState().sessions.find((s) => s.id === "c1")?.parentSessionId).toBeNull();
  });
});

describe("openSubagentSession — classic vs workspace mode, same-worktree (Decision 6)", () => {
  const store = (over: Record<string, unknown> = {}) => ({
    layoutByWorktree: {},
    workspaceDocs: {},
    insertTileIntoWorkspaceDoc: vi.fn(),
    insertTileIntoScratchCanvas: vi.fn(),
    setActiveSession: vi.fn(),
    setActiveTerminalSession: vi.fn(),
    ...over,
  });

  it("direct agent child: activates it", () => {
    const from = makeSession({ id: "p1", worktreeId: null, projectId: "proj" });
    const target = makeSession({ id: "c1", worktreeId: null, projectId: "proj", type: "agent" });
    const st = store();
    openSubagentSession(target, from, st);
    expect(st.setActiveSession).toHaveBeenCalledWith("c1");
  });

  it("classic mode: calls setActiveSession with the child id", () => {
    const from = makeSession({ id: "p1", worktreeId: "wt-1" });
    const target = makeSession({ id: "c1", worktreeId: "wt-1" });
    const st = store();
    openSubagentSession(target, from, st);
    expect(st.setActiveSession).toHaveBeenCalledWith("c1");
  });

  it("workspace mode: inserts a tile AND activates the session", () => {
    // The insert is idempotent and useServerSync already auto-tiles a spawned
    // child, so without the activation the tap would be a silent no-op in the
    // common case (parent already tiled).
    const from = makeSession({ id: "p1", worktreeId: "wt-1" });
    const target = makeSession({ id: "c1", worktreeId: "wt-1", type: "agent" });
    const st = store({ layoutByWorktree: { "wt-1": { ...DEFAULT_WORKTREE_LAYOUT, layoutMode: "workspace" } } });
    openSubagentSession(target, from, st);
    expect(st.insertTileIntoScratchCanvas).toHaveBeenCalledWith("wt-1", "agent", "c1", "wt-1");
    expect(st.setActiveSession).toHaveBeenCalledWith("c1");
  });

  it("a terminal-type subagent activates the TERMINAL slot, never the agent slot", () => {
    // `vst terminal create` also sets parentSessionId, so a
    // terminal child can appear as a row; pointing the agent pane at it would
    // render a terminal session through `agent:<id>`.
    const from = makeSession({ id: "p1", worktreeId: "wt-1" });
    const target = makeSession({ id: "t1", worktreeId: "wt-1", type: "terminal" });
    const st = store();
    openSubagentSession(target, from, st);
    expect(st.setActiveTerminalSession).toHaveBeenCalledWith("t1");
    expect(st.setActiveSession).not.toHaveBeenCalled();
  });

});

describe("SubagentRow — mode icons (3.T2)", () => {
  it("renders a mode icon in BOTH the parent chip and the child chip", () => {
    useModesStore.getState().setModes([
      { id: "m1", name: "Mode", cli: "claude", context: "", icon: "claude" },
    ]);
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "child-one" });
    seedSessions([parent, child]);

    // Parent chip (child's session renders the '↑ Parent' link).
    const childView = render(<SubagentRow session={child} onOpen={vi.fn()} />);
    const parentChip = childView.container.querySelector(
      ".chat-subagent-row__item--parent",
    )!;
    expect(parentChip.querySelector(".mode-icon")).not.toBeNull();
    childView.unmount();

    // Child chip (parent's session renders the child list).
    const parentView = render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    const childChip = parentView.container.querySelector(".chat-subagent-row__item")!;
    expect(childChip.querySelector(".mode-icon")).not.toBeNull();
  });

  it("renders the mode icon even when api is absent (degrades to fallback), and the full name stays in title", () => {
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "child-one" });
    seedSessions([parent, child]);
    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    const childChip = container.querySelector(".chat-subagent-row__item")!;
    expect(childChip.querySelector(".mode-icon")).not.toBeNull();
    // The child item's title carries the full name (the label is ellipsized).
    expect(childChip.getAttribute("title")).toContain("child-one");
  });

  it("the detach button still renders and stays hover-revealed on a child chip with a mode icon", async () => {
    const user = userEvent.setup();
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);
    const api = createMockApi();
    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} api={api} />);

    const childChip = container.querySelector(".chat-subagent-row__item")!;
    expect(childChip.querySelector(".mode-icon")).not.toBeNull();
    const delinkBtn = screen.getByLabelText("Detach worker");
    expect(delinkBtn).toBeTruthy();

    await user.click(delinkBtn);
    expect(screen.getByText("Detach worker?")).toBeInTheDocument();
  });
});

describe("SubagentRow — chip label ellipsis (verification bug 3)", () => {
  it("the parent chip label carries the ellipsis class and exposes the full name in title", () => {
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);

    const { container } = render(<SubagentRow session={child} onOpen={vi.fn()} />);
    const parentChip = container.querySelector(".chat-subagent-row__item--parent")!;
    const label = parentChip.querySelector(".chat-subagent-row__label")!;

    // The label is the truncating element (its CSS rule carries overflow:
    // hidden + text-overflow: ellipsis + right padding to clear the hover
    // delink button) and carries the full name in title — the visible label is
    // only the truncated `Parent · <name>`.
    expect(label.className).toContain("chat-subagent-row__label");
    expect(label.getAttribute("title")).toBe("the-parent");
  });

  it("the child chip label is also the truncating element and keeps its label text", () => {
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);

    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    const childChip = container.querySelector(".chat-subagent-row__item")!;
    const label = childChip.querySelector(".chat-subagent-row__label")!;
    expect(label.className).toContain("chat-subagent-row__label");
    expect(label.textContent).toBe("worker");
  });

  it("mobile — the chip max-width is driven by the same narrowable token", () => {
    // jsdom has no layout and can't read the stylesheet, so assert the CSS
    // structure: `.chat-subagent-row__item` consumes `--agent-surface-max-width`
    // (the token that narrows to 8rem under the 640px mobile breakpoint).
    const chat = readFileSync("src/styles/chat.css", "utf8");
    const tokens = readFileSync("src/styles/tokens.css", "utf8");
    expect(chat).toMatch(
      /\.chat-subagent-row__item\s*\{[\s\S]*max-width:\s*var\(--agent-surface-max-width\)/,
    );
    expect(tokens).toMatch(
      /@media \(max-width:\s*640px\)[\s\S]*--agent-surface-max-width:\s*8rem/,
    );
  });

  it("portals the detach confirm popup into env.portalRoot", async () => {
    const user = userEvent.setup();
    const portalRoot = document.createElement("div");
    document.body.appendChild(portalRoot);
    const env = { demo: true, viewport: null, scale: 1, portalRoot, eventRoot: null };
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);
    render(
      <DemoEnvProvider value={env}>
        <SubagentRow session={parent} onOpen={vi.fn()} api={createMockApi()} />
      </DemoEnvProvider>,
    );
    await user.click(screen.getByLabelText("Detach worker"));
    const popup = portalRoot.querySelector(".chat-subagent-row__confirm-popup");
    expect(popup).toBeInTheDocument();
    expect(document.body.querySelectorAll(".chat-subagent-row__confirm-popup")).toHaveLength(1);
    portalRoot.remove();
  });

  it("the confirm popup closes on an outside pointerdown inside the env event root only", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const env = { demo: true, viewport: null, scale: 1, portalRoot: null, eventRoot: host };
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "worker" });
    seedSessions([parent, child]);
    const user = userEvent.setup();
    render(
      <DemoEnvProvider value={env}>
        <SubagentRow session={parent} onOpen={vi.fn()} api={createMockApi()} />
      </DemoEnvProvider>,
      { container: host },
    );
    await user.click(screen.getByLabelText("Detach worker"));
    expect(screen.getByText("Detach worker?")).toBeInTheDocument();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(screen.getByText("Detach worker?")).toBeInTheDocument();
    host.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await act(async () => {});
    expect(screen.queryByText("Detach worker?")).toBeNull();
    host.remove();
  });

});

describe("SubagentRow — 'N working below' badge (worktree dot vs idle visible agents)", () => {
  it("shows a badge on a waiting child whose grandchild is working; the child's own dot stays waiting", () => {
    const parent = makeSession({ id: "p1", state: "waiting_for_human" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "orchestrator", state: "waiting_for_human" });
    const grand = makeSession({ id: "g1", parentSessionId: "c1", name: "verifier", state: "working" });
    seedSessions([parent, child, grand]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    const chip = screen.getByText("orchestrator").closest(".chat-subagent-row__item") as HTMLElement;
    expect(chip.querySelector(".status-dot--waiting_for_human")).toBeTruthy();
    expect(chip.querySelector(".status-spinner")).toBeNull();
    // Not nested inside the role=button chip.
    expect(chip.querySelector(".chat-subagent-row__below")).toBeNull();
    const badge = screen.getByRole("button", { name: "1 working below orchestrator, open verifier" });
    expect(badge).toHaveTextContent("1 working below");
    // The grandchild is not listed as a direct child chip.
    expect(screen.queryByText("verifier")).not.toBeInTheDocument();
  });

  it("clicking the badge opens the working descendant, not the child", async () => {
    const parent = makeSession({ id: "p1", state: "waiting_for_human" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "orchestrator", state: "waiting_for_human" });
    const g1 = makeSession({ id: "g1", parentSessionId: "c1", name: "older", lastActivityAt: "2026-01-01T00:00:00Z" });
    const g2 = makeSession({ id: "g2", parentSessionId: "g1", name: "newer", lastActivityAt: "2026-01-02T00:00:00Z" });
    seedSessions([parent, child, g1, g2]);
    const onOpen = vi.fn();
    render(<SubagentRow session={parent} onOpen={onOpen} />);
    await userEvent.click(screen.getByRole("button", { name: /^2 working below orchestrator, open newer$/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]![0].id).toBe("g2");
  });

  it("follows live sessionStates: the badge appears and disappears without re-seeding", () => {
    const parent = makeSession({ id: "p1", state: "waiting_for_human" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "orchestrator", state: "waiting_for_human" });
    const grand = makeSession({ id: "g1", parentSessionId: "c1", name: "verifier", state: "waiting_for_human" });
    seedSessions([parent, child, grand]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(document.querySelector(".chat-subagent-row__below")).toBeNull();
    act(() => useWorkspaceStore.setState({ sessionStates: { g1: "working" } }));
    expect(screen.getByRole("button", { name: /1 working below orchestrator/ })).toBeInTheDocument();
    act(() => useWorkspaceStore.setState({ sessionStates: { g1: "waiting_for_human" } }));
    expect(document.querySelector(".chat-subagent-row__below")).toBeNull();
  });

  it("no badge for a cross-worktree child or when only terminals are below", () => {
    const parent = makeSession({ id: "p1" });
    const far = makeSession({ id: "c1", parentSessionId: "p1", name: "far", worktreeId: "wt-2" });
    const farGrand = makeSession({ id: "g1", parentSessionId: "c1", worktreeId: "wt-2" });
    const near = makeSession({ id: "c2", parentSessionId: "p1", name: "near", state: "waiting_for_human" });
    const term = makeSession({ id: "t1", parentSessionId: "c2", type: "terminal" });
    seedSessions([parent, far, farGrand, near, term]);
    render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(document.querySelector(".chat-subagent-row__below")).toBeNull();
  });
});

describe('SubagentRow — variant="dock"', () => {
  function seedFamily() {
    const parent = makeSession({ id: "p1" });
    const a = makeSession({ id: "c1", parentSessionId: "p1", name: "alpha", state: "working" });
    const b = makeSession({ id: "c2", parentSessionId: "p1", name: "beta", state: "waiting_for_human" });
    const c = makeSession({ id: "c3", parentSessionId: "p1", name: "gamma", state: "idle" });
    seedSessions([parent, a, b, c]);
    return parent;
  }

  /** Every chip is 100px wide and the line 250px: two chips + "+N" fit, the rest overflow. */
  function withLayout<T>(lineWidth: number, fn: () => T): T {
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const w = this.classList.contains("chat-subagent-chips") ? lineWidth : this.hasAttribute("data-chip-key") ? 100 : 0;
      return { width: w, height: 20, top: 0, left: 0, right: w, bottom: 20, x: 0, y: 0, toJSON() {} } as DOMRect;
    });
    try {
      return fn();
    } finally {
      spy.mockRestore();
    }
  }

  it("count form: no chip fits => 'Subagents' + bare count + '!' when one waits; parent-only reads 'Parent'", () => {
    const parent = seedFamily();
    const { container } = withLayout(60, () => render(<SubagentRow session={parent} onOpen={vi.fn()} variant="dock" />));
    const plus = container.querySelector(".chat-dock-row__plus")!;
    expect(plus.textContent).toBe("3!");
    expect(plus.querySelector('[data-testid="subagent-urgent"]')).not.toBeNull();
    expect(container.querySelector(".chat-dock-row__icon svg.lucide-bot")).not.toBeNull();
    expect(container.querySelector(".chat-dock-row__title")!.textContent).toBe("Subagents");
  });

  it("a child with only a parent link titles its row 'Parent'", () => {
    const parent = makeSession({ id: "p1" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "kid" });
    seedSessions([parent, child]);
    const { container } = render(<SubagentRow session={child} onOpen={vi.fn()} variant="dock" />);
    expect(container.querySelector(".chat-dock-row__title")!.textContent).toBe("Parent");
  });

  it("list-row rules key off the list ([data-dock-list]), so the compact portaled list keeps them", () => {
    const css = readFileSync("src/components/chat/subagent.css", "utf8");
    expect(css).toMatch(/\[data-dock-list="subagents"\] \.chat-subagent-row__list-body/);
    expect(css).toMatch(/\[data-dock-list="subagents"\] \.chat-subagent-row__item\[data-variant="row"\]/);
    expect(css).not.toMatch(/\.chat-subagent-row\.chat-dock-row \.chat-subagent-row__list-body/);
  });

  it("renders one dock row whose chips are the agents (needs-you first), same component as the list rows", () => {
    const parent = seedFamily();
    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} variant="dock" />);
    const row = container.querySelector('[data-dock-row="subagents"]')!;
    expect(row.classList.contains("chat-subagent-row")).toBe(true);
    const chips = Array.from(row.querySelectorAll('.chat-subagent-row__item[data-variant="chip"]'));
    expect(chips.map((c) => c.querySelector(".chat-subagent-row__label")!.textContent)).toEqual(["beta", "alpha", "gamma"]);
    chips.forEach((c) => expect(c.getAttribute("role")).toBe("button"));
    // Everything fits: no +N, no list, no chevron, and the bar is not a control.
    expect(row.querySelector(".chat-dock-row__plus")).toBeNull();
    expect(row.querySelector(".chat-dock-row__chevron svg")).toBeNull();
    expect(row.querySelector(".chat-dock-row__head")!.getAttribute("data-interactive")).toBe("false");
    // Row icon + visible title, then the chips (each chip has its own dot).
    expect(row.querySelector(".chat-dock-row__icon svg")).not.toBeNull();
    expect(row.querySelector(".chat-dock-row__title")!.textContent).toBe("Subagents");
  });

  it("a chip opens its agent (no list needed)", async () => {
    const parent = seedFamily();
    const onOpen = vi.fn();
    const { container } = render(<SubagentRow session={parent} onOpen={onOpen} variant="dock" />);
    await userEvent.click(container.querySelector('.chat-subagent-row__item[data-variant="chip"]')!);
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "c2" }));
  });

  it("+N is the button; its list holds ONLY the agents that did not fit, as full rows with a status word", async () => {
    const parent = seedFamily();
    const onOpen = vi.fn();
    await withLayout(250, async () => {
      const { container } = render(<SubagentRow session={parent} onOpen={onOpen} variant="dock" />);
      const plus = container.querySelector<HTMLElement>(".chat-dock-row__plus")!;
      expect(plus.textContent).toBe("+1");
      expect(plus.getAttribute("aria-label")).toContain("1 more subagent: gamma");
      expect(container.querySelectorAll('[data-chip-key][data-overflow="true"]').length).toBe(1);
      expect(container.querySelector(".chat-dock-row__chevron")).not.toBeNull();
      await userEvent.click(plus);
      const rows = container.querySelectorAll('.chat-subagent-row__item[data-variant="row"]');
      expect(rows.length).toBe(1);
      expect(rows[0]!.querySelector(".chat-subagent-row__label")!.textContent).toBe("gamma");
      expect(rows[0]!.querySelector(".chat-subagent-row__status")!.textContent).toBe("Idle");
      await userEvent.click(rows[0] as HTMLElement);
      expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "c3" }));
    });
  });

  it("clicking empty bar space does what +N does", async () => {
    const parent = seedFamily();
    await withLayout(250, async () => {
      const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} variant="dock" />);
      await userEvent.click(container.querySelector(".chat-dock-row__head")!);
      expect(container.querySelector('.chat-subagent-row__item[data-variant="row"]')).not.toBeNull();
    });
  });

  it("+N carries the waiting mark as long as a hidden agent waits", () => {
    const hidden = [makeSession({ id: "h1", name: "h", state: "waiting_for_human" })];
    const r = render(
      <SubagentChips lineRef={{ current: null }} hidden={hidden} urgent open={false} onToggle={vi.fn()} onHold={vi.fn()}>
        {null}
      </SubagentChips>,
    );
    expect(r.container.querySelector(".chat-dock-row__plus svg, .chat-dock-row__plus [class*=status]")).not.toBeNull();
    r.rerender(
      <SubagentChips lineRef={{ current: null }} hidden={hidden} urgent={false} open={false} onToggle={vi.fn()} onHold={vi.fn()}>
        {null}
      </SubagentChips>,
    );
    expect(r.container.querySelector(".chat-dock-row__plus")!.children.length).toBe(0);
  });

  it("dock row: subagents icon in the 14px slot and a visible 'Subagents' title before the chips", () => {
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "kid" });
    seedSessions([parent, child]);
    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} variant="dock" />);
    const head = container.querySelector(".chat-dock-row__head")!;
    expect(head.querySelector(".chat-dock-row__icon svg")).not.toBeNull();
    expect(head.querySelector(".chat-dock-row__title")!.textContent).toBe("Subagents");
    expect(head.querySelector(".chat-dock-row__title")!.nextElementSibling).toBe(container.querySelector(".chat-subagent-chips"));
    expect(head.querySelector(".chat-dock-row__count")!.textContent).toBe("1");
  });

  it("the parent link is the first chip and always fits; with no children there is no count", () => {
    const parent = makeSession({ id: "p1", name: "the-parent" });
    const child = makeSession({ id: "c1", parentSessionId: "p1", name: "kid" });
    seedSessions([parent, child]);
    const { container } = render(<SubagentRow session={child} onOpen={vi.fn()} variant="dock" />);
    const chip = container.querySelector('.chat-subagent-row__item--parent[data-variant="chip"]')!;
    expect(chip.textContent).toContain("the-parent");
    expect(chip.textContent).not.toContain("Parent");
    expect(container.querySelector(".chat-dock-row__count")).toBeNull();
  });

  it("a chip carries its own Detach button as a SIBLING; the context menu opens its Open / Detach menu", async () => {
    const parent = seedFamily();
    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} api={createMockApi()} variant="dock" />);
    const btn = container.querySelector(".chat-subagent-row__delink")!;
    expect(btn).not.toBeNull();
    expect(btn.closest(".chat-subagent-row__item")).toBeNull();
    expect(btn.previousElementSibling?.classList.contains("chat-subagent-row__item")).toBe(true);
    const { fireEvent } = await import("@testing-library/react");
    fireEvent.contextMenu(container.querySelector('.chat-subagent-row__item[data-variant="chip"]')!);
    expect(screen.getByRole("menuitem", { name: "Open" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Detach" })).toBeInTheDocument();
  });

  it("the default (header) variant keeps today's inline DOM", () => {
    const parent = seedFamily();
    const { container } = render(<SubagentRow session={parent} onOpen={vi.fn()} />);
    expect(container.querySelector("[data-dock-row]")).toBeNull();
    expect(container.querySelectorAll(".chat-subagent-row__item").length).toBe(3);
  });

  it("phone: dock row is 44px tall via the DockRow phone rule in dock.css", () => {
    // DockRow owns row height (44px phone); the subagent row must not override it.
    const css = readFileSync("src/styles/chat.css", "utf8");
    const block = css.slice(css.indexOf(".chat-subagent-row:not(.chat-dock-row)"));
    expect(/\.chat-subagent-row\.chat-dock-row\s*\{[^}]*height/.test(block)).toBe(false);
  });
});

describe("freezeOrder", () => {
  const s = (id: string) => makeSession({ id });
  it("keeps the order the user saw, drops a gone agent at once, appends a new one last", () => {
    const fresh = [s("c"), s("a"), s("d")]; // b is gone, d is new, c now sorts first
    expect(freezeOrder(fresh, ["a", "b", "c"]).map((x) => x.id)).toEqual(["a", "c", "d"]);
    expect(freezeOrder(fresh, null).map((x) => x.id)).toEqual(["c", "a", "d"]);
  });
});


describe("folded parent + detach + cross-worktree open (loop 2)", () => {
  function family() {
    const parent = makeSession({ id: "p0", name: "boss" });
    const self = makeSession({ id: "s1", name: "me", parentSessionId: "p0" });
    const kid = makeSession({ id: "k1", name: "kid", parentSessionId: "s1", worktreeId: "wt-2" });
    seedSessions([parent, self, kid]);
    return { parent, self, kid };
  }

  it("folds the parent into the Subagents card: parent chip first, then subagents; count is subagents only", () => {
    const { self } = family();
    const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} variant="dock" />);
    const keys = [...container.querySelectorAll("[data-chip-key]")].map((e) => e.getAttribute("data-chip-key"));
    expect(keys).toEqual(["p0", "k1"]);
    expect(container.querySelector(".chat-dock-row__title")!.textContent).toBe("Subagents");
    expect(container.querySelector(".chat-dock-row__count")!.textContent).toBe("1");
    expect(container.querySelector(".chat-subagent-row__parent-word")).not.toBeNull();
  });

  it("the +N list has the parent row first, then the hidden subagents (with the other worktree named)", async () => {
    const parent = makeSession({ id: "p0", name: "boss" });
    const self = makeSession({ id: "s1", name: "me", parentSessionId: "p0" });
    const kids = ["a", "b", "c"].map((n) => makeSession({ id: n, name: n, parentSessionId: "s1", worktreeId: "wt-2" }));
    useServerStore.setState({
      worktrees: [{ id: "wt-2", projectId: "proj-1", branch: "fix/db-pool", name: "w2" } as never],
    });
    seedSessions([parent, self, ...kids]);
    useServerStore.setState({ worktrees: [{ id: "wt-2", projectId: "proj-1", branch: "fix/db-pool", name: "w2" } as never] });
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const w = this.classList.contains("chat-subagent-chips") ? 250 : this.hasAttribute("data-chip-key") ? 100 : 0;
      return { width: w, height: 20, top: 0, left: 0, right: w, bottom: 20, x: 0, y: 0, toJSON() {} } as DOMRect;
    });
    const user = userEvent.setup();
    render(<SubagentRow session={self} onOpen={vi.fn()} variant="dock" />);
    spy.mockRestore();
    await user.click(screen.getByRole("button", { name: /more subagent/ }));
    const rows = [...document.querySelectorAll('[data-dock-list="subagents"] .chat-subagent-row__item')];
    expect(rows[0]!.textContent).toContain("Parent");
    expect(rows[0]!.textContent).toContain("boss");
    expect(rows.length).toBe(1 + 2);
    expect(rows[1]!.textContent).toContain("fix/db-pool");
  });

  it("every chip has Detach: parent says 'Leave parent', confirm shows Leave/Cancel, Cancel restores", async () => {
    const { self } = family();
    const api = createMockApi();
    const spy = vi.fn().mockResolvedValue({ ok: true });
    api.delinkSession = spy;
    const user = userEvent.setup();
    render(<SubagentRow session={self} onOpen={vi.fn()} api={api} variant="dock" />);
    await user.click(screen.getByLabelText("Leave parent boss"));
    expect(screen.getByText("Leave parent boss?")).toBeInTheDocument();
    await user.click(screen.getByText("Cancel"));
    expect(screen.queryByText("Leave parent boss?")).toBeNull();
    // the subagent in ANOTHER worktree detaches too
    await user.click(screen.getByLabelText("Detach kid"));
    await user.click(screen.getByText("Detach"));
    expect(spy).toHaveBeenCalledWith("k1");
  });

  it("Cancel / Esc on the 'Leave parent' confirm returns focus to the parent chip, not <body>", async () => {
    const { self } = family();
    const user = userEvent.setup();
    render(<SubagentRow session={self} onOpen={vi.fn()} api={createMockApi()} variant="dock" />);
    await user.click(screen.getByLabelText("Leave parent boss"));
    await user.click(screen.getByText("Cancel"));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement?.getAttribute("data-session-id")).toBe(self.parentSessionId);
  });

  it("CSS: the name keeps >= 12ch in a list row and the location hint ellipsizes first", () => {
    const css = readFileSync("src/components/chat/subagent.css", "utf8");
    expect(css).toMatch(/\.chat-subagent-row__label \{[^}]*min-width: 12ch/);
    expect(css).toMatch(/\.chat-subagent-row__where \{[^}]*flex: 0 100 auto;[^}]*text-overflow: ellipsis/);
  });

  it("a refused detach restores the link and says so, with Try again", async () => {
    const { self } = family();
    const api = createMockApi();
    const spy = vi.fn().mockRejectedValueOnce(new Error("no")).mockResolvedValue({ ok: true });
    api.delinkSession = spy;
    const user = userEvent.setup();
    render(<SubagentRow session={self} onOpen={vi.fn()} api={api} variant="dock" />);
    await user.click(screen.getByLabelText("Detach kid"));
    await user.click(screen.getByText("Detach"));
    const note = await screen.findByText(/Couldn't detach kid\. It is still linked\./);
    expect(note.closest(".toast")).not.toBeNull(); // the shared Toast, not bespoke markup
    expect(useServerStore.getState().sessions.find((s) => s.id === "k1")?.parentSessionId).toBe("s1");
    await user.click(screen.getByText("Try again"));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("Esc cancels the confirm", async () => {
    const { self } = family();
    const user = userEvent.setup();
    render(<SubagentRow session={self} onOpen={vi.fn()} api={createMockApi()} variant="dock" />);
    await user.click(screen.getByLabelText("Detach kid"));
    await user.keyboard("{Escape}");
    expect(screen.queryByText("Detach kid?")).toBeNull();
  });

  it("the header variant folds the parent too and its Detach buttons are labelled", () => {
    const { self } = family();
    render(<SubagentRow session={self} onOpen={vi.fn()} api={createMockApi()} />);
    expect(screen.getByLabelText("Leave parent boss")).toBeTruthy();
    expect(screen.getByLabelText("Detach kid")).toBeTruthy();
  });
});

describe("openSubagentSession — across worktrees / projects", () => {
  const store = () => ({
    layoutByWorktree: {},
    workspaceDocs: {},
    insertTileIntoWorkspaceDoc: vi.fn(),
    insertTileIntoScratchCanvas: vi.fn(),
    setActiveSession: vi.fn(),
    setActiveTerminalSession: vi.fn(),
  });

  it("another worktree: navigates to its agent route, no in-place switch", () => {
    const from = makeSession({ id: "p1", worktreeId: "wt-1" });
    const target = makeSession({ id: "c1", worktreeId: "wt-2" });
    const st = store();
    const nav = vi.fn();
    openSubagentSession(target, from, st, nav);
    expect(nav).toHaveBeenCalledWith("/worktree/wt-2/c1");
    expect(st.setActiveSession).not.toHaveBeenCalled();
  });

  it("a direct agent of a project, and a standalone direct session", () => {
    const from = makeSession({ id: "p1", worktreeId: "wt-1" });
    const nav = vi.fn();
    openSubagentSession(makeSession({ id: "d1", worktreeId: null, projectId: "proj-9" }), from, store(), nav);
    expect(nav).toHaveBeenLastCalledWith("/project/proj-9/d1");
    openSubagentSession(makeSession({ id: "d2", worktreeId: null, projectId: "" as never }), from, store(), nav);
    expect(nav).toHaveBeenLastCalledWith("/session/d2");
  });

  it("a workspace-mode target worktree gets its tile before navigating", () => {
    const from = makeSession({ id: "p1", worktreeId: "wt-1" });
    const target = makeSession({ id: "c1", worktreeId: "wt-2" });
    const st = { ...store(), layoutByWorktree: { "wt-2": { ...DEFAULT_WORKTREE_LAYOUT, layoutMode: "workspace" } } };
    const nav = vi.fn();
    openSubagentSession(target, from, st as never, nav);
    expect(st.insertTileIntoScratchCanvas).toHaveBeenCalledWith("wt-2", "agent", "c1", "wt-2");
    expect(nav).toHaveBeenCalledWith("/worktree/wt-2/c1");
  });

  it("without a navigate function a cross-context open is a no-op", () => {
    const st = store();
    openSubagentSession(makeSession({ id: "c1", worktreeId: "wt-2" }), makeSession({ id: "p1" }), st);
    expect(st.setActiveSession).not.toHaveBeenCalled();
  });
});


/** matchMedia that answers true for exactly these query strings. */
function mockMedia(...matching: string[]) {
  const orig = window.matchMedia;
  window.matchMedia = ((q: string) => ({
    matches: matching.includes(q),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  return () => (window.matchMedia = orig);
}

function layout(lineWidth: number) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const w = this.classList.contains("chat-subagent-chips") ? lineWidth : this.hasAttribute("data-chip-key") ? 100 : 0;
    return { width: w, height: 20, top: 100, left: 10, right: 10 + w, bottom: 120, x: 10, y: 100, toJSON() {} } as DOMRect;
  });
}

describe("SubagentRow dock — loop-2 fixes", () => {
  function family(n = 3) {
    const parent = makeSession({ id: "p1", name: "lead" });
    const kids = Array.from({ length: n }, (_, i) =>
      makeSession({ id: `c${i + 1}`, parentSessionId: "p1", name: `kid${i + 1}`, state: i === 0 ? "waiting_for_human" : "idle" }),
    );
    seedSessions([parent, ...kids]);
    return parent;
  }

  it("long press on a touch chip opens the sheet (Open, Detach) and the lifting finger does not open the agent", () => {
    vi.useFakeTimers();
    try {
      const self = family();
      const onOpen = vi.fn();
      const { container } = render(<SubagentRow session={self} onOpen={onOpen} api={createMockApi()} variant="dock" />);
      const chip = container.querySelector<HTMLElement>('.chat-subagent-row__item[data-variant="chip"]')!;
      fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 5, clientY: 5 });
      act(() => void vi.advanceTimersByTime(520));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      fireEvent.pointerUp(chip);
      fireEvent.click(chip);
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a short tap or a moving finger is not a long press", () => {
    vi.useFakeTimers();
    try {
      const self = family();
      const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} api={createMockApi()} variant="dock" />);
      const chip = container.querySelector<HTMLElement>('.chat-subagent-row__item[data-variant="chip"]')!;
      fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 5, clientY: 5 });
      fireEvent.pointerMove(chip, { clientX: 60, clientY: 5 });
      act(() => void vi.advanceTimersByTime(700));
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the sheet's Detach asks IN the sheet (no second popup), Detach confirms, Cancel closes", async () => {
    const self = family();
    const api = createMockApi();
    const spy = vi.fn().mockResolvedValue({ ok: true });
    api.delinkSession = spy;
    const user = userEvent.setup();
    const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} api={api} variant="dock" />);
    fireEvent.contextMenu(container.querySelector('.chat-subagent-row__item[data-variant="chip"]')!);
    await user.click(screen.getByRole("menuitem", { name: "Detach" }));
    const ask = screen.getByRole("alertdialog", { name: "Detach kid1?" });
    expect(ask.classList.contains("chat-subagent-sheet")).toBe(true);
    expect(document.querySelector(".chat-subagent-row__confirm-popup")).toBeNull();
    expect(screen.getByText("It keeps running. It is no longer listed here.")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Detach" }));
    expect(spy).toHaveBeenCalledWith("c1");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("the sheet's Open opens the agent; Esc closes the sheet", async () => {
    const self = family();
    const onOpen = vi.fn();
    const user = userEvent.setup();
    const { container } = render(<SubagentRow session={self} onOpen={onOpen} api={createMockApi()} variant="dock" />);
    const chip = () => container.querySelector('.chat-subagent-row__item[data-variant="chip"]')!;
    fireEvent.contextMenu(chip());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(chip());
    await user.click(screen.getByRole("menuitem", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }));
  });

  it("a chip's confirm opens ABOVE the chip, inside the card", async () => {
    const self = family();
    const user = userEvent.setup();
    const spy = layout(400);
    try {
      render(<SubagentRow session={self} onOpen={vi.fn()} api={createMockApi()} variant="dock" />);
      await user.click(screen.getByLabelText("Detach kid1"));
      const pop = document.querySelector<HTMLElement>(".chat-subagent-row__confirm-popup")!;
      expect(pop.style.bottom).not.toBe("");
      expect(pop.style.top).toBe("");
      expect(pop.getAttribute("role")).toBe("alertdialog");
    } finally {
      spy.mockRestore();
    }
  });

  it("a list row asks IN PLACE: the question and Detach / Cancel replace the row's right end", async () => {
    const self = family();
    const api = createMockApi();
    const spy = vi.fn().mockResolvedValue({ ok: true });
    api.delinkSession = spy;
    const user = userEvent.setup();
    const restore = layout(60);
    try {
      const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} api={api} variant="dock" />);
      await user.click(container.querySelector(".chat-dock-row__plus")!);
      const inList = () => within(document.querySelector<HTMLElement>('[data-dock-list="subagents"]')!);
      await user.click(inList().getByLabelText("Detach kid2"));
      const ask = screen.getByRole("alertdialog", { name: "Detach kid2?" });
      expect(ask.closest('[data-dock-list="subagents"]')).not.toBeNull();
      expect(ask.querySelector(".chat-subagent-row__confirm-btn")).not.toBeNull();
      expect(document.querySelector(".chat-subagent-row__confirm-popup")).toBeNull();
      expect(document.activeElement).toBe(within(ask).getByRole("button", { name: "Cancel" }));
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("alertdialog")).toBeNull();
      await user.click(inList().getByLabelText("Detach kid2"));
      await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Detach" }));
      expect(spy).toHaveBeenCalledWith("c2");
    } finally {
      restore.mockRestore();
    }
  });

  it("touch: the icon and title open the FULL list even when every chip fits", async () => {
    const restore = mockMedia("(pointer: coarse)");
    try {
      const self = family(2);
      const user = userEvent.setup();
      const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} api={createMockApi()} variant="dock" />);
      expect(container.querySelector(".chat-dock-row__plus")).toBeNull();
      await user.click(container.querySelector(".chat-dock-row__title")!);
      const rows = [...document.querySelectorAll('[data-dock-list="subagents"] .chat-subagent-row__item[data-variant="row"]')];
      expect(rows.map((r) => r.querySelector(".chat-subagent-row__label")!.textContent)).toEqual(["kid1", "kid2"]);
      // The list stays open although nothing is hidden.
      expect(container.querySelector('[data-dock-row="subagents"]')!.getAttribute("data-open")).toBe("true");
    } finally {
      restore();
    }
  });

  it("no touch, everything fits: no list and the bar is not a control", () => {
    const self = family(2);
    const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} api={createMockApi()} variant="dock" />);
    expect(container.querySelector(".chat-dock-row__head")!.getAttribute("data-interactive")).toBe("false");
  });

  it("narrow segment: parent + subagents with no room read 'Subagents ↑ 3 !' as ONE button opening parent + all", async () => {
    const parent = makeSession({ id: "p0", name: "boss" });
    const self = makeSession({ id: "s1", name: "me", parentSessionId: "p0" });
    const kids = ["a", "b", "c"].map((n, i) => makeSession({ id: n, name: n, parentSessionId: "s1", state: i === 1 ? "waiting_for_human" : "idle" }));
    seedSessions([parent, self, ...kids]);
    const restore = layout(40);
    const user = userEvent.setup();
    try {
      const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} variant="dock" />);
      const seg = container.querySelector<HTMLElement>(".chat-dock-row__plus")!;
      expect(seg.textContent).toBe("↑3!");
      expect(seg.getAttribute("data-form")).toBe("count");
      expect(seg.getAttribute("aria-label")).toContain("parent boss");
      expect(container.querySelector(".chat-dock-row__title")!.textContent).toBe("Subagents");
      await user.click(seg);
      const rows = [...document.querySelectorAll('[data-dock-list="subagents"] .chat-subagent-row__item')];
      expect(rows.length).toBe(1 + 3);
      expect(rows[0]!.textContent).toContain("boss");
    } finally {
      restore.mockRestore();
    }
  });

  it("narrow segment, parent only and no room for the name: 'Parent' + the parent's dot, no number", () => {
    const parent = makeSession({ id: "p0", name: "boss" });
    const self = makeSession({ id: "s1", name: "me", parentSessionId: "p0" });
    seedSessions([parent, self]);
    const restore = layout(10);
    try {
      const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} variant="dock" />);
      const seg = container.querySelector<HTMLElement>(".chat-dock-row__plus")!;
      expect(seg.textContent).toBe("");
      expect(seg.querySelector(".status-dot, .status-spinner")).not.toBeNull();
      expect(seg.getAttribute("aria-label")).toBe("Parent boss");
      expect(container.querySelector(".chat-dock-row__title")!.textContent).toBe("Parent");
    } finally {
      restore.mockRestore();
    }
  });

  it("after a detach, focus goes to the next chip, else +N, else the composer", async () => {
    const self = family(3);
    const api = createMockApi();
    api.delinkSession = vi.fn().mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    const { container } = render(<SubagentRow session={self} onOpen={vi.fn()} api={api} variant="dock" />);
    // chips: kid1 (waits, first), kid2, kid3
    await user.click(screen.getByLabelText("Detach kid1"));
    await user.click(screen.getByRole("button", { name: "Detach" }));
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-session-id")).toBe("c2"));
    expect(container.querySelector('[data-chip-key="c1"]')).toBeNull();
  });

  it("the last detach hands focus to the composer", async () => {
    const self = family(1);
    const api = createMockApi();
    api.delinkSession = vi.fn().mockResolvedValue({ ok: true });
    const focus = vi.fn();
    const { ChatDock } = await import("./dock/ChatDock");
    const user = userEvent.setup();
    render(
      <ChatDock focusComposer={focus}>
        <SubagentRow session={self} onOpen={vi.fn()} api={api} variant="dock" />
      </ChatDock>,
    );
    await user.click(screen.getByLabelText("Detach kid1"));
    await user.click(screen.getByRole("button", { name: "Detach" }));
    await vi.waitFor(() => expect(focus).toHaveBeenCalled());
  });

  it("CSS: the long-press chip suppresses selection and chips use the dock font", () => {
    const css = readFileSync("src/components/chat/subagent.css", "utf8");
    expect(css).toMatch(/font: inherit/);
    expect(css).toMatch(/-webkit-touch-callout: none/);
  });
});
