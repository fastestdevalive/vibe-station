import { DemoEnvProvider } from "@/context/DemoEnv";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { WorkspaceCanvas } from "./WorkspaceCanvas";
import { PaneOutletProvider, ToolbarOutlet, WORKSPACE_CANVAS_TOOLBAR_KEY } from "./paneOutlets";
import { DEFAULT_WORKTREE_LAYOUT, useWorkspaceStore, type CanvasGeometry } from "@/hooks/useStore";
import { createTopActionsStore, TopActionsProvider } from "@/context/TopActionsContext";
import { TopActionsOwner } from "./TopActionsSlot";

const W1 = "wt-1";

/**
 * jsdom has no native `PointerEvent` constructor, so `fireEvent.pointerDown`
 * falls back to a bare Event without `clientX`/`clientY`. Dispatch a real
 * `MouseEvent` (jsdom supports its `clientX`/`clientY`) under the pointer
 * type instead — React's delegation matches on `event.type`, so this reaches
 * the same `onPointerDown`/`onPointerUp` handlers a real PointerEvent would.
 */
function firePointer(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  node: Element | Window,
  opts: { clientX?: number; clientY?: number; pointerType?: string },
) {
  const event = new MouseEvent(type, {
    clientX: opts.clientX ?? 0,
    clientY: opts.clientY ?? 0,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "pointerType", {
    value: opts.pointerType ?? "touch",
    configurable: true,
  });
  fireEvent(node, event);
}

// WorkspaceCanvas calls useNavigate() (saveAsWorkspace navigates to the new
// doc's /workspaces/:id route) — needs a Router ancestor even when a test
// never triggers a save.
function renderCanvas(canvasToolbarVisible = true) {
  return render(
    <MemoryRouter>
      <PaneOutletProvider>
        <WorkspaceCanvas
          worktreeId={W1}
          agentSessions={[]}
          terminalSessions={[]}
          hasTools
          toolPanelVisible
          terminalDockVisible
          allSessions={[]}
          worktrees={[]}
          projects={[]}
          canvasToolbarVisible={canvasToolbarVisible}
        />
      </PaneOutletProvider>
    </MemoryRouter>,
  );
}

function oneTileCanvas(): CanvasGeometry {
  return {
    mode: "free",
    tiles: [{ id: "tile-a", kind: "tools" }],
    tree: null,
    freeRects: { "tile-a": { x: 0, y: 0, w: 100, h: 50 } },
  };
}

function renderHostedCanvas(canvasToolbarVisible: boolean) {
  const store = createTopActionsStore();
  return render(
    <MemoryRouter>
      <TopActionsProvider store={store}>
        <PaneOutletProvider>
          <WorkspaceCanvas
            worktreeId={W1}
            agentSessions={[]}
            terminalSessions={[]}
            hasTools
            toolPanelVisible
            terminalDockVisible
            allSessions={[]}
            worktrees={[]}
            projects={[]}
            canvasToolbarVisible={canvasToolbarVisible}
          />
        </PaneOutletProvider>
        <TopActionsOwner zones={["canvas"]}>
          <button type="button" data-testid="probe">
            probe
          </button>
        </TopActionsOwner>
      </TopActionsProvider>
    </MemoryRouter>,
  );
}

describe("WorkspaceCanvas - canvas toolbar disclosure", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      layoutByWorktree: {},
      workspaceDocs: {},
    });
  });

  it("does not render its toolbar row when canvasToolbarVisible is false and a tile can host the actions", () => {
    useWorkspaceStore.setState({ layoutByWorktree: { [W1]: { scratchCanvas: oneTileCanvas() } as never } });
    renderCanvas(false);
    expect(screen.queryByRole("toolbar", { name: "Workspace canvas" })).not.toBeInTheDocument();
  });

  it("renders its toolbar as a dedicated row above the canvas body when canvasToolbarVisible is true", () => {
    const { container } = renderCanvas(true);
    const toolbar = screen.getByRole("toolbar", { name: "Workspace canvas" });
    expect(toolbar).toBeInTheDocument();
    // Its OWN row — a direct child of `.workspace-canvas`, immediately before
    // the body — not portaled up into the top bar (that placement is the
    // detached /workspaces/:id view's alone).
    expect(toolbar.parentElement).toHaveClass("workspace-canvas");
    expect(toolbar.nextElementSibling).toHaveClass("workspace-canvas__body");
    expect(toolbar).not.toHaveClass("workspace-canvas__toolbar--portaled");
    expect(container.querySelector(".workspace-canvas__toolbar")).toBe(toolbar);
  });

  it("stays inline even when a toolbar outlet is registered (only the detached view portals)", () => {
    render(
      <MemoryRouter>
        <PaneOutletProvider>
          <ToolbarOutlet paneKey={WORKSPACE_CANVAS_TOOLBAR_KEY} />
          <WorkspaceCanvas
            worktreeId={W1}
            agentSessions={[]}
            terminalSessions={[]}
            hasTools
            toolPanelVisible
            terminalDockVisible
            allSessions={[]}
            worktrees={[]}
            projects={[]}
            canvasToolbarVisible
          />
        </PaneOutletProvider>
      </MemoryRouter>,
    );
    const toolbar = screen.getByRole("toolbar", { name: "Workspace canvas" });
    expect(toolbar.parentElement).toHaveClass("workspace-canvas");
  });
});

