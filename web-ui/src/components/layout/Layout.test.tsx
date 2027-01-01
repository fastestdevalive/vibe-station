import { forwardRef, useEffect, useImperativeHandle, type ReactNode } from "react";
import { render, act, screen, fireEvent } from "@testing-library/react";
import { DemoEnvProvider } from "@/context/DemoEnv";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { useWorkspaceStore } from "@/hooks/useStore";
import { Layout, savedToolsExpandSize } from "./Layout";
import { MemoryRouter } from "react-router-dom";
import { createMockApi } from "@/api/mock";
import { TabsStrip } from "./TabsStrip";
import { ActionsHost } from "./TopActionsSlot";
import { WorkspaceActions } from "./WorkspaceActions";
import { ToolPanel } from "./ToolPanel";
import { useToolsFit } from "@/context/ToolsFitContext";
import { useMapFlight } from "@/components/map/motion/FlyLayer";
import { useMapViewStore } from "@/store/mapViewStore";

// Stub out PaneFullscreenChrome to focus only on Layout rendering/reconciling.
vi.mock("@/components/layout/PaneFullscreenChrome", () => ({
  PaneFullscreenChrome: ({ children }: { children: ReactNode }) => (
    <div data-testid="fullscreen-chrome">{children}</div>
  ),
}));

// The wallpaper layer itself needs a router (BackgroundMount guards on it) and
// is tested in its own suite; here only its POSITION in `.app-shell` matters.
vi.mock("@/components/background/BackgroundMount", () => ({
  BackgroundMount: () => <div data-testid="bg-mount" />,
}));

// Mock react-resizable-panels components to avoid library side effects in DOM.
// `order` is surfaced as `data-order` so Phase 5's tests can assert on it
// without depending on the library's own internal panel-ordering behavior.
// The imperative handle records collapse/expand per `order` (a collapsible Panel's calls) in `panelCalls`.
const panelCalls = vi.hoisted(() => [] as string[]);
// The collapsible (tools) Panel's latest `onResize`, so a test can play the library's own re-layout.
const toolsOnResize = vi.hoisted(() => ({ current: null as ((size: number) => void) | null }));
// What the mock's `getSize()` answers (the library's current size of a Panel).
const mockPanelSize = vi.hoisted(() => ({ current: 60 }));
vi.mock("react-resizable-panels", () => ({
  PanelGroup: ({ children }: { children: ReactNode }) => (
    <div data-testid="panel-group">{children}</div>
  ),
  Panel: forwardRef(function MockPanel(
    {
      children,
      order,
      style,
      collapsible,
      onResize,
      className,
    }: {
      children: ReactNode;
      order?: number;
      style?: React.CSSProperties;
      collapsible?: boolean;
      onResize?: (size: number) => void;
      className?: string;
    },
    ref: React.Ref<unknown>,
  ) {
    if (collapsible && onResize) toolsOnResize.current = onResize;
    useImperativeHandle(ref, () => ({
      collapse: () => collapsible && panelCalls.push("collapse"),
      expand: () => collapsible && panelCalls.push("expand"),
      getSize: () => mockPanelSize.current,
    }));
    return (
      <div data-testid="panel" data-order={order} style={style} className={className}>
        {children}
      </div>
    );
  }),
  PanelResizeHandle: ({ style }: { style?: React.CSSProperties }) => <div data-testid="resize-handle" style={style} />,
}));

let agentChildMounts = 0;
let agentChildUnmounts = 0;

function AgentChild() {
  useEffect(() => {
    agentChildMounts += 1;
    return () => {
      agentChildUnmounts += 1;
    };
  }, []);
  return <div data-testid="agent-child">Agent Content</div>;
}

describe("Layout orientation toggle remount invariant", () => {
  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;

    // Reset workspace store state to horizontal orientation by default
    act(() => {
      useWorkspaceStore.setState({
        activeWorktreeId: "wt-test",
        layoutByWorktree: {
          "wt-test": {
            toolPanelVisible: true,
            toolPanelTab: "files",
            terminalDockVisible: false,
            toolSplitOrientation: "horizontal",
          layoutMode: "classic",
          activeWorkspaceId: null,
          scratchCanvas: null,
          canvasToolbarVisible: true,
          },
        },
      });
    });
  });

  it("does not unmount agentPane contents when toggling toolSplitOrientation between horizontal and vertical", () => {
    const agentPane = <AgentChild />;
    const toolPanel = <div data-testid="tool-panel">Tools</div>;

    const { rerender, queryByTestId } = render(
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={agentPane}
        toolPanel={toolPanel}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
      />
    );

    // Initial check: horizontal
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
    expect(queryByTestId("agent-child")).toBeInTheDocument();

    // Toggle orientation to vertical in the store
    act(() => {
      useWorkspaceStore.setState({
        layoutByWorktree: {
          "wt-test": {
            toolPanelVisible: true,
            toolPanelTab: "files",
            terminalDockVisible: false,
            toolSplitOrientation: "vertical",
          layoutMode: "classic",
          activeWorkspaceId: null,
          scratchCanvas: null,
          canvasToolbarVisible: true,
          },
        },
      });
    });

    // Rerender component to apply new store values
    rerender(
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={agentPane}
        toolPanel={toolPanel}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
      />
    );

    // Ensure agentChild has NOT unmounted/remounted
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
    expect(queryByTestId("agent-child")).toBeInTheDocument();

    // Toggle orientation back to horizontal in the store
    act(() => {
      useWorkspaceStore.setState({
        layoutByWorktree: {
          "wt-test": {
            toolPanelVisible: true,
            toolPanelTab: "files",
            terminalDockVisible: false,
            toolSplitOrientation: "horizontal",
          layoutMode: "classic",
          activeWorkspaceId: null,
          scratchCanvas: null,
          canvasToolbarVisible: true,
          },
        },
      });
    });

    // Rerender component to apply new store values
    rerender(
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={agentPane}
        toolPanel={toolPanel}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
      />
    );

    // Ensure agentChild still has NOT unmounted/remounted
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
    expect(queryByTestId("agent-child")).toBeInTheDocument();
  });
});

describe("Layout split-handle order fix (Phase 5, Decision 10)", () => {
  function renderWithOrientation(orientation: "horizontal" | "vertical") {
    act(() => {
      useWorkspaceStore.setState({
        activeWorktreeId: "wt-order",
        layoutByWorktree: {
          "wt-order": {
            toolPanelVisible: true,
            toolPanelTab: "files",
            terminalDockVisible: false,
            toolSplitOrientation: orientation,
            layoutMode: "classic",
            activeWorkspaceId: null,
            scratchCanvas: null,
            canvasToolbarVisible: true,
          },
        },
      });
    });

    return render(
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={<div data-testid="agent-child">Agent</div>}
        toolPanel={<div data-testid="tool-panel">Tools</div>}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
      />,
    );
  }

  it("vertical orientation: tools Panel gets order=1, agent Panel gets order=2", () => {
    renderWithOrientation("vertical");

    const toolsPanel = screen.getByTestId("tool-panel").closest('[data-testid="panel"]');
    const agentPanel = screen.getByTestId("agent-child").closest('[data-testid="panel"]');

    expect(toolsPanel).toHaveAttribute("data-order", "1");
    expect(agentPanel).toHaveAttribute("data-order", "2");
  });

  it("horizontal orientation: agent Panel gets order=1, tools Panel gets order=2", () => {
    renderWithOrientation("horizontal");

    const toolsPanel = screen.getByTestId("tool-panel").closest('[data-testid="panel"]');
    const agentPanel = screen.getByTestId("agent-child").closest('[data-testid="panel"]');

    expect(agentPanel).toHaveAttribute("data-order", "1");
    expect(toolsPanel).toHaveAttribute("data-order", "2");
  });
});

