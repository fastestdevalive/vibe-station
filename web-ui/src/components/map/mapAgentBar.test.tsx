import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createMockApi } from "@/api/mock";
import type { Session } from "@/api/types";
import { AgentBar } from "@/components/agent/AgentBar";
import { mapBarCollapse, useAgentPaneBar } from "@/components/agent/useAgentPaneBar";
import { PaneMenuItems } from "@/components/chat-options/PaneMenuItems";
import { registerFindPane } from "@/components/chat/find/findRegistry";
import {
  publishAgentPanes,
  publishMapAgentPane,
  useAgentPane,
  useAgentPanes,
  type AgentPaneActions,
} from "@/components/layout/agentPanes";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { PaneHostLayer } from "@/components/layout/PaneHostLayer";
import { useServerStore } from "@/hooks/useServerStore";
import { MapAgentPane } from "./MapAgentPane";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    worktreeId: "wt-1",
    projectId: "proj-1",
    dir: "",
    cli: "claude",
    modeId: "m1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "s1",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastTurnEndedAt: null,
    lastViewedAt: null,
    ...overrides,
  };
}

function BarHarness({ session }: { session: Session }) {
  const bar = useAgentPaneBar(session, "Agent One");
  const pane = useAgentPane(session.id);
  return (
    <div data-testid="agent-bar" {...bar.barProps}>
      <span {...bar.nameProps}>Agent One</span>
      {bar.controls}
      {pane ? (
        <div data-testid="pane-menu">
          <PaneMenuItems pane={pane} onView={() => {}} subRow={() => ({})} onDone={() => {}} />
        </div>
      ) : null}
    </div>
  );
}