describe("WorkspaceCanvas - actions hosts (6.2)", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({ layoutByWorktree: {}, workspaceDocs: {} });
  });

  function withTile() {
    useWorkspaceStore.setState({ layoutByWorktree: { [W1]: { scratchCanvas: oneTileCanvas() } as never } });
  }

  /** The chip is rendered once outside the canvas; the registry marks exactly one reserve span under it. */
  const activeReserves = () => Array.from(document.querySelectorAll<HTMLElement>(".actions-host__reserve[data-active]"));

  it("toolbar visible: the active reserve is only in the toolbar", () => {
    withTile();
    renderHostedCanvas(true);
    expect(screen.getAllByTestId("probe")).toHaveLength(1);
    const reserves = activeReserves();
    expect(reserves).toHaveLength(1);
    expect(screen.getByRole("toolbar", { name: "Workspace canvas" }).contains(reserves[0]!)).toBe(true);
  });

  it("toolbar hidden with tiles: the active reserve is only in the top-right tile's header, after its remove button", () => {
    withTile();
    renderHostedCanvas(false);
    expect(screen.getAllByTestId("probe")).toHaveLength(1);
    const reserves = activeReserves();
    expect(reserves).toHaveLength(1);
    const header = reserves[0]!.closest(".workspace-canvas__tile-header") as HTMLElement;
    expect(header).not.toBeNull();
    // The reserve is the header's LAST item, so the remove/exit X is never under the chip.
    const close = header.querySelector(".workspace-canvas__tile-close") as HTMLElement;
    expect(close.compareDocumentPosition(reserves[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header.lastElementChild!.contains(reserves[0]!)).toBe(true);
    expect(screen.queryByRole("toolbar", { name: "Workspace canvas" })).toBeNull();
  });

  it.each([true, false])("a fullscreen tile (toolbar visible=%s): no reserve anywhere", (toolbarVisible) => {
    withTile();
    renderHostedCanvas(toolbarVisible);
    const header = screen.getByTitle("Click to fullscreen · drag to move");
    act(() => {
      firePointer("pointerdown", header, { clientX: 0, clientY: 0 });
      firePointer("pointerup", window, {});
    });
    expect(screen.getByTitle("Click to exit fullscreen")).toBeInTheDocument();
    expect(activeReserves()).toHaveLength(0);
  });

  it("toolbar hidden with zero tiles: the toolbar row is forced back and holds the reserve", () => {
    renderHostedCanvas(false);
    const toolbar = screen.getByRole("toolbar", { name: "Workspace canvas" });
    const reserves = activeReserves();
    expect(reserves).toHaveLength(1);
    expect(toolbar.contains(reserves[0]!)).toBe(true);
  });

  it("clicking the reserve in a tile header leaves the tile non-fullscreen", () => {
    withTile();
    const { container } = renderHostedCanvas(false);
    const reserve = activeReserves()[0]!;
    act(() => {
      firePointer("pointerdown", reserve, { clientX: 0, clientY: 0 });
      firePointer("pointerup", window, {});
      fireEvent.click(reserve);
    });
    expect(container.querySelector(".workspace-canvas__tile--fullscreen")).toBeNull();
    expect(screen.queryByTitle("Click to exit fullscreen")).toBeNull();
  });
});