function setLayoutState(
  patch: Partial<{
    toolPanelVisible: boolean;
    toolSplitOrientation: "horizontal" | "vertical";
    layoutMode: "classic" | "workspace";
  }> = {},
) {
  act(() => {
    useWorkspaceStore.setState({
      activeWorktreeId: "wt-rail",
      workspacePaneFullscreen: null,
      layoutByWorktree: {
        "wt-rail": {
          toolPanelVisible: true,
          toolPanelTab: "files",
          terminalDockVisible: false,
          toolSplitOrientation: "horizontal",
          layoutMode: "classic",
          activeWorkspaceId: null,
          scratchCanvas: null,
          canvasToolbarVisible: true,
          ...patch,
        },
      },
    });
  });
}

describe("Layout window rail column (R1, R92)", () => {
  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
    setLayoutState();
  });

  const toolPanelNode = (
    <div data-testid="tool-panel">
      <div className="files-panel__content" data-testid="preview" />
      <div className="files-left-pane-overlay" data-testid="list" />
    </div>
  );

  function renderLayout(props: Partial<React.ComponentProps<typeof Layout>> = {}) {
    const base = (
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={<AgentChild />}
        toolPanel={toolPanelNode}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        {...props}
      />
    );
    return render(base);
  }

  it("2.T2 — agent never remounts; the rail exists iff tools are shown and is stable while they stay visible", () => {
    renderLayout();
    let rail = screen.getByTestId("tools-rail-column");
    expect(agentChildMounts).toBe(1);

    const check = (visible: boolean) => {
      expect(agentChildMounts).toBe(1);
      expect(agentChildUnmounts).toBe(0);
      if (visible) expect(screen.getByTestId("tools-rail-column")).toBeInTheDocument();
      else expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
    };

    setLayoutState({ toolPanelVisible: false });
    check(false);
    setLayoutState({ toolPanelVisible: true });
    check(true);
    rail = screen.getByTestId("tools-rail-column");

    // While continuously visible, orientation and fullscreen steps keep the very same rail node.
    const steps: Array<() => void> = [
      () => setLayoutState({ toolSplitOrientation: "vertical" }),
      () => setLayoutState({ toolSplitOrientation: "horizontal" }),
      () => act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("tools")),
      () => act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen(null)),
    ];
    for (const step of steps) {
      step();
      check(true);
      expect(screen.getByTestId("tools-rail-column")).toBe(rail);
    }
  });

  it("2.T2 — hidden tools render no rail column; without a chip the main column is the last child of #workspace-layout, with one the chip is", () => {
    setLayoutState({ toolPanelVisible: false });
    const { container, unmount } = renderLayout();
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
    const layoutMain = container.querySelector("#workspace-layout") as HTMLElement;
    expect(layoutMain.lastElementChild?.contains(screen.getByTestId("agent-child"))).toBe(true);
    unmount();
    const withChip = renderLayout({ isClassicLayout: true, actionsGroup: <button type="button">grp</button> });
    const lm = withChip.container.querySelector("#workspace-layout") as HTMLElement;
    expect(lm.lastElementChild).toHaveClass("top-actions-anchor");
    expect(lm.lastElementChild?.previousElementSibling?.contains(screen.getByTestId("agent-child"))).toBe(true);
  });

  it("2.T3 — the chip is the last child of #workspace-layout; the rail precedes it, outside every panel group, after preview and list", () => {
    const { container } = renderLayout({
      isClassicLayout: true,
      actionsGroup: <button type="button" aria-label="Toggle tool panel" />,
      toolPanel: (
        <div data-testid="tool-panel">
          <ActionsHost zone="tools" />
          <div className="files-panel__content" data-testid="preview" />
          <div className="files-left-pane-overlay" data-testid="list" />
        </div>
      ),
    });
    const layoutMain = container.querySelector("#workspace-layout") as HTMLElement;
    const rail = screen.getByTestId("tools-rail-column");
    expect(layoutMain.lastElementChild).toHaveClass("top-actions-anchor");
    expect(layoutMain.lastElementChild?.previousElementSibling).toBe(rail);
    for (const group of screen.getAllByTestId("panel-group")) {
      expect(group.contains(rail)).toBe(false);
    }
    // Head cell: an empty spacer under the chip (the toggle lives in the chip, never here).
    const head = rail.firstElementChild as HTMLElement;
    expect(head).toHaveClass("tools-rail__head");
    expect(head).toHaveAttribute("aria-hidden", "true");
    expect(head).toHaveAttribute("data-tauri-drag-region", "deep");
    expect(head.childNodes).toHaveLength(0);
    expect(rail.querySelector("button[aria-label='Toggle tool panel']")).toBeNull();
    const follows = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(screen.getByTestId("preview"), screen.getByTestId("list"))).toBe(true);
    expect(follows(screen.getByTestId("list"), rail)).toBe(true);
  });

  it("2.T3 — absent when toolPanel is null", () => {
    renderLayout({ toolPanel: null });
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
  });

  it("2.T3 — absent in canvas mode, present in workspace mode without a canvas node", () => {
    setLayoutState({ layoutMode: "workspace" });
    const { unmount } = renderLayout({ workspaceCanvas: <div data-testid="canvas" /> });
    expect(screen.getByTestId("canvas")).toBeInTheDocument();
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
    unmount();

    renderLayout();
    expect(screen.getByTestId("tools-rail-column")).toBeInTheDocument();
  });

  it("8.T2 — mobile: no window column and no strip; #workspace-layout directly follows the top bar", () => {
    const { container } = renderLayout({ isMobile: true, topBar: <div data-testid="top-bar" /> });
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
    expect(container.querySelector(".tools-rail--strip")).toBeNull();
    expect(container.querySelector(".tools-rail--column")).toBeNull();
    const shell = container.querySelector(".app-shell") as HTMLElement;
    expect(shell.children[0]).toBe(screen.getByTestId("top-bar"));
    expect(shell.children[1]).toBe(container.querySelector("#workspace-layout"));
  });

  it("8.T2 — mobile: the agent never remounts across isMobile false -> true -> false", () => {
    const props = {
      topBar: <div />,
      leftSidebar: <div />,
      agentPane: <AgentChild />,
      toolPanel: toolPanelNode,
      terminalDock: <div />,
      leftColumnPx: 200,
      mobileSidebarOpen: false,
      onMobileSidebarClose: () => {},
    };
    const { rerender } = render(<Layout {...props} isMobile={false} />);
    expect(screen.getByTestId("tools-rail-column")).toBeInTheDocument();
    rerender(<Layout {...props} isMobile />);
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
    rerender(<Layout {...props} isMobile={false} />);
    expect(screen.getByTestId("tools-rail-column")).toBeInTheDocument();
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
  });

  // No `moveBefore` (jsdom, phone WebKit): moving the pane would reload its iframe.
  it("mobile without moveBefore: a closed tool panel keeps its node", () => {
    renderLayout({ isMobile: true, toolPanel: <div data-testid="kept-tools" /> });
    const node = screen.getByTestId("kept-tools");
    act(() => setLayoutState({ toolPanelVisible: false }));
    expect(screen.getByTestId("kept-tools")).toBe(node);
    expect(node.closest<HTMLElement>('[data-testid="panel"]')!.style.visibility).toBe("hidden");
  });

  it("8.T2 — mobile canvas / without a tool panel: no rail column", () => {
    setLayoutState({ layoutMode: "workspace" });
    const { unmount } = renderLayout({ isMobile: true, workspaceCanvas: <div data-testid="canvas" /> });
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
    unmount();
    renderLayout({ isMobile: true, toolPanel: null });
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
  });

  it("tools fullscreen overlay stops short of the rail column", () => {
    const { container } = renderLayout();
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("tools"));
    expect(container.querySelector(".pane-viewport-fullscreen--keep-rail")).not.toBeNull();
  });

  it("mobile tools fullscreen overlay has no keep-rail (the pane carries its own rail)", () => {
    const { container } = renderLayout({ isMobile: true });
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("tools"));
    expect(container.querySelector(".pane-viewport-fullscreen")).not.toBeNull();
    expect(container.querySelector(".pane-viewport-fullscreen--keep-rail")).toBeNull();
  });
});

