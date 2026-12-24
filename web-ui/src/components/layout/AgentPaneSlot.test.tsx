import { useEffect, type ReactNode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ApiInstance } from "@/api";
import { createMockApi } from "@/api/mock";
import type { AccountSummary, Session } from "@/api/types";
import { __resetForDemo, useModesStore } from "@/store/modesStore";
import { useWorkspaceStore } from "@/hooks/useStore";

// Instrument TerminalPane to count mounts/unmounts and expose its sessionId prop.
let terminalMounts = 0;
let terminalUnmounts = 0;

vi.mock("./TerminalPane", () => ({
  TerminalPane: ({
    sessionId,
    channelToggle,
    focusOnMount,
  }: {
    sessionId: string | null;
    channelToggle?: ReactNode;
    focusOnMount?: boolean;
  }) => {
    useEffect(() => {
      terminalMounts += 1;
      return () => {
        terminalUnmounts += 1;
      };
    }, []);
    // The real TerminalPane decides the toggle's placement (top-right overlay
    // while live, in-flow below the exited banner). Here we just surface whether
    // AgentPaneSlot handed it the toggle at all.
    return (
      <div data-testid="terminal" data-session={sessionId ?? "null"} data-focus={String(focusOnMount)}>
        {channelToggle}
      </div>
    );
  },
}));

vi.mock("./ChatPane", () => ({
  ChatPane: ({ visible, focusOnMount }: { visible: boolean; focusOnMount?: boolean }) => (
    <div data-testid="chatpane" data-visible={String(visible)} data-focus={String(focusOnMount)} />
  ),
}));

// Same reasoning: the terminal upload control (item 3) also fetches modes on
// its own — stub it out too.
vi.mock("./TerminalAttachmentUpload", () => ({
  TerminalAttachmentUpload: () => <div data-testid="attachment-upload" />,
}));

// Import AFTER the mocks are registered (vi.mock is hoisted, but keep it explicit).
import { AgentPaneSlot } from "./AgentPaneSlot";
import { usePaneDialogs } from "@/hooks/usePaneDialogs";
import { useResetProgress } from "@/hooks/useResetProgress";
import userEvent from "@testing-library/user-event";

// A real mock API: the pane now owns one `useScheduledSends` call and hosts the
// Schedule button, both of which talk to the API on mount.
const api = createMockApi({ simulateOutput: false }) as unknown as ApiInstance;

function session(id: string, channel: "tmux" | "pty" | "json"): Session {
  return {
    id,
    worktreeId: "wt-1",
    projectId: "proj-a",
    modeId: "mode-1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "",
    channel,
    createdAt: "",
  };
}