describe("WorkspaceCanvas - Windows picker cross-worktree note", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({ layoutByWorktree: {}, workspaceDocs: {} });
  });

  it("shows the cross-worktree note on an unsaved (scratch) canvas", async () => {
    const user = userEvent.setup();
    renderCanvas();
    await user.click(screen.getByText("Windows"));
    expect(
      screen.getByText("To add panes from other worktrees, save this canvas as a workspace."),
    ).toBeInTheDocument();
  });

  it("hides the cross-worktree note on the detached (saved) workspace-view — the only place isSaved is ever true", async () => {
    const user = userEvent.setup();
    const docId = "doc-1";
    const canvas: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    useWorkspaceStore.setState({
      workspaceDocs: { [docId]: { id: docId, name: "Doc", contextKey: W1, ...canvas } },
    });
    render(
      <MemoryRouter>
        <PaneOutletProvider>
          <WorkspaceCanvas
            worktreeId={W1}
            agentSessions={[]}
            terminalSessions={[]}
            hasTools
            toolPanelVisible
            terminalDockVisible
            allSessions={[]}
            worktrees={[]}
            projects={[]}
            canvasToolbarVisible
            detachedWorkspaceId={docId}
          />
        </PaneOutletProvider>
      </MemoryRouter>,
    );
    await user.click(screen.getByText("Windows"));
    expect(
      screen.queryByText("To add panes from other worktrees, save this canvas as a workspace."),
    ).not.toBeInTheDocument();
  });

  it("offers a project's direct sessions in the cross-context picker (saved workspace), addable with no worktreeId", async () => {
    const user = userEvent.setup();
    const docId = "doc-1";
    const canvas: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    useWorkspaceStore.setState({
      workspaceDocs: { [docId]: { id: docId, name: "Doc", contextKey: W1, ...canvas } },
    });
    const project = {
      id: "proj-a",
      name: "Proj A",
      path: "/home/dev/proj-a",
      prefix: "pa",
      isGit: true,
      createdAt: new Date().toISOString(),
      hidden: false,
      lspEnabled: false,
    };
    const directSession = {
      id: "sess-direct-1",
      worktreeId: null,
      projectId: "proj-a",
      modeId: "mode-1",
      type: "agent" as const,
      name: "My Direct Agent",
      isMain: false,
      state: "idle" as const,
      lifecycleState: "idle" as const,
      tmuxName: "sess-direct-1",
      createdAt: new Date().toISOString(),
    };
    render(
      <MemoryRouter>
        <PaneOutletProvider>
          <WorkspaceCanvas
            worktreeId={W1}
            agentSessions={[]}
            terminalSessions={[]}
            hasTools
            toolPanelVisible
            terminalDockVisible
            allSessions={[directSession]}
            worktrees={[]}
            projects={[project]}
            canvasToolbarVisible
            detachedWorkspaceId={docId}
          />
        </PaneOutletProvider>
      </MemoryRouter>,
    );
    await user.click(screen.getByText("Windows"));
    expect(screen.getByText("Direct")).toBeInTheDocument();
    const item = screen.getByText("My Direct Agent");
    expect(item).toBeInTheDocument();

    await user.click(item);

    // Tile landed with the direct session's id and no worktreeId (undefined —
    // it's not scoped to any other worktree, matching an own-worktree tile).
    const doc = useWorkspaceStore.getState().workspaceDocs[docId];
    expect(doc?.tiles).toHaveLength(1);
    expect(doc?.tiles[0]).toMatchObject({ kind: "agent", sessionId: "sess-direct-1" });
    expect(doc?.tiles[0]?.worktreeId).toBeUndefined();
  });

  it("a worktree's classic canvas never binds to a saved doc even if a stale activeWorkspaceId is present (regression)", async () => {
    const user = userEvent.setup();
    const docId = "doc-1";
    const canvas: CanvasGeometry = { mode: "free", tiles: [], tree: null, freeRects: {} };
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: { activeWorkspaceId: docId, scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} } } as never,
      },
      workspaceDocs: { [docId]: { id: docId, name: "Doc", contextKey: W1, ...canvas } },
    });
    renderCanvas();
    expect(screen.getByText("Unsaved canvas")).toBeInTheDocument();
    expect(screen.queryByText("Doc")).not.toBeInTheDocument();
    await user.click(screen.getByText("Windows"));
    expect(
      screen.getByText("To add panes from other worktrees, save this canvas as a workspace."),
    ).toBeInTheDocument();
  });
});