describe("Layout sidebar resize and host page writes", () => {
  function renderWithResize(demo: boolean) {
    const ui = (
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={<div />}
        toolPanel={<div />}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        onLeftSidebarResize={() => {}}
      />
    );
    const env = { demo, viewport: null, scale: 1, portalRoot: null, eventRoot: null };
    return render(<DemoEnvProvider value={env}>{ui}</DemoEnvProvider>);
  }

  function startResize() {
    const handle = screen.getByRole("separator", { name: "Resize sidebar" });
    (handle as HTMLElement).setPointerCapture = vi.fn();
    const ev = new MouseEvent("pointerdown", { clientX: 200, bubbles: true, cancelable: true });
    Object.defineProperty(ev, "pointerId", { value: 1 });
    fireEvent(handle, ev);
  }

  it("a sidebar resize drag writes body cursor/userSelect outside demo mode", () => {
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    renderWithResize(false);
    startResize();
    expect(document.body.style.cursor).toBe("col-resize");
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 210 }));
    expect(document.body.style.cursor).toBe("");
  });

  it("does not touch document.body styles in demo mode", () => {
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    renderWithResize(true);
    startResize();
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });
});

describe("Layout actions chip (7.T1-7.T3)", () => {
  const probe = <button type="button" data-testid="actions-probe">s</button>;

  function setState(
    patch: Partial<{
      toolPanelVisible: boolean;
      toolSplitOrientation: "horizontal" | "vertical";
      layoutMode: "classic" | "workspace";
      terminalDockVisible: boolean;
    }> = {},
  ) {
    act(() => {
      useWorkspaceStore.setState({
        activeWorktreeId: "wt-own",
        workspacePaneFullscreen: null,
        layoutByWorktree: {
          "wt-own": {
            toolPanelVisible: true,
            toolPanelTab: "files",
            terminalDockVisible: false,
            toolSplitOrientation: "horizontal",
            layoutMode: "classic",
            activeWorkspaceId: null,
            scratchCanvas: null,
            canvasToolbarVisible: true,
            ...patch,
          },
        },
      });
    });
  }

  function ui(props: Partial<React.ComponentProps<typeof Layout>> = {}) {
    return (
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={
          <div data-testid="agent-host">
            <ActionsHost zone="agent" />
          </div>
        }
        toolPanel={
          <div data-testid="tools-host">
            <ActionsHost zone="tools" />
          </div>
        }
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        isClassicLayout
        actionsGroup={probe}
        {...props}
      />
    );
  }

  /** The chip renders once (a `.top-actions-anchor`, last child of #workspace-layout); `hostTestId` holds the ONE active reserve. */
  function expectOneIn(hostTestId: string | null) {
    const found = screen.queryAllByTestId("actions-probe");
    if (hostTestId == null) {
      expect(document.querySelectorAll(".actions-host__reserve[data-active]")).toHaveLength(0);
      return;
    }
    expect(found).toHaveLength(1);
    expect(found[0]!.closest(".top-actions-anchor")).not.toBeNull();
    const active = document.querySelectorAll(".actions-host__reserve[data-active]");
    expect(active).toHaveLength(1);
    expect(screen.getByTestId(hostTestId).contains(active[0]!)).toBe(true);
  }

  beforeEach(() => setState());

  it("7.T1 — classic with tools visible: the tools host reserves the chip", () => {
    render(ui());
    expectOneIn("tools-host");
  });

  it("7.T1 — tools hidden: the agent host reserves the chip", () => {
    setState({ toolPanelVisible: false });
    render(ui());
    expectOneIn("agent-host");
  });

  it("7.T1 — the reserve follows tools hide/show and the chip stays single", () => {
    render(ui());
    expectOneIn("tools-host");
    setState({ toolPanelVisible: false });
    expectOneIn("agent-host");
    setState({ toolPanelVisible: true });
    expectOneIn("tools-host");
    setState({ toolSplitOrientation: "vertical" });
    expectOneIn("tools-host");
  });

  it("7.T1 — any non-null workspacePaneFullscreen: chip stays mounted (hidden by data-pane-fullscreen), no reserve", () => {
    const { container } = render(ui());
    const layoutMain = container.querySelector("#workspace-layout") as HTMLElement;
    const probeNode = screen.getByTestId("actions-probe");
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("tools"));
    expectOneIn(null);
    expect(layoutMain).toHaveAttribute("data-pane-fullscreen", "tools");
    expect(screen.getByTestId("actions-probe")).toBe(probeNode);
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("agent"));
    expectOneIn(null);
    expect(layoutMain).toHaveAttribute("data-pane-fullscreen", "agent");
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen(null));
    expectOneIn("tools-host");
    expect(layoutMain).not.toHaveAttribute("data-pane-fullscreen");
    expect(screen.getByTestId("actions-probe")).toBe(probeNode);
  });

  it("7.T1 — terminal fullscreen: no reserve, chip mounted", () => {
    setState({ terminalDockVisible: true });
    const { container } = render(ui());
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("terminal"));
    expectOneIn(null);
    expect(container.querySelector("#workspace-layout")).toHaveAttribute("data-pane-fullscreen", "terminal");
    expect(container.querySelectorAll(".top-actions-anchor")).toHaveLength(1);
  });

  it("7.T1 — canvas: the canvas host carries the group", () => {
    setState({ layoutMode: "workspace" });
    render(
      ui({
        workspaceCanvas: (
          <div data-testid="canvas-host">
            <ActionsHost zone="canvas" />
          </div>
        ),
      }),
    );
    expectOneIn("canvas-host");
  });

  it("7.T1 — workspace mode without a canvas node takes the classic path", () => {
    setState({ layoutMode: "workspace" });
    render(ui());
    expectOneIn("tools-host");
  });

  it("7.T1 — mobile or no actionsGroup: no chip and no reserve", () => {
    const { unmount, container } = render(ui({ isMobile: true }));
    expectOneIn(null);
    expect(container.querySelector(".top-actions-anchor")).toBeNull();
    unmount();
    const second = render(ui({ actionsGroup: undefined }));
    expectOneIn(null);
    expect(second.container.querySelector(".top-actions-anchor")).toBeNull();
  });

  it("7.T2 — terminal dock strip + agent strip with tools hidden: exactly one active reserve, in the agent strip", () => {
    setState({ toolPanelVisible: false, terminalDockVisible: true });
    const api = createMockApi();
    render(
      <MemoryRouter>
        {ui({
          agentPane: (
            <div data-testid="agent-strip">
              <TabsStrip api={api} worktreeId="wt-own" kind="agent" />
            </div>
          ),
          terminalDock: (
            <div data-testid="dock-strip">
              <TabsStrip api={api} worktreeId="wt-own" kind="terminal" />
            </div>
          ),
        })}
      </MemoryRouter>,
    );
    expectOneIn("agent-strip");
    expect(screen.getByTestId("dock-strip").querySelector(".actions-host")).toBeNull();
  });

  it("7.T3 — .pane-left keeps its node identity when dashboardPane is added/removed; exactly one chip anchor", () => {
    const { container, rerender } = render(ui());
    const paneLeft = container.querySelector(".pane-left");
    expect(paneLeft).not.toBeNull();
    rerender(ui({ dashboardPane: <div data-testid="dash" /> }));
    expect(screen.getByTestId("dash")).toBeInTheDocument();
    expect(container.querySelector(".pane-left")).toBe(paneLeft);
    rerender(ui());
    expect(container.querySelector(".pane-left")).toBe(paneLeft);
    expect(container.querySelectorAll(".top-actions-anchor")).toHaveLength(1);
    expect(container.querySelector(".top-bar-floating-actions-container")).toBeNull();
    expect(container.querySelector(".tool-panel__top-actions")).toBeNull();
  });
});