describe("MapAgentPane AgentBar override", () => {
  beforeEach(() => {
    publishMapAgentPane(null);
    publishAgentPanes({}, null);
  });

  it("replaces BaseWorkspace actions for fullscreen/close and strips split/hide/take-out items", () => {
    const sess = makeSession();
    const baseDismiss = vi.fn();
    const baseFullscreen = vi.fn();
    const baseTabMenu = vi.fn(() => [{ label: "Split right", onSelect: vi.fn() }]);
    const basePaneItems = vi.fn(() => [{ label: "Hide", onSelect: vi.fn() }]);
    const baseActions: AgentPaneActions = {
      dismiss: baseDismiss,
      toggleFullscreen: baseFullscreen,
      tabMenu: baseTabMenu,
      paneItems: basePaneItems,
      addable: () => [{ id: "s2", label: "Other" }],
      addAgent: vi.fn(),
      newAgent: vi.fn(),
    };
    publishAgentPanes(
      {
        s1: {
          base: { kind: "worktree", id: "wt-1", dir: "" },
          groupId: "g1",
          tab: { id: "agent:s1", kind: "agent", sessionId: "s1" },
          dismiss: "hide",
          reserve: false,
          atTop: false,
          fullscreen: false,
          quiet: false,
        },
      },
      baseActions,
    );

    const onClose = vi.fn();
    render(
      <PaneOutletProvider>
        <MapAgentPane
          base={{ kind: "worktree", id: "wt-1", dir: "" }}
          session={sess}
          sessionId="s1"
          isMobile={false}
          onClose={onClose}
        />
        <PaneHostLayer paneKeys={["agent:s1"]} renderPane={() => <BarHarness session={sess} />} />
      </PaneOutletProvider>,
    );

    const mapPane = screen.getByTestId("map-pane");
    expect(screen.getByTestId("map-open-in-tabs")).toBeInTheDocument();
    expect(screen.getByTestId("map-pane-close")).toBeInTheDocument();

    // Fullscreen toggles the map pane without calling BaseWorkspace's toggleFullscreen, and clears reserve.
    expect(useAgentPanes.getState().mapOverride?.pane.reserve).toBe(true);
    fireEvent.click(screen.getByTestId("map-pane-fullscreen"));
    expect(mapPane.classList.contains("pane-viewport-fullscreen")).toBe(true);
    expect(useAgentPanes.getState().mapOverride?.pane.reserve).toBe(false);
    expect(baseFullscreen).not.toHaveBeenCalled();

    // Close calls MapAgentPane's onClose without calling BaseWorkspace's dismiss.
    fireEvent.click(screen.getByTestId("map-pane-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(baseDismiss).not.toHaveBeenCalled();

    // Split / Hide items are absent; Open in Tabs is present.
    const menu = screen.getByTestId("pane-menu");
    expect(menu.textContent).toContain("Open in Tabs");
    expect(menu.textContent).not.toContain("Add agent");
    expect(menu.textContent).not.toContain("Hide");
  });

  it("omits the fullscreen button on mobile", () => {
    const sess = makeSession();
    render(
      <PaneOutletProvider>
        <MapAgentPane
          base={{ kind: "worktree", id: "wt-1", dir: "" }}
          session={sess}
          sessionId="s1"
          isMobile
          onClose={vi.fn()}
        />
        <PaneHostLayer paneKeys={["agent:s1"]} renderPane={() => <BarHarness session={sess} />} />
      </PaneOutletProvider>,
    );

    expect(screen.queryByTestId("map-pane-fullscreen")).toBeNull();
    expect(screen.getByTestId("map-pane-close")).toBeInTheDocument();
  });

  it("collapses by bar width, and drops the parent link last, for an agent with a parent and subagents", () => {
    const parent = makeSession({ id: "p0", name: "Parent" });
    const self = makeSession({ id: "s1", name: "Share links", parentSessionId: "p0", channel: "json" });
    const kid1 = makeSession({ id: "k1", name: "Kid 1", parentSessionId: "s1" });
    const kid2 = makeSession({ id: "k2", name: "Kid 2", parentSessionId: "s1" });
    useServerStore.getState().replaceAll({
      projects: [],
      worktrees: [],
      sessions: [parent, self, kid1, kid2],
    });

    const origRO = window.ResizeObserver;
    const origCW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    let roCb: ResizeObserverCallback | null = null;
    let barW = 960;
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => barW });
    window.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const api = createMockApi();
    try {
      render(
        <PaneOutletProvider>
          <MapAgentPane
            base={{ kind: "worktree", id: "wt-1", dir: "" }}
            session={self}
            sessionId="s1"
            isMobile={false}
            onClose={vi.fn()}
          />
          <PaneHostLayer
            paneKeys={["agent:s1"]}
            renderPane={() => <AgentBar api={api} session={self} variant="chat" menu={<div />} />}
          />
        </PaneOutletProvider>,
      );

      const bar = screen.getByTestId("agent-bar");
      const resize = (w: number) => {
        barW = w;
        act(() => roCb?.([], {} as ResizeObserver));
      };
      expect(bar).not.toHaveAttribute("data-map-collapse");
      // A spread of pane widths: what is collapsed, and that close and fullscreen stay.
      for (const [width, step] of [
        [940, "chips"],
        [935, "chips"],
        [900, "chips"],
        [835, "chips"],
        [820, "chips"],
        [640, "chips"],
        [560, "chips"],
        [520, "chips"],
        [480, "overflow"],
        [440, "overflow"],
        [420, "overflow"],
        [400, "min"],
        [360, "min"],
      ] as const) {
        resize(width);
        expect(bar).toHaveAttribute("data-map-collapse", step);
        expect(screen.queryByTestId("map-open-in-tabs") !== null).toBe(step === "chips");
        expect(screen.getByTestId("map-pane-fullscreen")).toBeInTheDocument();
        expect(screen.getByTestId("map-pane-close")).toBeInTheDocument();
      }
      // The parent link is only hidden by CSS; it must exist for the `min` rule to be the thing hiding it.
      expect(bar.querySelector(".agent-bar__crumb")).not.toBeNull();
      // A terminal's bar has more controls and steps down earlier.
      expect(mapBarCollapse(440, true)).toBe("min");
      expect(mapBarCollapse(440)).toBe("overflow");
      expect(mapBarCollapse(1060, true)).toBe("chips");
      expect(mapBarCollapse(1061, true)).toBeUndefined();
      expect(mapBarCollapse(941)).toBeUndefined();
    } finally {
      window.ResizeObserver = origRO;
      if (origCW) Object.defineProperty(HTMLElement.prototype, "clientWidth", origCW);
    }
  });

  it("offers Find in chat in the menu of a chat agent, opening that chat's find box", () => {
    const sess = makeSession({ channel: "json" });
    useServerStore.getState().replaceAll({ projects: [], worktrees: [], sessions: [sess] });
    const open = vi.fn();
    const other = vi.fn();
    const off = registerFindPane({ paneId: "a", sessionId: "s1", open, lastFocusedAt: 1 });
    const offOther = registerFindPane({ paneId: "b", sessionId: "s2", open: other, lastFocusedAt: 2 });
    try {
      render(
        <PaneOutletProvider>
          <MapAgentPane
            base={{ kind: "worktree", id: "wt-1", dir: "" }}
            session={sess}
            sessionId="s1"
            isMobile={false}
            onClose={vi.fn()}
          />
          <PaneHostLayer paneKeys={["agent:s1"]} renderPane={() => <BarHarness session={sess} />} />
        </PaneOutletProvider>,
      );
      fireEvent.click(screen.getByRole("menuitem", { name: "Find in chat" }));
      expect(open).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
    } finally {
      off();
      offOther();
    }
  });
});