describe("WorkspaceCanvas - Windows picker stays open", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} },
        },
      },
      workspaceDocs: {},
    });
  });

  it("keeps the popup open after adding AND after removing a tile", async () => {
    const user = userEvent.setup();
    const { container } = renderCanvas();
    await user.click(screen.getByText("Windows"));
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeTruthy();

    // "Tools" is always offered (hasTools). Add → popup stays open, tile added.
    await user.click(screen.getByRole("menu").querySelector("button:last-of-type")!);
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeTruthy();
    expect(useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!.tiles).toHaveLength(1);

    // Same item again → removes, popup STILL open (symmetric with add).
    await user.click(screen.getByRole("menu").querySelector("button:last-of-type")!);
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeTruthy();
    expect(useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!.tiles).toHaveLength(0);
  });

  it("still closes on an outside click", async () => {
    const user = userEvent.setup();
    const { container } = renderCanvas();
    await user.click(screen.getByText("Windows"));
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeTruthy();
    await user.click(document.body);
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeFalsy();
  });
});

describe("WorkspaceCanvas - free-mode click-to-front z-order", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
  });

  it("raises the tapped tile above the others without reordering the tiles array", () => {
    const canvas: CanvasGeometry = {
      mode: "free",
      tiles: [
        { id: "tile-a", kind: "tools" },
        { id: "tile-b", kind: "agent", sessionId: "sess-b" },
        { id: "tile-c", kind: "terminal", sessionId: "sess-c" },
      ],
      tree: null,
      freeRects: {
        "tile-a": { x: 0, y: 0, w: 40, h: 40 },
        "tile-b": { x: 10, y: 10, w: 40, h: 40, z: 5 },
        "tile-c": { x: 20, y: 20, w: 40, h: 40, z: 9 },
      },
    };
    useWorkspaceStore.setState({
      layoutByWorktree: { [W1]: { scratchCanvas: canvas } as never },
      workspaceDocs: {},
    });
    const { container } = renderCanvas();

    // tile-a starts at the back (z undefined → 0). Click anywhere inside it.
    const tiles = container.querySelectorAll(".workspace-canvas__tile");
    const tileA = tiles[0] as HTMLElement;
    act(() => {
      tileA
        .querySelector(".workspace-canvas__tile-body")!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });

    const after = useWorkspaceStore.getState().layoutByWorktree[W1]!.scratchCanvas!;
    expect(after.freeRects["tile-a"]!.z).toBe(10);
    // Every other tile keeps its own z — no relative reshuffle.
    expect(after.freeRects["tile-b"]!.z).toBe(5);
    expect(after.freeRects["tile-c"]!.z).toBe(9);
    // Array order is untouched.
    expect(after.tiles.map((t) => t.id)).toEqual(["tile-a", "tile-b", "tile-c"]);
  });
});