function WorkspaceActionsHarness() {
  return <WorkspaceActions isMobile={false} onOpenQuickOpen={() => {}} canvasWorktreeId="wt-own" />;
}

describe("actions chip never remounts or moves", () => {
  const TOGGLE = "Toggle tool panel";
  const stub = (
    <div data-testid="group">
      <button type="button" aria-label={TOGGLE} />
    </div>
  );

  function setState(patch: Record<string, unknown> = {}) {
    act(() => {
      useWorkspaceStore.setState({
        activeWorktreeId: "wt-own",
        workspacePaneFullscreen: null,
        layoutTransitionHint: null,
        layoutByWorktree: {
          "wt-own": {
            toolPanelVisible: true,
            toolPanelTab: "files",
            terminalDockVisible: false,
            toolSplitOrientation: "horizontal",
            layoutMode: "classic",
            activeWorkspaceId: null,
            scratchCanvas: null,
            canvasToolbarVisible: true,
            ...patch,
          },
        },
      });
    });
  }

  function ui(props: Partial<React.ComponentProps<typeof Layout>> = {}) {
    return (
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={
          <div data-testid="agent-host">
            <AgentChild />
            <ActionsHost zone="agent" />
          </div>
        }
        toolPanel={
          <div data-testid="tools-host">
            <ActionsHost zone="tools" />
          </div>
        }
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        isClassicLayout
        actionsGroup={stub}
        {...props}
      />
    );
  }

  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
    setState();
  });

  const layoutOf = (c: HTMLElement) => c.querySelector("#workspace-layout") as HTMLElement;

  it("(a) the chip and the toggle keep node identity and parent through every layout step", () => {
    const { container } = render(ui());
    const layout = layoutOf(container);
    const chip = container.querySelector(".top-actions-anchor") as HTMLElement;
    const nodes = [chip, screen.getByLabelText(TOGGLE)];
    const check = (label: string) => {
      expect(container.querySelectorAll(".top-actions-anchor"), label).toHaveLength(1);
      expect(container.querySelector(".top-actions-anchor"), label).toBe(chip);
      expect(screen.getByLabelText(TOGGLE), label).toBe(nodes[1]);
      expect(chip.parentElement, label).toBe(layout);
      expect(layout.lastElementChild, label).toBe(chip);
      // (d) data-rail is present iff the rail is rendered.
      expect(layout.hasAttribute("data-rail"), label).toBe(screen.queryByTestId("tools-rail-column") != null);
      // (e) the terminal never remounts.
      expect(agentChildMounts, label).toBe(1);
      expect(agentChildUnmounts, label).toBe(0);
    };
    check("initial");
    expect(layout).toHaveAttribute("data-rail");
    const steps: Array<[string, () => void]> = [
      ["tools hidden", () => setState({ toolPanelVisible: false })],
      ["tools shown", () => setState({ toolPanelVisible: true })],
      ["tools hidden again", () => setState({ toolPanelVisible: false })],
      ["tools shown again", () => setState({ toolPanelVisible: true })],
      ["vertical", () => setState({ toolSplitOrientation: "vertical" })],
      ["horizontal", () => setState({ toolSplitOrientation: "horizontal" })],
      ["list toggled", () => act(() => useWorkspaceStore.getState().toggleFileTree())],
      ["list toggled back", () => act(() => useWorkspaceStore.getState().toggleFileTree())],
      ["tools fullscreen", () => act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("tools"))],
      ["fullscreen exit", () => act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen(null))],
      ["toggleToolPanel", () => act(() => useWorkspaceStore.getState().toggleToolPanel())],
      ["toggleToolPanel back", () => act(() => useWorkspaceStore.getState().toggleToolPanel())],
    ];
    for (const [label, step] of steps) {
      step();
      check(label);
    }
  });

  it("(b) no transition hold: no data-tools-transition, and no inline visibility/opacity on the chip subtree", () => {
    const { container } = render(ui());
    const chip = container.querySelector(".top-actions-anchor") as HTMLElement;
    const noHold = () => {
      expect(layoutOf(container)).not.toHaveAttribute("data-tools-transition");
      for (const el of [chip, ...Array.from(chip.querySelectorAll<HTMLElement>("*"))]) {
        expect(el.style.visibility).toBe("");
        expect(el.style.opacity).toBe("");
      }
    };
    noHold();
    act(() => useWorkspaceStore.getState().toggleToolPanel());
    noHold(); // right after the toggle, inside the former hold window
    act(() => useWorkspaceStore.getState().toggleToolPanel());
    noHold();
  });

  it("(c) a keyboard hide keeps focus on the very same toggle node", () => {
    render(ui({ actionsGroup: <WorkspaceActionsHarness /> }));
    const toggle = screen.getByLabelText(TOGGLE);
    toggle.focus();
    fireEvent.click(toggle, { detail: 0 });
    // The rail slides out (M12) before it unmounts; the toggle is the same node throughout.
    expect(screen.queryByTestId("tools-rail-column")).toHaveAttribute("data-tools-slide");
    expect(screen.getByLabelText(TOGGLE)).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle, { detail: 0 });
    expect(screen.getByTestId("tools-rail-column")).toBeInTheDocument();
    expect(document.activeElement).toBe(toggle);
  });

  it("the rail head is an empty spacer; the chip alone holds the toggle (tools shown and hidden)", () => {
    render(ui());
    const head = screen.getByTestId("tools-rail-column").querySelector(".tools-rail__head") as HTMLElement;
    expect(head.childNodes).toHaveLength(0);
    expect(screen.getAllByLabelText(TOGGLE)).toHaveLength(1);
    setState({ toolPanelVisible: false });
    expect(screen.getAllByLabelText(TOGGLE)).toHaveLength(1);
    expect(screen.getByLabelText(TOGGLE).closest(".top-actions-anchor")).not.toBeNull();
  });

  it("tools fullscreen keeps the toggle mounted (hidden by CSS on #workspace-layout[data-pane-fullscreen])", () => {
    const { container } = render(ui());
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("tools"));
    expect(screen.queryAllByLabelText(TOGGLE)).toHaveLength(1);
    expect(layoutOf(container)).toHaveAttribute("data-pane-fullscreen", "tools");
  });

  it("canvas: the chip is present, there is no rail and no data-rail", () => {
    setState({ layoutMode: "workspace" });
    const { container } = render(
      ui({
        workspaceCanvas: (
          <div data-testid="canvas-host">
            <ActionsHost zone="canvas" />
          </div>
        ),
      }),
    );
    expect(screen.queryByTestId("tools-rail-column")).not.toBeInTheDocument();
    expect(layoutOf(container)).not.toHaveAttribute("data-rail");
    expect(screen.getAllByLabelText(TOGGLE)).toHaveLength(1);
    expect(container.querySelector(".top-actions-anchor")).not.toBeNull();
  });

  it("phones: no chip, no rail head, no toggle from Layout", () => {
    const { container } = render(ui({ isMobile: true }));
    expect(container.querySelector(".top-actions-anchor")).toBeNull();
    expect(container.querySelector(".tools-rail__head")).toBeNull();
    expect(screen.queryAllByLabelText(TOGGLE)).toHaveLength(0);
  });
});

