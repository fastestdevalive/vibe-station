import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createMockApi } from "@/api/mock";
import type { Project, Session, Worktree } from "@/api/types";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey } from "@/lib/baseLayout";
import { useMapViewStore } from "@/store/mapViewStore";
import { MapView } from "./MapView";

const now = "2026-01-01T00:00:00.000Z";

function makeProject(id: string): Project {
  return {
    id,
    name: id,
    path: `/p/${id}`,
    prefix: "p",
    isGit: true,
    defaultBranch: "main",
    createdAt: now,
    hidden: false,
    lspEnabled: true,
  };
}

function makeWt(id: string, projectId: string): Worktree {
  return {
    id,
    projectId,
    branch: `feat/${id}`,
    baseBranch: "main",
    createdAt: now,
    pinnedAt: null,
    hiddenAt: null,
    lspEnabled: true,
  };
}

function makeSession(id: string, worktreeId: string | null): Session {
  return {
    id,
    worktreeId,
    projectId: "p1",
    dir: "",
    cli: "claude",
    modeId: "m1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: id,
    createdAt: now,
    lastTurnEndedAt: null,
    lastViewedAt: null,
  };
}

describe("Whole project mode", () => {
  let origRO: typeof window.ResizeObserver;
  let origMM: typeof window.matchMedia;
  let origCW: PropertyDescriptor | undefined;
  let origCH: PropertyDescriptor | undefined;
  let roCb: ResizeObserverCallback | null = null;
  let vpW = 1000;
  let vpH = 700;

  beforeEach(() => {
    vpW = 1000;
    vpH = 700;
    roCb = null;
    origMM = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    origRO = window.ResizeObserver;
    origCW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    origCH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => vpW });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => vpH });
    window.ResizeObserver = class {
      // A real resize reaches every observer (the canvas's and the top bar's).
      constructor(cb: ResizeObserverCallback) {
        const before = roCb;
        roCb = (entries, observer) => {
          before?.(entries, observer);
          cb(entries, observer);
        };
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    useMapViewStore.setState({
      viewByPlace: {},
      cameraByMap: {},
      selectedByMap: {},
      focusByMap: {},
      keptByMap: {},
      wholeProjectByMap: {},
      heldPanes: [],
      returnTo: null,
      showMerged: false,
      showLinks: true,
    });
  });

  afterEach(() => {
    window.matchMedia = origMM;
    window.ResizeObserver = origRO;
    if (origCW) Object.defineProperty(HTMLElement.prototype, "clientWidth", origCW);
    if (origCH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origCH);
  });

  it("re-fits when viewport shrinks, stays fit on agent select, and exits without gliding back on user move", async () => {
    const worktrees = Array.from({ length: 3 }, (_, i) => makeWt(`wt-${i + 1}`, "p1"));
    const sessions = worktrees.map((w, i) => makeSession(`s-${i + 1}`, w.id));
    useServerStore.getState().replaceAll({
      projects: [makeProject("p1")],
      worktrees,
      sessions,
    });

    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    const proj = { kind: "project" as const, id: "p1", dir: "" };
    useMapViewStore.setState({
      viewByPlace: { [baseKey(wt1)]: "map", [baseKey(proj)]: "map" },
    });

    const api = createMockApi();
    const { rerender, unmount } = render(
      <PaneOutletProvider>
        <MapView api={api} base={proj} isMobile={false} />
      </PaneOutletProvider>,
    );

    // Button is available on the project's own map too.
    const wholeBtn = screen.getByRole("button", { name: /Whole project/i });
    expect(wholeBtn).toBeInTheDocument();

    // Switch to a focused worktree and turn Whole project mode on.
    rerender(
      <PaneOutletProvider>
        <MapView api={api} base={wt1} isMobile={false} />
      </PaneOutletProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Whole project/i }));
    expect(useMapViewStore.getState().wholeProjectByMap["project:p1"]).toBe(true);
    const camAtStart = { ...useMapViewStore.getState().cameraByMap["project:p1"]! };

    // Viewport shrinks (e.g. pane opens or window narrows): re-fits to smaller zoom.
    vpW = 580;
    vpH = 500;
    // A later size counts once it stops changing.
    vi.useFakeTimers();
    act(() => {
      roCb?.([], {} as ResizeObserver);
      vi.advanceTimersByTime(100);
    });
    vi.useRealTimers();
    const camAfterShrink = { ...useMapViewStore.getState().cameraByMap["project:p1"]! };
    expect(camAfterShrink.z).toBeLessThan(camAtStart.z);
    expect(useMapViewStore.getState().wholeProjectByMap["project:p1"]).toBe(true);

    // Selecting an agent while mode is on opens it without exiting the mode.
    fireEvent.click(screen.getByTestId("map-agent-s-3"));
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBe("s-3");
    expect(useMapViewStore.getState().wholeProjectByMap["project:p1"]).toBe(true);
    expect(useMapViewStore.getState().cameraByMap["project:p1"]!.z).toBe(camAfterShrink.z);

    // User zoom-in exits the mode and keeps the user's camera (does not glide back to wt-1).
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useMapViewStore.getState().wholeProjectByMap["project:p1"]).toBe(false);
    expect(useMapViewStore.getState().cameraByMap["project:p1"]!.z).toBeGreaterThan(camAfterShrink.z);

    unmount();
  });

  it("survives Tabs <-> Map in mapViewStore", () => {
    useServerStore.getState().replaceAll({
      projects: [makeProject("p1")],
      worktrees: [makeWt("wt-1", "p1")],
      sessions: [makeSession("s-1", "wt-1")],
    });
    const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
    const api = createMockApi();
    const { unmount } = render(
      <PaneOutletProvider>
        <MapView api={api} base={wt1} isMobile={false} />
      </PaneOutletProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Whole project/i }));
    expect(useMapViewStore.getState().wholeProjectByMap["project:p1"]).toBe(true);
    unmount();

    // Re-mounting after Tabs -> Map still has Whole project mode on.
    const { unmount: unmount2 } = render(
      <PaneOutletProvider>
        <MapView api={api} base={wt1} isMobile={false} />
      </PaneOutletProvider>,
    );
    expect(screen.getByRole("button", { name: /Whole project/i })).toHaveAttribute("aria-pressed", "true");
    unmount2();
  });

  const wt1 = { kind: "worktree" as const, id: "wt-1", dir: "" };
  const camera = () => document.querySelector<HTMLElement>(".map-world")!.style.transform;
  const zoom = () => Number(/scale\(([^)]+)\)/.exec(camera())![1]);
  const resize = (w: number, h: number) => {
    vpW = w;
    vpH = h;
    act(() => {
      roCb?.([], {} as ResizeObserver);
    });
  };
  function mountWorktreeMap(count: number, isMobile = false, api = createMockApi()) {
    const worktrees = Array.from({ length: count }, (_, i) => makeWt(`wt-${i + 1}`, "p1"));
    useServerStore.getState().replaceAll({
      projects: [makeProject("p1")],
      worktrees,
      sessions: worktrees.map((w, i) => makeSession(`s-${i + 1}`, w.id)),
    });
    return render(
      <PaneOutletProvider>
        <MapView api={api} base={wt1} isMobile={isMobile} />
      </PaneOutletProvider>,
    );
  }
  const wholeButton = () => screen.getByRole("button", { name: "Whole project" });

  it("does not glide back to the selected agent when a user move puts it out of view", () => {
    mountWorktreeMap(8);
    fireEvent.click(wholeButton());
    fireEvent.click(screen.getByTestId("map-agent-s-3"));
    const before = camera();
    fireEvent.wheel(document.querySelector(".map-cv")!, { deltaY: 5000 });
    expect(useMapViewStore.getState().wholeProjectByMap["project:p1"]).toBe(false);
    expect(camera()).not.toBe(before);
    // Exactly the wheel's move: only y changed, by the wheel's delta.
    const [x, y] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(before)!.slice(1).map(Number);
    expect(camera()).toContain(`translate(${x}px, ${y! - 5000}px)`);
  });

  it("keeps a Fit map over a later resize", () => {
    mountWorktreeMap(8);
    fireEvent.click(screen.getByRole("button", { name: "Fit map" }));
    const fitted = camera();
    resize(960, 700);
    expect(camera()).toBe(fitted);
  });

  it("crops a very large project at the smallest zoom, keeps the open agent in view, and stays pressed", () => {
    mountWorktreeMap(60);
    fireEvent.click(wholeButton());
    const whole = camera();
    expect(zoom()).toBe(0.5);
    // Cropped: some of the tree is off the screen.
    const [ox, oy] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(whole)!.slice(1).map(Number);
    const off = [...document.querySelectorAll<HTMLElement>(".map-stop[data-agent]")].filter((s) => {
      const [x, y] = [parseFloat(s.style.left) * 0.5 + ox!, parseFloat(s.style.top) * 0.5 + oy!];
      return x < 0 || y < 0 || x > vpW || y > vpH;
    });
    expect(off.length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Fit map" }));
    expect(camera()).toBe(whole);
    expect(wholeButton()).toHaveAttribute("aria-pressed", "true");

    // Opening the agent furthest from the newest end: the frame moves to it, and it is drawn whole.
    const stops = [...document.querySelectorAll<HTMLElement>(".map-stop[data-agent]")];
    const far = stops.reduce((a, b) => (parseFloat(b.style.left) < parseFloat(a.style.left) ? b : a));
    fireEvent.click(far);
    expect(zoom()).toBe(0.5);
    const [x, y] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(camera())!.slice(1).map(Number);
    const at = { x: parseFloat(far.style.left) * 0.5 + x!, y: parseFloat(far.style.top) * 0.5 + y! };
    expect(at.x).toBeGreaterThanOrEqual(19 * 0.5);
    expect(at.x).toBeLessThanOrEqual(vpW - 19 * 0.5);
    expect(at.y).toBeGreaterThanOrEqual(19 * 0.5);
    expect(at.y).toBeLessThanOrEqual(vpH - 19 * 0.5);
    expect(wholeButton()).toHaveAttribute("aria-pressed", "true");
  });

  it("goes straight to the final framing while a tools pane slides, when it knows where that ends", async () => {
    vi.useFakeTimers();
    const api = createMockApi();
    api.getProjectMap = async (projectId) => ({ projectId, isGit: false, worktrees: [] });
    // More branches than fit at 1000 px, so the two ends are framed at different zooms.
    const stack = mountWorktreeMap(12, false, api).container;
    stack.classList.add("main-stack");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    fireEvent.click(wholeButton());
    act(() => void vi.advanceTimersByTime(600));
    const cam = () => /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\((-?[\d.]+)\)/.exec(camera())!.slice(1).map(Number);
    const start = cam();
    stack.dataset.mapEndW = "700";
    resize(900, 700);
    const third = cam();
    resize(700, 700);
    const end = cam();
    expect(end).not.toEqual(start);
    third.forEach((v, i) => expect(v).toBeCloseTo(start[i]! + (end[i]! - start[i]!) / 3, 1));
    // The read after it stops finds nothing left to do.
    delete stack.dataset.mapEndW;
    act(() => void vi.advanceTimersByTime(600));
    cam().forEach((v, i) => expect(v).toBeCloseTo(end[i]!, 1));
    vi.useRealTimers();
  });

  it("moves the map with a sliding edge at once, not only when it stops", async () => {
    vi.useFakeTimers();
    const api = createMockApi();
    api.getProjectMap = async (projectId) => ({ projectId, isGit: false, worktrees: [] });
    mountWorktreeMap(3, false, api);
    // The map is live once its git data is in.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    fireEvent.click(wholeButton());
    const x = () => Number(/translate\((-?[\d.]+)px/.exec(camera())![1]);
    const before = x();
    resize(800, 700); // the tools pane, part of the way
    expect(x()).toBeCloseTo(before - 100, 0);
    resize(700, 700);
    expect(x()).toBeCloseTo(before - 150, 0);
    act(() => void vi.advanceTimersByTime(100));
    vi.useRealTimers();
  });

  it("draws the phone button as an icon only", () => {
    mountWorktreeMap(1, true);
    expect(wholeButton().textContent).toBe("");
  });
});