describe("WorkspaceCanvas - saveAsWorkspace detachment", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          scratchCanvas: { mode: "free", tiles: [{ id: "t1", kind: "tools" }], tree: null, freeRects: {} },
        },
      },
      workspaceDocs: {},
    });
  });

  it("creates a detached doc, clears the scratch canvas, and navigates to /workspaces/:id — without setting activeWorkspaceId", async () => {
    const user = userEvent.setup();
    function LocationProbe() {
      const location = useLocation();
      return <div data-testid="location">{location.pathname}</div>;
    }
    render(
      <MemoryRouter initialEntries={[`/worktree/${W1}`]}>
        <LocationProbe />
        <PaneOutletProvider>
          <WorkspaceCanvas
            worktreeId={W1}
            agentSessions={[]}
            terminalSessions={[]}
            hasTools={false}
            toolPanelVisible
            terminalDockVisible
            allSessions={[]}
            worktrees={[]}
            projects={[]}
            canvasToolbarVisible
          />
        </PaneOutletProvider>
      </MemoryRouter>,
    );
    await user.click(screen.getByTitle("Save this arrangement as a named workspace"));
    await user.type(screen.getByLabelText("Workspace name"), "My Workspace");
    await user.click(screen.getByLabelText("Confirm save workspace"));

    const state = useWorkspaceStore.getState();
    const docs = Object.values(state.workspaceDocs);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.name).toBe("My Workspace");
    expect(docs[0]!.tiles).toHaveLength(1);
    // Detached: the worktree never remembers it (no setActiveWorkspace call).
    expect(state.layoutByWorktree[W1]!.activeWorkspaceId).toBeNull();
    // Its own scratch canvas was cleared and reset — NOT bound to the saved
    // doc's tiles (the pre-existing seed effect immediately reconstructs an
    // empty canvas from whatever's still open in this worktree, `hasTools`
    // false + no sessions here means genuinely empty — see its own doc
    // comment in WorkspaceCanvas.tsx).
    expect(state.layoutByWorktree[W1]!.scratchCanvas?.tiles).toHaveLength(0);
    // Navigated to the new doc's own route.
    expect(screen.getByTestId("location")).toHaveTextContent(`/workspaces/${docs[0]!.id}`);
  });
});

describe("WorkspaceCanvas - tile status/PR class emission (D21 dedup)", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({ layoutByWorktree: {}, workspaceDocs: {}, showAgentStatusBorders: true });
  });

  const worktree = { id: W1, projectId: "proj-a", branch: "feature-x", name: "feature-x" } as never;

  function renderOneAgentTile(session: Record<string, unknown>, kind: "agent" | "terminal" = "agent") {
    const canvas: CanvasGeometry = {
      mode: "free",
      tiles: [{ id: "tile-a", kind, sessionId: session.id as string }],
      tree: null,
      freeRects: { "tile-a": { x: 0, y: 0, w: 100, h: 100 } },
    };
    useWorkspaceStore.setState({
      layoutByWorktree: { [W1]: { scratchCanvas: canvas } as never },
      workspaceDocs: {},
    });
    return render(
      <MemoryRouter>
        <PaneOutletProvider>
          <WorkspaceCanvas
            worktreeId={W1}
            agentSessions={kind === "agent" ? [session as never] : []}
            terminalSessions={kind === "terminal" ? [session as never] : []}
            hasTools={false}
            toolPanelVisible
            terminalDockVisible
            allSessions={[session as never]}
            worktrees={[worktree]}
            projects={[]}
            canvasToolbarVisible
          />
        </PaneOutletProvider>
      </MemoryRouter>,
    );
  }

  it("exited + merged PR emits exactly --pr-merged and --exited (D21: colour disagrees with the dimming cue on purpose)", () => {
    const session = {
      id: "sess-a",
      worktreeId: W1,
      projectId: "proj-a",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "exited",
      lifecycleState: "exited",
      tmuxName: "sess-a",
      createdAt: "",
      pr: { state: "merged", checkedAt: "", prBranch: "feature-x" },
    };
    const { container } = renderOneAgentTile(session);
    const tile = container.querySelector(".workspace-canvas__tile") as HTMLElement;
    expect(tile.className).toContain("workspace-canvas__tile--pr-merged");
    expect(tile.className).toContain("workspace-canvas__tile--exited");
    // Exactly one of each — no accidental duplicate class token.
    expect(tile.className.match(/workspace-canvas__tile--pr-merged/g)).toHaveLength(1);
    expect(tile.className.match(/workspace-canvas__tile--exited/g)).toHaveLength(1);
  });

  it("exited with no PR emits --exited only once (no duplicate from the lifecycleClass dedup)", () => {
    const session = {
      id: "sess-a",
      worktreeId: W1,
      projectId: "proj-a",
      modeId: "mode-1",
      type: "agent",
      isMain: true,
      state: "exited",
      lifecycleState: "exited",
      tmuxName: "sess-a",
      createdAt: "",
    };
    const { container } = renderOneAgentTile(session);
    const tile = container.querySelector(".workspace-canvas__tile") as HTMLElement;
    expect(tile.className).toContain("workspace-canvas__tile--exited");
    expect(tile.className).not.toContain("pr-merged");
    expect(tile.className).not.toContain("pr-open");
    expect(tile.className.match(/workspace-canvas__tile--exited/g)).toHaveLength(1);
  });

  it("a live terminal session gets no status class or dot (terminals have no idle/waiting lifecycle)", () => {
    const session = {
      id: "sess-t",
      worktreeId: W1,
      projectId: "proj-a",
      modeId: null,
      type: "terminal",
      isMain: false,
      state: "working",
      lifecycleState: "working",
      tmuxName: "sess-t",
      createdAt: "",
      pr: { state: "merged", checkedAt: "", prBranch: "feature-x" },
    };
    const { container } = renderOneAgentTile(session, "terminal");
    const tile = container.querySelector(".workspace-canvas__tile") as HTMLElement;
    expect(tile.className).not.toMatch(/workspace-canvas__tile--(working|pr-merged|pr-open)/);
    expect(tile.querySelector(".status-dot")).toBeNull();
  });
});