describe("Layout: dashboard <-> worktree return keeps paneHostLayer at the same child index", () => {
  function base(extra: Partial<React.ComponentProps<typeof Layout>>) {
    return (
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        paneHostLayer={<AgentChild />}
        {...extra}
      />
    );
  }

  it("a live pane in paneHostLayer is NOT remounted going dashboard -> regions -> dashboard", () => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
    const regions = { agentPane: <div />, toolPanel: <div />, terminalDock: <div /> };
    const { rerender } = render(base({ dashboardPane: <div data-testid="dash" /> }));
    expect(agentChildMounts).toBe(1);
    rerender(base(regions));
    expect(screen.queryByTestId("dash")).not.toBeInTheDocument();
    rerender(base({ dashboardPane: <div data-testid="dash" /> }));
    expect(screen.getByTestId("dash")).toBeInTheDocument();
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
  });
});

describe("Layout wallpaper mount (4.T-layout)", () => {
  function base(extra: Partial<React.ComponentProps<typeof Layout>>) {
    return (
      <Layout
        topBar={<div data-testid="top-bar" />}
        leftSidebar={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        {...extra}
      />
    );
  }

  it("BackgroundMount is the last child of .app-shell in both returns", () => {
    const regions = { agentPane: <AgentChild />, toolPanel: <div />, terminalDock: <div /> };
    const { container, rerender } = render(base({ dashboardPane: <div data-testid="dash" /> }));

    const shell = container.querySelector(".app-shell") as HTMLElement;
    expect(shell.children[1]).toBe(container.querySelector("#workspace-layout"));
    expect(shell.lastElementChild).toBe(screen.getByTestId("bg-mount"));

    rerender(base(regions));

    expect(shell.children[1]).toBe(container.querySelector("#workspace-layout"));
    expect(shell.lastElementChild).toBe(screen.getByTestId("bg-mount"));
  });
});

describe("Layout tools fit (no content: the tools pane shrinks to what it shows)", () => {
  /** Stands in for the window's ToolPanel: reports `px` along Layout's axis while `px` is not null. */
  function FitProbe({ px }: { px: number | null }) {
    const { axis, report } = useToolsFit();
    useEffect(() => {
      if (px == null || axis == null) return;
      report(px);
      return () => report(null);
    }, [px, axis, report]);
    return <div data-testid="tool-panel" data-axis={axis ?? ""} />;
  }
  function ui(px: number | null, extra: Partial<React.ComponentProps<typeof Layout>> = {}) {
    return (
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={<AgentChild />}
        toolPanel={<div data-testid="tools-slot" />}
        paneHostLayer={<FitProbe px={px} />}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        {...extra}
      />
    );
  }
  const toolsPanel = () => screen.getByTestId("tools-slot").closest('[data-testid="panel"]') as HTMLElement;
  const splitHandle = () => toolsPanel().parentElement!.querySelector(':scope > [data-testid="resize-handle"]') as HTMLElement;

  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
    setLayoutState();
  });

  it("a reported fit sizes the tools Panel in px (style only), hides the split handle; releasing restores the split", () => {
    const { rerender } = render(ui(null));
    expect(screen.getByTestId("tool-panel")).toHaveAttribute("data-axis", "w");
    expect(toolsPanel().style.flexBasis).toBe("");
    rerender(ui(280));
    expect(toolsPanel().style.flexBasis).toBe("280px");
    expect(toolsPanel().style.flexGrow).toBe("0");
    expect(toolsPanel().style.maxWidth).toBe("80%");
    expect(splitHandle().style.display).toBe("none");
    rerender(ui(null));
    expect(toolsPanel().style.flexBasis).toBe("");
    expect(splitHandle().style.display).toBe("");
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
  });

  it("vertical orientation fits the height; fullscreen tools gets no axis", () => {
    setLayoutState({ toolSplitOrientation: "vertical" });
    const { rerender } = render(ui(240));
    const tools = toolsPanel();
    expect(screen.getByTestId("tool-panel")).toHaveAttribute("data-axis", "h");
    expect(tools.style.flexBasis).toBe("240px");
    expect(tools.style.maxHeight).toBe("80%");
    act(() => useWorkspaceStore.setState({ workspacePaneFullscreen: "tools" }));
    rerender(ui(240));
    expect(screen.getByTestId("tool-panel")).toHaveAttribute("data-axis", "");
    act(() => useWorkspaceStore.setState({ workspacePaneFullscreen: null }));
    expect(agentChildMounts).toBe(1);
  });

  it("a zero fit (list closed, nothing open) gives the chip's reserve to the agent row", () => {
    render(
      ui(0, {
        isClassicLayout: true,
        actionsGroup: <span />,
        agentPane: (
          <>
            <AgentChild />
            <ActionsHost zone="agent" />
          </>
        ),
      }),
    );
    expect(toolsPanel().style.flexBasis).toBe("0px");
    expect(document.querySelector(".actions-host__reserve[data-active]")).not.toBeNull();
  });
});