describe("AgentPaneSlot remount invariant (4.T5 / Decision 14)", () => {
  beforeEach(async () => {
    terminalMounts = 0;
    terminalUnmounts = 0;
    // Status borders default to OFF; the border-class tests below opt in.
    const { useWorkspaceStore } = await import("@/hooks/useStore");
    useWorkspaceStore.setState({ showAgentStatusBorders: true });
  });

  it("keeps TerminalPane mounted when switching a tab between TTY and JSON agents", () => {
    const { container, rerender } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    const term = () => container.querySelector('[data-testid="terminal"]');
    const chat = () => container.querySelector('[data-testid="chatpane"]');

    expect(terminalMounts).toBe(1);
    expect(term()?.getAttribute("data-session")).toBe("tty1");
    expect(chat()?.getAttribute("data-visible")).toBe("false");

    // TTY → JSON: terminal must NOT remount; it receives sessionId=null.
    rerender(<AgentPaneSlot api={api} sessionId="js1" session={session("js1", "json")} />);
    expect(terminalMounts).toBe(1);
    expect(terminalUnmounts).toBe(0);
    expect(term()?.getAttribute("data-session")).toBe("null");
    expect(chat()?.getAttribute("data-visible")).toBe("true");

    // JSON → TTY: still no remount; the real sessionId flows back in.
    rerender(<AgentPaneSlot api={api} sessionId="tty2" session={session("tty2", "pty")} />);
    expect(terminalMounts).toBe(1);
    expect(terminalUnmounts).toBe(0);
    expect(term()?.getAttribute("data-session")).toBe("tty2");
    expect(chat()?.getAttribute("data-visible")).toBe("false");
  });

  it("leaves TTY behavior unchanged for a terminal-channel agent (5.T4)", () => {
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    expect(terminalMounts).toBe(1);
    expect(container.querySelector('[data-testid="terminal"]')?.getAttribute("data-session")).toBe("tty1");
    expect(container.querySelector('[data-testid="chatpane"]')?.getAttribute("data-visible")).toBe("false");
  });

  it("shows the upload overlay for a live terminal session", () => {
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    expect(container.querySelector('[data-testid="attachment-upload"]')).not.toBeNull();
  });

  it("shows the account control for a terminal agent on a two-account CLI (R1F-12)", async () => {
    const { useServerStore } = await import("@/hooks/useServerStore");
    const base = {
      cli: "claude",
      label: null,
      email: null,
      plan: null,
      method: "sign_in" as const,
      auth: "signed_in" as const,
      limited: null,
      createdAt: null,
    };
    useServerStore.setState({
      accounts: [
        { ...base, id: "system", displayName: "System login", isDefault: true, method: "system" as const },
        { ...base, id: "acc_work", displayName: "Work", isDefault: false },
      ],
      accountsLoaded: true,
    });
    useModesStore.setState({ modes: new Map([["mode-1", { id: "mode-1", cli: "claude" } as never]]) });
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={{ ...session("tty1", "tmux"), accountId: "acc_work" }} />,
    );
    expect(container.querySelector('[aria-label="Account: Work"]')).not.toBeNull();
    useServerStore.setState({ accounts: [], accountsLoaded: false });
    useModesStore.setState({ modes: new Map() });
  });

  it.each<[string, Pick<AccountSummary, "auth" | "limited">, RegExp]>([
    ["signed out", { auth: "signed_out", limited: null }, /Work is signed out/],
    [
      "limited",
      { auth: "signed_in", limited: { windowId: "five_hour", resetsAt: null, source: "poller" } },
      /Work reached its five hour limit\./,
    ],
  ])("shows one strip under the bar for a Terminal session whose account is %s", async (_name, state, text) => {
    const { useServerStore } = await import("@/hooks/useServerStore");
    useServerStore.setState({
      accounts: [
        {
          id: "acc_work",
          cli: "claude",
          label: null,
          displayName: "Work",
          email: null,
          plan: null,
          method: "sign_in",
          isDefault: true,
          createdAt: null,
          ...state,
        },
      ],
      accountsLoaded: true,
    });
    useModesStore.setState({ modes: new Map([["mode-1", { id: "mode-1", cli: "claude" } as never]]) });
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={{ ...session("tty1", "tmux"), accountId: "acc_work" }} />,
    );
    const banner = container.querySelector(".agent-pane-top > .agent-bar + .account-banner");
    expect(banner?.textContent?.replace(/\s+/g, " ")).toMatch(text);
    expect(container.querySelectorAll(".account-banner")).toHaveLength(1);
    useServerStore.setState({ accounts: [], accountsLoaded: false });
    useModesStore.setState({ modes: new Map() });
  });

  it("renders the agent bar for a terminal agent session", () => {
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    const bar = container.querySelector(".agent-pane-top .agent-bar");
    expect(bar).not.toBeNull();
  });

  it("puts Chat options immediately right of the Schedule button in the terminal header", async () => {
    useModesStore.setState({ modes: new Map([["mode-1", { id: "mode-1", cli: "claude" } as never]]), loaded: true });
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    const header = container.querySelector(".agent-bar") as HTMLElement;
    const schedule = await within(header).findByRole("button", { name: /^Schedule message/ });
    expect(schedule.nextElementSibling).toBe(within(header).getByRole("button", { name: "Chat options" }));
  });

  it("does not render a terminal bar for a JSON (Rich Chat) session", () => {
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="js1" session={session("js1", "json")} />,
    );
    expect(container.querySelector(".agent-bar")).toBeNull();
  });

  it("3.T3 — hides the upload overlay for a session marked done (its pane is released)", () => {
    // "Mark as done" kills the tmux/pty process just like an exit does, so the
    // live-terminal-only upload overlay must be gated for `done` too.
    const done: Session = { ...session("tty1", "tmux"), state: "done", lifecycleState: "done" };
    const { container } = render(<AgentPaneSlot api={api} sessionId="tty1" session={done} />);
    expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="attachment-upload"]')).toBeNull();
  });

  it("hides the upload overlay when exited (Resume banner bug)", () => {
    // The channel toggle now lives inside TerminalPane, which renders it in
    // normal flow BELOW its own "Session exited / Resume" banner (no overlap),
    // so AgentPaneSlot keeps passing it even when exited. The upload overlay is
    // a plain top-corner overlay that only makes sense live, so it stays gated.
    const exited: Session = { ...session("tty1", "tmux"), state: "exited", lifecycleState: "exited" };
    const { container } = render(<AgentPaneSlot api={api} sessionId="tty1" session={exited} />);
    expect(terminalMounts).toBe(1);
    expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="attachment-upload"]')).toBeNull();
  });

  it("2.T3 — a tab-strip drag-reorder (sortOrder-only change) does not remount the pane", () => {
    // TabsStrip/LeftSidebar never render TerminalPane/ChatPane themselves —
    // AgentPaneSlot only cares about `sessionId`/`session`, driven by
    // `activeSessionId` (Workspace.tsx), never by tab/row order. Reordering
    // changes a session's `sortOrder` (Part 03 Phase 2) and re-sorts the tab
    // strip's own list, but must never touch AgentPaneSlot's identity/props
    // in a way that remounts it.
    const s = session("tty1", "tmux");
    const { container, rerender } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={s} />,
    );
    expect(terminalMounts).toBe(1);

    rerender(<AgentPaneSlot api={api} sessionId="tty1" session={{ ...s, sortOrder: 42 }} />);
    expect(terminalMounts).toBe(1);
    expect(terminalUnmounts).toBe(0);
    expect(container.querySelector('[data-testid="terminal"]')?.getAttribute("data-session")).toBe("tty1");
  });

  // --- Colored border reflects live `.state`, not stale `.lifecycleState` ---
  // Regression: the live `session:state` WS handler (useServerSync.ts) only
  // ever patches `.state` on the session object, never `.lifecycleState` (that
  // field is only set from the initial REST fetch, or by the dev-only
  // state-simulation panel which patches both — masking this bug in manual
  // testing via that panel). Reading `.lifecycleState` for the border color
  // left it permanently stuck on the value from page load.
  it("borders the pane by `session.state`, ignoring a stale/mismatched `session.lifecycleState`", () => {
    const s: Session = {
      ...session("tty1", "tmux"),
      state: "waiting_for_human",
      lifecycleState: "exited", // deliberately stale/wrong — must be ignored
    };
    const { container } = render(<AgentPaneSlot api={api} sessionId="tty1" session={s} />);
    const root = container.querySelector(".agent-pane-slot");
    expect(root?.className).toContain("agent-pane-slot--waiting_for_human");
    expect(root?.className).not.toContain("agent-pane-slot--exited");
  });

  // --- PR colour is resolved by the CALLER (Workspace.tsx), branch-guarded here ---
  // BLOCKING-2 / cross-worktree pane test gap: Workspace.tsx's `renderWorktreePane`
  // resolves `branch`/`pr` from the pane SESSION's own `worktreeId`
  // (`worktrees.find((w) => w.id === paneSession.worktreeId)`), not the
  // route's `activeWorktreeId` — because a pane can belong to a worktree
  // other than whatever is currently active (a saved workspace doc's
  // cross-worktree tile set). A regression back to `activeWorktreeId` would
  // be invisible unless something asserts the pane colours correctly off of
  // `branch`/`pr` props alone, independent of any notion of "active" —
  // AgentPaneSlot itself has no such notion, so this is exactly that check.
  it("colours the pane agent-pane-slot--pr-open when `pr`/`branch` are supplied, regardless of any 'active worktree' concept", () => {
    const s: Session = { ...session("tty1", "tmux"), state: "idle" };
    const { container } = render(
      <AgentPaneSlot
        api={api}
        sessionId="tty1"
        session={s}
        branch="feature-x"
        pr={{ state: "open", number: 9, checkedAt: "", prBranch: "feature-x" }}
      />,
    );
    const root = container.querySelector(".agent-pane-slot");
    expect(root?.className).toContain("agent-pane-slot--pr-open");
  });

  it("suppresses the PR colour when `pr.prBranch` does not match the supplied `branch` (D20 branch guard)", () => {
    const s: Session = { ...session("tty1", "tmux"), state: "idle" };
    const { container } = render(
      <AgentPaneSlot
        api={api}
        sessionId="tty1"
        session={s}
        branch="new-branch"
        pr={{ state: "open", number: 9, checkedAt: "", prBranch: "old-branch" }}
      />,
    );
    const root = container.querySelector(".agent-pane-slot");
    expect(root?.className).not.toContain("agent-pane-slot--pr-open");
  });

  it("hides the status border entirely when the showAgentStatusBorders toggle is off", async () => {
    const { useWorkspaceStore } = await import("@/hooks/useStore");
    const prev = useWorkspaceStore.getState().showAgentStatusBorders;
    // Flip the store BEFORE mounting, so the component's initial render already
    // reflects it — a post-mount setState would need an act() wrapper here.
    useWorkspaceStore.setState({ showAgentStatusBorders: false });
    try {
      const s: Session = { ...session("tty1", "tmux"), state: "waiting_for_human" };
      const { container, unmount } = render(<AgentPaneSlot api={api} sessionId="tty1" session={s} />);
      const root = container.querySelector(".agent-pane-slot");
      expect(root?.className).not.toContain("agent-pane-slot--waiting_for_human");
      // Unmount before restoring the store so the restore-setState below (which
      // RTL's own auto-cleanup can't precede) doesn't update a still-subscribed,
      // still-mounted component outside of act().
      unmount();
    } finally {
      useWorkspaceStore.setState({ showAgentStatusBorders: prev });
    }
  });

  // --- Canvas mode never steals focus (navigation-focus-change) ---
  // In workspace-canvas mode the panes are floating tiles the user clicks
  // between; focus must never be yanked onto them. AgentPaneSlot is what
  // translates `canvasMode` into `focusOnMount={false}` on both child panes.
  it("passes focusOnMount=true to both panes in classic mode (default)", () => {
    const { getByTestId } = render(<AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />);
    expect(getByTestId("terminal").dataset.focus).toBe("true");
    expect(getByTestId("chatpane").dataset.focus).toBe("true");
  });

  it("passes focusOnMount=false to both panes in canvas mode", () => {
    const { getByTestId } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} canvasMode />,
    );
    expect(getByTestId("terminal").dataset.focus).toBe("false");
    expect(getByTestId("chatpane").dataset.focus).toBe("false");
  });

  // --- Pane-scoped dialog host (Decision 8) ---
  it("opens the dialog inside .agent-pane-slot without remounting TerminalPane", () => {
    usePaneDialogs.getState()._reset();
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    expect(terminalMounts).toBe(1);
    expect(container.querySelector(".pane-dialog-host")).toBeNull();

    act(() => usePaneDialogs.getState().open("tty1", "fresh"));

    expect(terminalMounts).toBe(1);
    expect(terminalUnmounts).toBe(0);
    const host = container.querySelector(".pane-dialog-host");
    expect(host).not.toBeNull();
    expect(host!.closest(".agent-pane-slot")).toBe(container.querySelector(".agent-pane-slot"));
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("closing the dialog leaves TerminalPane mounted", () => {
    usePaneDialogs.getState()._reset();
    const { container } = render(
      <AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    act(() => usePaneDialogs.getState().open("tty1", "switch"));
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => usePaneDialogs.getState().close("tty1"));
    expect(container.querySelector(".pane-dialog-host")).toBeNull();
    expect(terminalMounts).toBe(1);
    expect(terminalUnmounts).toBe(0);
  });

  it("shows the summary Cancel bar in the terminal header overlay and calls cancelReset", async () => {
    useResetProgress.setState({ active: {} });
    const cancelReset = vi.fn().mockResolvedValue({ ok: true, cancelled: true });
    const localApi = Object.assign(createMockApi({ simulateOutput: false }), { cancelReset }) as unknown as ApiInstance;
    useResetProgress.getState().start("tty1", "summary");
    const { container } = render(
      <AgentPaneSlot api={localApi} sessionId="tty1" session={session("tty1", "tmux")} />,
    );
    expect(container.querySelector(".agent-bar .reset-pending-bar")).not.toBeNull();
    expect(screen.getByText("Writing the summary… up to 2 min")).toBeTruthy();
    await userEvent.click(screen.getByText("Writing the summary… up to 2 min"));
    expect(cancelReset).toHaveBeenCalledWith("tty1");
    useResetProgress.setState({ active: {} });
  });

  it("shows the waiting bar for whenBusy=wait", () => {
    useResetProgress.setState({ active: {} });
    useResetProgress.getState().start("tty1", "waiting");
    render(<AgentPaneSlot api={api} sessionId="tty1" session={session("tty1", "tmux")} />);
    expect(screen.getByText("Waiting for the current turn…")).toBeTruthy();
    useResetProgress.setState({ active: {} });
  });

  it("opens the Previous sessions dialog for a chain with predecessors", async () => {
    usePaneDialogs.getState()._reset();
    const { useServerStore } = await import("@/hooks/useServerStore");
    const head = session("tty1", "tmux");
    const pred: Session = {
      ...session("tty0", "tmux"),
      archivedAt: "2026-01-01T00:00:00Z",
      supersededBy: "tty1",
      handoffSummary: "Goal: ship it.",
    };
    useServerStore.setState({ sessions: [pred, head] });
    render(<AgentPaneSlot api={api} sessionId="tty1" session={head} />);
    act(() => usePaneDialogs.getState().open("tty1", "previous"));
    expect(await screen.findByRole("dialog", { name: "Previous sessions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Show summary/ })).toBeTruthy();
    expect(terminalMounts).toBe(1);
  });
});

describe("AgentPaneSlot scheduled sends (Terminal)", () => {
  const fireAt = () => new Date(Date.now() + 3_600_000).toISOString();
  const pendingRow = (id: string, extra: object = {}) => ({ id, message: `msg ${id}`, fireAt: fireAt(), channel: "tmux", ...extra });
  const emitScheduled = (a: ReturnType<typeof createMockApi>, sessionId: string, over: object = {}) =>
    a.__test.emit({
      type: "session:scheduled",
      sessionId,
      scheduledSends: [],
      scheduledFailed: [],
      scheduledTurnIds: [],
      ...over,
    } as Parameters<typeof a.__test.emit>[0]);

  beforeEach(() => {
    terminalMounts = 0;
    terminalUnmounts = 0;
    useModesStore.getState()._reset();
    __resetForDemo();
  });

  it("9.T5 — the strip sits under the bar in the top stack, with no measured offset", async () => {
    const a = createMockApi({ simulateOutput: false });
    const { container } = render(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={session("tty1", "tmux")} />);
    act(() => emitScheduled(a, "tty1", { scheduledSends: [pendingRow("a")] }));
    const stack = container.querySelector(".agent-pane-top")!;
    expect(stack).not.toBeNull();
    // The strip's visually hidden status node (absolutely positioned) is not a layout row.
    expect(Array.from(stack.children).map((c) => c.className.split(" ")[0]).filter((c) => c !== "sched-strip__live")).toEqual([
      "agent-bar",
      "sched-strip",
    ]);
    expect(stack.getAttribute("style")).toBeNull();
    expect(stack.querySelector(".sched-strip")!.getAttribute("style")).toBeNull();
    expect(stack.querySelector(".sched-strip")!.className).toContain("sched-strip--inline");
  });

  it("9.T3 — TerminalPane keeps its element and mount count when rows appear, the button toggles, and the agent exits and resumes", async () => {
    const a = createMockApi({ simulateOutput: false });
    const live = session("tty1", "tmux");
    const { container, rerender } = render(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={live} />);
    const term = container.querySelector('[data-testid="terminal"]');
    expect(terminalMounts).toBe(1);

    act(() => emitScheduled(a, "tty1", { scheduledSends: [pendingRow("a")] }));
    expect(container.querySelector('[data-testid="terminal"]')).toBe(term);

    const button = await screen.findByRole("button", { name: "Schedule message (1 scheduled)" });
    await userEvent.click(button);
    expect(await screen.findByRole("dialog", { name: "Schedule message" })).toBeTruthy();
    await userEvent.click(button);
    expect(container.querySelector('[data-testid="terminal"]')).toBe(term);

    rerender(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={{ ...live, state: "exited" }} />);
    expect(container.querySelector(".agent-pane-top .sched-strip")).not.toBeNull();
    rerender(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={{ ...live, state: "idle" }} />);
    expect(container.querySelector(".agent-pane-top .sched-strip")).not.toBeNull();

    expect(container.querySelector('[data-testid="terminal"]')).toBe(term);
    expect(terminalMounts).toBe(1);
    expect(terminalUnmounts).toBe(0);
  });

  it.each(["exited", "done"] as const)(
    "9.T3 — a %s agent shows the inline strip: pending (Edit, Cancel, Send now disabled), failed (Retry disabled, Copy as text)",
    async (state) => {
      const a = createMockApi({ simulateOutput: false });
      const { container } = render(
        <AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={{ ...session("tty1", "tmux"), state, lifecycleState: state }} />,
      );
      act(() =>
        emitScheduled(a, "tty1", {
          scheduledSends: [pendingRow("p1")],
          scheduledFailed: [
            { id: "f1", message: "failed text", fireAt: fireAt(), failureReason: "Agent exited, not delivered", failureKind: "agent_exited", channel: "tmux" },
          ],
        }),
      );
      const strip = container.querySelector(".sched-strip--inline") as HTMLElement;
      expect(strip).not.toBeNull();
      const send = within(strip).getByRole("button", { name: "Send now" }) as HTMLButtonElement;
      expect(send.disabled).toBe(true);
      expect(send.title).toBe("Agent isn't running");
      expect((within(strip).getByRole("button", { name: "Reschedule message" }) as HTMLButtonElement).disabled).toBe(false);
      expect((within(strip).getByRole("button", { name: "Cancel scheduled message" }) as HTMLButtonElement).disabled).toBe(false);
      expect((within(strip).getByRole("button", { name: "Retry scheduled send" }) as HTMLButtonElement).disabled).toBe(true);
      expect(within(strip).getByRole("button", { name: "Copy as text" })).toBeTruthy();
      expect(terminalMounts).toBe(1);
      expect(terminalUnmounts).toBe(0);
    },
  );

  it("uses the live sessionStates entry, not the session record, for the not-running gate", () => {
    const a = createMockApi({ simulateOutput: false });
    // Record says exited, but the live map says it is working again (resume in
    // flight): the pane is live (overlay strip, not the inline exited one) and
    // Send now is enabled.
    return import("@/hooks/useStore").then(({ useWorkspaceStore }) => {
      useWorkspaceStore.setState({ sessionStates: { tty1: "working" } });
      const { container } = render(
        <AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={{ ...session("tty1", "tmux"), state: "exited" }} />,
      );
      act(() => emitScheduled(a, "tty1", { scheduledSends: [pendingRow("p1")] }));
      const strip = container.querySelector(".sched-strip") as HTMLElement;
      expect((within(strip).getByRole("button", { name: "Send now" }) as HTMLButtonElement).disabled).toBe(false);
      useWorkspaceStore.setState({ sessionStates: {} });
    });
  });

  it("9.T3 — Edit on a pending Terminal row opens the Reschedule popover and reschedules", async () => {
    // Pin Date only (timers stay real): `fireAt` = now + 1h must not land in a DST-repeated hour of the run's zone.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-15T12:00:00Z") });
    try {
    const a = createMockApi({ simulateOutput: false });
    const edit = vi.spyOn(a, "editScheduledMessage");
    const { container } = render(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={session("tty1", "tmux")} />);
    act(() => emitScheduled(a, "tty1", { scheduledSends: [pendingRow("p1")] }));
    await userEvent.click(within(container.querySelector(".sched-strip") as HTMLElement).getByRole("button", { name: "Reschedule message" }));
    const dialog = await screen.findByRole("dialog", { name: "Reschedule" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Schedule" }));
    await waitFor(() => expect(edit).toHaveBeenCalledWith("tty1", "p1", { fireAt: expect.any(String) }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reschedule" })).toBeNull());
    expect(terminalMounts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("9.T3 — a failed Cancel shows its error on the inline line under the strip", async () => {
    const a = createMockApi({ simulateOutput: false });
    vi.spyOn(a, "cancelScheduledMessage").mockRejectedValue(new Error(JSON.stringify({ error: "Message is already being pasted", code: "ALREADY_DELIVERING" })));
    const { container } = render(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={session("tty1", "tmux")} />);
    act(() => emitScheduled(a, "tty1", { scheduledSends: [pendingRow("p1", { phase: "waiting" })] }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel scheduled message" }));
    const line = await waitFor(() => {
      const el = container.querySelector(".agent-pane-top .sched-strip-error");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(line.textContent).toContain("Message is already being pasted");
    await userEvent.click(within(line).getByRole("button", { name: "Dismiss error" }));
    expect(container.querySelector(".sched-strip-error")).toBeNull();
  });

  it("9.T7 — one GET /schedule and one subscribe per mount (button and strip share the instance)", async () => {
    const a = createMockApi({ simulateOutput: false });
    const get = vi.spyOn(a, "getScheduledMessages");
    const sub = vi.spyOn(a, "subscribe");
    render(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="tty1" session={session("tty1", "tmux")} />);
    await screen.findByRole("button", { name: "Schedule message" });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("tty1");
    expect(sub.mock.calls.filter(([ids]) => ids.includes("tty1"))).toHaveLength(1);
  });

  it("does not fetch or render a strip for a Rich Chat session (ChatPane owns that)", () => {
    const a = createMockApi({ simulateOutput: false });
    const get = vi.spyOn(a, "getScheduledMessages");
    const { container } = render(<AgentPaneSlot api={a as unknown as ApiInstance} sessionId="js1" session={session("js1", "json")} />);
    expect(get).not.toHaveBeenCalled();
    expect(container.querySelector(".sched-strip")).toBeNull();
  });

  it("E1 — renders the terminal waiting strip in the overlay stack for live approval prompts and hides it when answered", () => {
    const a = createMockApi({ simulateOutput: false });
    useWorkspaceStore.setState({ sessionStates: { tty1: "waiting_for_human" } });
    const { container } = render(
      <AgentPaneSlot
        api={a as unknown as ApiInstance}
        sessionId="tty1"
        session={{ ...session("tty1", "tmux"), state: "working", stateReason: "approval" }}
      />,
    );
    const strip = container.querySelector(".agent-pane-top > .perm-term-waiting");
    expect(strip).not.toBeNull();
    expect(strip?.getAttribute("role")).toBe("status");
    expect(strip?.textContent).toContain("Waiting for approval in the terminal. Answer it below.");
    expect(strip?.querySelector(".perm-term-waiting__mark")).not.toBeNull();

    act(() => {
      useWorkspaceStore.setState({ sessionStates: { tty1: "working" } });
    });
    expect(container.querySelector(".agent-pane-top > .perm-term-waiting")).toBeNull();
    useWorkspaceStore.setState({ sessionStates: {} });
  });
});