describe("WorkspaceCanvas - fullscreen reconciliation", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
  });

  it("un-hides the remaining tile when the fullscreen tile is removed by an external store mutation", () => {
    const canvas: CanvasGeometry = {
      mode: "free",
      tiles: [
        { id: "tile-a", kind: "tools" },
        { id: "tile-b", kind: "agent", sessionId: "sess-b" },
      ],
      tree: null,
      freeRects: {
        "tile-a": { x: 0, y: 0, w: 40, h: 40 },
        "tile-b": { x: 50, y: 0, w: 40, h: 40 },
      },
    };
    useWorkspaceStore.setState({
      layoutByWorktree: { [W1]: { scratchCanvas: canvas } as never },
      workspaceDocs: {},
    });
    renderCanvas();

    // Click (not drag) tile-a's title bar to enter fullscreen — every OTHER
    // tile (tile-b) hides via `display:none` while a tile is fullscreen.
    const headers = screen.getAllByTitle("Click to fullscreen · drag to move");
    act(() => {
      firePointer("pointerdown", headers[0]!, { clientX: 0, clientY: 0 });
      firePointer("pointerup", window, {});
    });
    expect(screen.getByTitle("Click to exit fullscreen")).toBeInTheDocument();
    const tileB = screen.getByText("agent").closest(".workspace-canvas__tile") as HTMLElement;
    expect(tileB.style.display).toBe("none");
    // Round-2 Bug 4: the fullscreen tile stops above the global status bar.
    const tileA = screen.getByTitle("Click to exit fullscreen").closest(".workspace-canvas__tile") as HTMLElement;
    expect(tileA.style.position).toBe("fixed");
    expect(tileA.getAttribute("style")).toContain("var(--global-status-bar-h");

    // Externally remove the (fullscreen) tile-a via the store, as
    // toggleWorktreeToolsTile does from TopBar — WorkspaceCanvas has no
    // direct hook into this removal, only the reconciliation effect.
    act(() => {
      useWorkspaceStore.setState({
        layoutByWorktree: {
          [W1]: {
            scratchCanvas: {
              mode: "free",
              tiles: [{ id: "tile-b", kind: "agent", sessionId: "sess-b" }],
              tree: null,
              freeRects: { "tile-b": { x: 50, y: 0, w: 40, h: 40 } },
            },
          } as never,
        },
      });
    });

    // tile-b is no longer hidden — the dangling fullscreenTileId ("tile-a")
    // was reconciled away instead of permanently hiding every other tile.
    expect(screen.queryByTitle("Click to exit fullscreen")).not.toBeInTheDocument();
    const tileBAfter = screen.getByText("agent").closest(".workspace-canvas__tile") as HTMLElement;
    expect(tileBAfter.style.display).not.toBe("none");
  });
});