describe("Layout tools Panel collapse when the group first appears", () => {
  const props = {
    topBar: <div />,
    leftSidebar: <div />,
    agentPane: <AgentChild />,
    toolPanel: <div data-testid="tool-panel" />,
    terminalDock: <div />,
    leftColumnPx: 200,
    isMobile: false,
    mobileSidebarOpen: false,
    onMobileSidebarClose: () => {},
  };

  it("dashboard -> regions with the tools pane closed collapses the new group's tools Panel", () => {
    setLayoutState({ toolPanelVisible: false });
    // `/draft/*`: no group, `toolsInSplit` already false.
    const { rerender } = render(<Layout {...props} dashboardPane={<div />} />);
    panelCalls.length = 0;
    // Promotion lands on the worktree: the group mounts while `toolsInSplit` stays false.
    rerender(<Layout {...props} />);
    expect(panelCalls).toEqual(["collapse"]);
  });

  it("re-collapses when the library's own later layout pass reopens the closed tools Panel (chat stuck in the left 40%)", async () => {
    setLayoutState({ toolPanelVisible: false });
    render(<Layout {...props} />);
    panelCalls.length = 0;
    // The library's mount-time / re-registration pass restores the default [40, 60] after our collapse.
    act(() => toolsOnResize.current?.(60));
    await act(async () => {});
    expect(panelCalls).toEqual(["collapse"]);
    // Its own collapse notification (size 0) is not answered again.
    act(() => toolsOnResize.current?.(0));
    await act(async () => {});
    expect(panelCalls).toEqual(["collapse"]);
  });

  it("an open pane whose layout comes back collapsed (split flip onto a layout saved while closed) is expanded again", async () => {
    setLayoutState({ toolPanelVisible: true });
    render(<Layout {...props} />);
    panelCalls.length = 0;
    // The library reloads the new orientation's saved [100, 0] a commit after our expand.
    mockPanelSize.current = 0;
    act(() => toolsOnResize.current?.(0));
    await act(async () => {});
    mockPanelSize.current = 60;
    expect(panelCalls).toEqual(["expand"]);
  });

  it("an open pane is not re-expanded while the user drags its handle", async () => {
    setLayoutState({ toolPanelVisible: true });
    render(<Layout {...props} />);
    panelCalls.length = 0;
    const handle = document.createElement("div");
    handle.className = "resize-handle";
    handle.setAttribute("data-resize-handle-active", "pointer");
    document.body.appendChild(handle);
    mockPanelSize.current = 0;
    act(() => toolsOnResize.current?.(0));
    await act(async () => {});
    mockPanelSize.current = 60;
    handle.remove();
    expect(panelCalls).toEqual([]);
  });

  it("savedToolsExpandSize reads the library's saved expand size for the tools Panel, tolerating junk", () => {
    const id = "vs-ide-top-wt-x-horizontal";
    localStorage.setItem(`react-resizable-panels:${id}`, JSON.stringify({ k: { expandToSizes: { "vs-tools": 35 }, layout: [100, 0] } }));
    expect(savedToolsExpandSize(id)).toBe(35);
    localStorage.setItem(`react-resizable-panels:${id}`, JSON.stringify({ k: { expandToSizes: { "vs-tools": 0 }, layout: [100, 0] } }));
    expect(savedToolsExpandSize(id)).toBeNull();
    localStorage.setItem(`react-resizable-panels:${id}`, "{not json");
    expect(savedToolsExpandSize(id)).toBeNull();
    localStorage.removeItem(`react-resizable-panels:${id}`);
    expect(savedToolsExpandSize(id)).toBeNull();
  });

  it("an open tools pane is never collapsed by its resize callback", async () => {
    setLayoutState({ toolPanelVisible: true });
    render(<Layout {...props} />);
    panelCalls.length = 0;
    act(() => toolsOnResize.current?.(60));
    await act(async () => {});
    expect(panelCalls).toEqual([]);
  });
});

describe("Layout tools pane slide (M12)", () => {
  const props = {
    topBar: <div />,
    leftSidebar: <div />,
    agentPane: <AgentChild />,
    toolPanel: <div data-testid="tool-panel" />,
    terminalDock: <div />,
    leftColumnPx: 200,
    isMobile: false,
    mobileSidebarOpen: false,
    onMobileSidebarClose: () => {},
  };
  let queue: FrameRequestCallback[] = [];
  let now = 0;
  const flush = (ms: number) => {
    now += ms;
    const q = queue;
    queue = [];
    act(() => q.forEach((cb) => cb(now)));
  };
  const group = () => document.querySelector(".tools-split-panel")!.parentElement as HTMLElement;
  const toggle = () => act(() => useWorkspaceStore.getState().toggleToolPanel());

  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
    queue = [];
    now = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => queue.push(cb));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockImplementation(() => now);
    setLayoutState({ toolPanelVisible: true });
    act(() => useWorkspaceStore.setState({ layoutTransitionHint: null }));
    return () => vi.restoreAllMocks();
  });

  it("a toggled close keeps the pane mounted while it slides, then unmounts it; the agent never remounts", () => {
    render(<Layout {...props} />);
    toggle();
    expect(screen.queryByTestId("tool-panel")).toBeInTheDocument();
    expect(group()).toHaveAttribute("data-tools-slide", "h");
    expect(group().style.getPropertyValue("--ts-px")).toBe("0px");
    flush(200);
    expect(screen.queryByTestId("tool-panel")).toBeInTheDocument();
    flush(400);
    expect(screen.queryByTestId("tool-panel")).toBeNull();
    expect(group()).not.toHaveAttribute("data-tools-slide");
    toggle();
    expect(screen.queryByTestId("tool-panel")).toBeInTheDocument();
    expect(group()).toHaveAttribute("data-tools-slide", "h");
    flush(400);
    expect(group()).not.toHaveAttribute("data-tools-slide");
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
  });

  it("says how wide the main column will end while the tools pane slides, for the map", () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const w = this.classList.contains("main-stack") ? 1200 : 0;
      return { x: 0, y: 0, left: 0, top: 0, width: w, height: 700, right: w, bottom: 700 } as DOMRect;
    });
    render(<Layout {...props} mapOpen />);
    const stack = document.querySelector<HTMLElement>(".main-stack")!;
    toggle();
    // Closing: the whole column is the map's at the end.
    expect(stack.dataset.mapEndW).toBe("1200");
    flush(400);
    expect(stack.dataset.mapEndW).toBeUndefined();
  });

  it("a toggle mid-slide reverses it: the pane stays mounted and ends open", () => {
    render(<Layout {...props} />);
    toggle();
    flush(100);
    toggle();
    expect(screen.queryByTestId("tool-panel")).toBeInTheDocument();
    expect(group()).toHaveAttribute("data-tools-slide");
    flush(400);
    expect(screen.queryByTestId("tool-panel")).toBeInTheDocument();
    expect(group()).not.toHaveAttribute("data-tools-slide");
    expect(useWorkspaceStore.getState().layoutByWorktree["wt-rail"]?.toolPanelVisible).toBe(true);
  });

  // The content column coming / going (first file opened, last one closed) is a "content" motion: only the content
  // column's clip moves. The box is anchored to the far (right) edge, and the docked list keeps its docking, size,
  // class and position on every frame; the leaving content stays shown until the pane has covered it.
  it("content coming / going: the docked list never changes, only the content column is revealed / covered", () => {
    act(() =>
      useWorkspaceStore.setState({
        fileTreeVisible: true,
        filesLeftPaneMode: { "wt-rail": "tree" },
        filesLeftPaneWidthByWorktree: { "wt-rail": 300 },
        openFileTabsByWorktree: {},
        peekFile: null,
      } as never),
    );
    const api = createMockApi();
    render(<Layout {...props} toolPanel={<ToolPanel api={api} worktreeId="wt-rail" />} />);
    const overlay = () => document.querySelector<HTMLElement>(".files-left-pane-overlay")!;
    const contentCol = () => document.querySelector<HTMLElement>(".files-panel__content")!;
    const listGeometry = () => {
      const o = overlay();
      return {
        cls: o.className,
        right: o.style.right,
        left: o.style.left,
        width: o.style.width,
        listW: (o.parentElement as HTMLElement).style.getPropertyValue("--list-pane-w"),
      };
    };
    const atRest = listGeometry();
    expect(atRest.cls).not.toMatch(/--slide|--closing|--stacked/);
    expect(contentCol()).toHaveAttribute("hidden");
    const frames: ReturnType<typeof listGeometry>[] = [];
    const runMotion = () => {
      for (let i = 0; i < 6; i++) {
        expect(group()).toHaveAttribute("data-tools-slide", "h");
        expect(group()).toHaveAttribute("data-tools-anchor", "far");
        frames.push(listGeometry());
        flush(50);
      }
      flush(400);
      expect(group()).not.toHaveAttribute("data-tools-slide");
      expect(group()).not.toHaveAttribute("data-tools-anchor");
      frames.push(listGeometry());
    };
    act(() => useWorkspaceStore.setState({ openFileTabsByWorktree: { "wt-rail": ["README.md"] } } as never));
    expect(contentCol()).not.toHaveAttribute("hidden");
    runMotion();
    expect(contentCol()).not.toHaveAttribute("hidden");
    act(() => useWorkspaceStore.setState({ openFileTabsByWorktree: { "wt-rail": [] } } as never));
    // The leaving content column stays shown while the pane covers it, then goes in the commit the slide ends.
    expect(contentCol()).not.toHaveAttribute("hidden");
    flush(100);
    // Interrupted mid-way: the next file opening reverses from where the pane is.
    act(() => useWorkspaceStore.setState({ openFileTabsByWorktree: { "wt-rail": ["a.ts"] } } as never));
    runMotion();
    act(() => useWorkspaceStore.setState({ openFileTabsByWorktree: { "wt-rail": [] } } as never));
    runMotion();
    expect(contentCol()).toHaveAttribute("hidden");
    for (const f of frames) expect(f).toEqual(atRest);
    expect(agentChildMounts).toBe(1);
  });

  it("no toggle (a restored / switched layout) and reduced motion snap", () => {
    render(<Layout {...props} />);
    setLayoutState({ toolPanelVisible: false });
    expect(screen.queryByTestId("tool-panel")).toBeNull();
    setLayoutState({ toolPanelVisible: true });
    expect(group()).not.toHaveAttribute("data-tools-slide");
    vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) => ({ matches: /reduce/.test(q), media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    toggle();
    expect(screen.queryByTestId("tool-panel")).toBeNull();
    expect(group()).not.toHaveAttribute("data-tools-slide");
  });
});

describe("Layout map overlay no-remount invariant", () => {
  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
  });

  it("does not unmount agentPane contents when toggling mapOpen on and off", () => {
    setLayoutState({ toolPanelVisible: true });
    const props = {
      topBar: <div />,
      leftSidebar: <div />,
      agentPane: <AgentChild />,
      toolPanel: <div data-testid="tool-panel" />,
      terminalDock: <div />,
      leftColumnPx: 200,
      isMobile: false,
      mobileSidebarOpen: false,
      onMobileSidebarClose: () => {},
    };

    const { rerender, container } = render(<Layout {...props} mapOpen={false} />);
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
    expect(screen.getByTestId("agent-child").closest("[inert]")).toBeNull();

    rerender(<Layout {...props} mapOpen={true} mapLayer={<div data-testid="map-layer" />} />);
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
    expect(container.querySelector("#workspace-layout")).toHaveAttribute("data-map", "true");
    expect(screen.getByTestId("agent-child").closest("[inert]")).not.toBeNull();
    expect(screen.getByTestId("tool-panel").closest("[inert]")).toBeNull();
    expect(screen.getByTestId("map-layer")).toBeInTheDocument();

    rerender(<Layout {...props} mapOpen={false} />);
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
    expect(container.querySelector("#workspace-layout")).not.toHaveAttribute("data-map");
    expect(screen.getByTestId("agent-child").closest("[inert]")).toBeNull();
  });

  it("keeps the tools pane fullscreen on the map, but not the agent's, without clearing store state", () => {
    setLayoutState({ toolPanelVisible: true });
    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("tools"));
    const props = {
      topBar: <div />,
      leftSidebar: <div />,
      agentPane: <AgentChild />,
      toolPanel: <div data-testid="tool-panel" />,
      terminalDock: <div />,
      leftColumnPx: 200,
      isMobile: false,
      mobileSidebarOpen: false,
      onMobileSidebarClose: () => {},
    };

    const { rerender, container } = render(<Layout {...props} mapOpen={true} mapLayer={<div data-testid="map-layer" />} />);
    expect(container.querySelector("#workspace-layout")).toHaveAttribute("data-pane-fullscreen", "tools");
    expect(container.querySelector(".pane-viewport-fullscreen")).not.toBeNull();

    act(() => useWorkspaceStore.getState().setWorkspacePaneFullscreen("agent"));
    expect(container.querySelector("#workspace-layout")).not.toHaveAttribute("data-pane-fullscreen");
    expect(useWorkspaceStore.getState().workspacePaneFullscreen).toBe("agent");

    rerender(<Layout {...props} mapOpen={false} />);
    expect(container.querySelector("#workspace-layout")).toHaveAttribute("data-pane-fullscreen", "agent");
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
  });
});