describe("WorkspaceCanvas - DemoEnv event root and portal root", () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      layoutByWorktree: {
        [W1]: {
          ...DEFAULT_WORKTREE_LAYOUT,
          scratchCanvas: { mode: "free", tiles: [], tree: null, freeRects: {} },
        },
      },
      workspaceDocs: {},
    });
  });

  function renderInEnv(host: HTMLElement, portalRoot: HTMLElement | null) {
    const env = { demo: true, viewport: null, scale: 1, portalRoot, eventRoot: host };
    return render(
      <MemoryRouter>
        <DemoEnvProvider value={env}>
          <PaneOutletProvider>
            <WorkspaceCanvas
              worktreeId={W1}
              agentSessions={[]}
              terminalSessions={[]}
              hasTools
              toolPanelVisible
              terminalDockVisible
              allSessions={[]}
              worktrees={[]}
              projects={[]}
              canvasToolbarVisible
            />
          </PaneOutletProvider>
        </DemoEnvProvider>
      </MemoryRouter>,
      { container: host },
    );
  }

  it("the Windows picker ignores clicks on document and closes on a click inside the event root", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const user = userEvent.setup();
    const { container } = renderInEnv(host, null);
    await user.click(screen.getByText("Windows"));
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeTruthy();
    // Outside the env root: the listener is bound to the root, so nothing happens.
    fireEvent.click(document.body);
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeTruthy();
    // Inside the env root (but outside the panel): closes.
    await user.click(host);
    expect(container.querySelector("[data-workspace-canvas-picker-panel]")).toBeFalsy();
    host.remove();
  });
});

describe("WorkspaceCanvas - tile focus request (clickable-file-links 02, Phase 6)", () => {
  const docId = "doc-focus";
  function renderDoc(id = docId) {
    return render(
      <MemoryRouter>
        <PaneOutletProvider>
          <WorkspaceCanvas
            worktreeId={W1}
            agentSessions={[]}
            terminalSessions={[]}
            hasTools
            toolPanelVisible
            terminalDockVisible
            allSessions={[]}
            worktrees={[]}
            projects={[]}
            canvasToolbarVisible
            detachedWorkspaceId={id}
          />
        </PaneOutletProvider>
      </MemoryRouter>,
    );
  }

  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.persist.clearStorage?.();
    useWorkspaceStore.setState({
      layoutByWorktree: {},
      pendingTileFocus: null,
      workspaceDocs: { [docId]: { id: docId, name: "Doc", contextKey: W1, ...oneTileCanvas() } },
    });
  });

  it("6.T2b a request for this doc scrolls the data-tile-id wrapper into view, flashes it and clears the request", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    renderDoc();
    const tile = document.querySelector('[data-tile-id="tile-a"]') as HTMLElement;
    expect(tile).toBeTruthy();
    act(() => useWorkspaceStore.getState().requestTileFocus(docId, "tile-a"));
    expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(scroll.mock.instances[0]).toBe(tile);
    expect(tile.className).toContain("workspace-tile--flash");
    expect(useWorkspaceStore.getState().pendingTileFocus).toBeNull();
  });

  it("6.T2b a request for another docId is ignored (and left pending)", () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    renderDoc();
    act(() => useWorkspaceStore.getState().requestTileFocus("other-doc", "tile-a"));
    expect(scroll).not.toHaveBeenCalled();
    expect(document.querySelector(".workspace-tile--flash")).toBeNull();
    expect(useWorkspaceStore.getState().pendingTileFocus?.docId).toBe("other-doc");
  });
});