describe("Map transition remount invariant", () => {
  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
    setLayoutState();
  });

  function Harness({ mapOpen, place = "wt-rail" }: { mapOpen: boolean; place?: string }) {
    const base = place === "p1" ? { kind: "project" as const, id: place, dir: "" } : { kind: "worktree" as const, id: place, dir: "" };
    const { mapBase, leaving, flyLayer } = useMapFlight(base, mapOpen);
    return (
      <Layout
        topBar={<div />}
        leftSidebar={<div />}
        agentPane={<AgentChild />}
        toolPanel={<div />}
        terminalDock={<div />}
        leftColumnPx={200}
        isMobile={false}
        mobileSidebarOpen={false}
        onMobileSidebarClose={() => {}}
        mapOpen={mapOpen}
        mapLayer={
          <>
            {mapBase ? (
              <div className="map-layer" data-testid="map-layer" inert={leaving}>
                <div className="map-topbar" />
              </div>
            ) : null}
            {flyLayer}
          </>
        }
      />
    );
  }

  it("keeps the agent mounted through a transition toggled twice, and leaves nothing running or styled", () => {
    vi.useFakeTimers();
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}),
    } as DOMRect);
    try {
      const { rerender } = render(<Harness mapOpen={false} />);
      const agent = screen.getByTestId("agent-child");
      const flip = (open: boolean) => {
        act(() => useMapViewStore.getState().setView("worktree:wt-rail:", open ? "map" : "tabs"));
        rerender(<Harness mapOpen={open} />);
      };

      flip(true);
      act(() => void vi.advanceTimersByTime(80));
      expect(screen.getByTestId("map-fly")).toBeInTheDocument();
      const under = () => agent.closest<HTMLElement>(".map-under")!;
      expect(under()).toHaveAttribute("inert");
      expect(Number(under().style.opacity)).toBeLessThan(1);

      // Turned round half-way: Tabs take input at once, the map stays, inert, until it has gone.
      flip(false);
      act(() => void vi.advanceTimersByTime(40));
      expect(under()).not.toHaveAttribute("inert");
      expect(screen.getByTestId("map-layer")).toHaveAttribute("inert");

      flip(true);
      flip(false);
      act(() => void vi.advanceTimersByTime(3000));
      expect(screen.queryByTestId("map-layer")).toBeNull();
      expect(screen.queryByTestId("map-fly")).toBeNull();
      expect(under().style.opacity).toBe("");
      expect(vi.getTimerCount()).toBe(0);
      expect(screen.getByTestId("agent-child")).toBe(agent);
      expect(agentChildMounts).toBe(1);
      expect(agentChildUnmounts).toBe(0);
    } finally {
      rect.mockRestore();
      vi.useRealTimers();
    }
  });

  it("flies every time a project map is left for a worktree and entered again", () => {
    vi.useFakeTimers();
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}),
    } as DOMRect);
    try {
      useMapViewStore.setState({ viewByPlace: { "project:p1:": "map" } });
      const { rerender } = render(<Harness mapOpen place="p1" />);
      // As `leaveMapForAgent` and `enterMapForPlace` do: only the destination's view is set.
      const go = (place: string, view: "tabs" | "map") => {
        act(() => useMapViewStore.getState().setView(place === "p1" ? "project:p1:" : `worktree:${place}:`, view));
        rerender(<Harness mapOpen={view === "map"} place={place} />);
      };
      for (let round = 0; round < 2; round++) {
        go("wt-rail", "tabs");
        expect(screen.getByTestId("map-fly")).toBeInTheDocument();
        act(() => void vi.advanceTimersByTime(3000));
        go("p1", "map");
        expect(screen.getByTestId("map-fly")).toBeInTheDocument();
        act(() => void vi.advanceTimersByTime(3000));
        expect(screen.queryByTestId("map-fly")).toBeNull();
      }
      // Turned round after a moment: the same map, so the flight carries on.
      go("wt-rail", "tabs");
      act(() => void vi.advanceTimersByTime(180));
      go("p1", "map");
      expect(screen.getByTestId("map-fly")).toBeInTheDocument();
    } finally {
      rect.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("Tools pane beside the map", () => {
  beforeEach(() => {
    agentChildMounts = 0;
    agentChildUnmounts = 0;
    setLayoutState();
  });

  const layout = (mapOpen: boolean) => (
    <Layout
      topBar={<div />}
      isClassicLayout
      actionsGroup={<button type="button">toggle</button>}
      leftSidebar={<div />}
      agentPane={<AgentChild />}
      toolPanel={<div data-testid="tools-body">tools</div>}
      terminalDock={<div data-testid="dock-body" />}
      leftColumnPx={200}
      isMobile={false}
      mobileSidebarOpen={false}
      onMobileSidebarClose={() => {}}
      mapOpen={mapOpen}
      mapLayer={mapOpen ? <div className="map-layer" /> : null}
    />
  );

  it("keeps the same tools pane and its rail usable on the map, and puts only the agent and terminal under it", () => {
    const { rerender } = render(layout(false));
    const tools = screen.getByTestId("tools-body");
    rerender(layout(true));
    expect(screen.getByTestId("tools-body")).toBe(tools);
    expect(tools.closest("[inert]")).toBeNull();
    expect(tools.closest(".map-under")).toBeNull();
    expect(screen.getByTestId("tools-rail-column")).toBeInTheDocument();
    expect(screen.getByTestId("agent-child").closest("[inert]")).not.toBeNull();
    expect(screen.getByTestId("dock-body").closest("[inert]")).not.toBeNull();
    expect(agentChildMounts).toBe(1);
    expect(agentChildUnmounts).toBe(0);
  });

  it("tells the map how much of the column the tools pane covers", () => {
    const rect = (left: number, width: number) =>
      ({ x: left, y: 0, left, top: 0, right: left + width, bottom: 600, width, height: 600, toJSON: () => ({}) }) as DOMRect;
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("main-stack")) return rect(0, 1000);
      if (this.classList.contains("tools-split-panel")) return rect(628, 372);
      return rect(0, 0);
    });
    try {
      const { container } = render(layout(true));
      const stack = container.querySelector<HTMLElement>(".main-stack")!;
      expect(stack.style.getPropertyValue("--map-tools-w")).toBe("372px");
      expect(stack.style.getPropertyValue("--map-tools-h")).toBe("0px");
    } finally {
      spy.mockRestore();
    }
  });

  it("watches and writes nothing for the map while there is none", () => {
    const observed: Element[] = [];
    let disconnected = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {
          disconnected++;
        }
      },
    );
    try {
      const { container, rerender } = render(layout(false));
      const stack = container.querySelector<HTMLElement>(".main-stack")!;
      const inset = () => observed.filter((el) => el === stack).length;
      expect([inset(), stack.getAttribute("style") ?? ""]).toEqual([0, ""]);
      rerender(layout(true));
      expect(inset()).toBe(1);
      expect(stack.style.getPropertyValue("--map-tools-w")).not.toBe("");
      const before = disconnected;
      rerender(layout(false));
      expect(disconnected).toBeGreaterThan(before);
      expect(stack.style.getPropertyValue("--map-tools-w")).toBe("");
      expect(stack.style.getPropertyValue("--map-tools-h")).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
