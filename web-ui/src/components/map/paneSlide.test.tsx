/** The agent pane's slide and live resize, run against the real `MapView` with sizes and frames under test control. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Session } from "@/api/types";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { useAgentPanes } from "@/components/layout/agentPanes";
import { useServerStore } from "@/hooks/useServerStore";
import { useMapViewStore } from "@/store/mapViewStore";
import { baseKey } from "@/lib/baseLayout";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { frame, selectFromOutside } from "./mapNavigation";
import { leaveMapForAgent, openSessionFromMap } from "./openFromMap";
import { MapView } from "./MapView";

const now = "2026-01-01T00:00:00.000Z";
const session = (id: string, channel: "json" | "tmux"): Session => ({
  id,
  worktreeId: "wt-1",
  projectId: "p1",
  dir: "",
  cli: "claude",
  modeId: "m1",
  type: "agent",
  isMain: id === "s-1",
  channel,
  state: "idle",
  lifecycleState: "idle",
  tmuxName: id,
  createdAt: now,
  lastTurnEndedAt: null,
  lastViewedAt: null,
});

const PANE = 420;
const VIEW = 1200;
const base = { kind: "worktree" as const, id: "wt-1", dir: "" };

describe("agent pane slide and drag", () => {
  const originals: [object, string, PropertyDescriptor | undefined][] = [];
  const patch = (target: object, name: string, get: (this: HTMLElement) => unknown) => {
    originals.push([target, name, Object.getOwnPropertyDescriptor(target, name)]);
    Object.defineProperty(target, name, { configurable: true, get });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance", "setTimeout", "clearTimeout"] });
    // The canvas is what the pane leaves of the view, unless the slide has taken the pane out to measure.
    patch(HTMLElement.prototype, "clientWidth", function () {
      if (!this.classList.contains("map-body")) return VIEW;
      const slot = document.querySelector<HTMLElement>(".map-slot");
      const shown = !!slot?.querySelector(".map-pane") && slot.style.display !== "none";
      return shown ? VIEW - (parseFloat(slot!.querySelector<HTMLElement>(".map-pane")!.style.width) || PANE) : VIEW;
    });
    patch(HTMLElement.prototype, "clientHeight", () => 700);
    patch(HTMLElement.prototype, "offsetWidth", () => PANE);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useServerStore.getState().replaceAll({
      projects: [
        { id: "p1", name: "p1", path: "/p", prefix: "p", isGit: true, defaultBranch: "main", createdAt: now, hidden: false, lspEnabled: true },
      ],
      worktrees: [{ id: "wt-1", projectId: "p1", branch: "feat/a", baseBranch: "main", createdAt: now, pinnedAt: null, hiddenAt: null, lspEnabled: true }],
      sessions: [session("s-1", "json"), session("s-2", "tmux")],
    });
    useMapViewStore.setState({
      viewByPlace: {},
      cameraByMap: {},
      selectedByMap: {},
      focusByMap: {},
      keptByMap: {},
      wholeProjectByMap: {},
      paneWidth: PANE,
    });
  });

  afterEach(() => {
    for (const [target, name, d] of originals.splice(0)) {
      if (d) Object.defineProperty(target, name, d);
      else Reflect.deleteProperty(target, name);
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const run = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  /** Two steps: the size read on a timer starts its glide only once the first `act` has ended. */
  const settle = () => {
    run(200);
    run(700);
  };
  const slot = () => document.querySelector<HTMLElement>(".map-slot")!;
  const pane = () => screen.queryByTestId("map-pane") as HTMLElement | null;
  const world = () => document.querySelector<HTMLElement>(".map-world")!.style.transform;
  const boxWidth = () => parseFloat(slot().style.width);

  /** What the agent bar's close does (the bar itself is drawn by the pane host layer). */
  const close = () => act(() => useMapViewStore.getState().select("project:p1", null));

  async function mount() {
    render(
      <PaneOutletProvider>
        <MapView api={createMockApi()} base={base} isMobile={false} />
      </PaneOutletProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
  }

  it("opens and closes in one motion, keeps the pane until it has gone, and turns round half-way", async () => {
    await mount();
    const before = world();

    fireEvent.click(screen.getByTestId("map-agent-s-1"));
    expect(slot()).toHaveClass("is-sliding");
    expect(boxWidth()).toBe(0);
    expect(pane()!.style.width).toBe(`${PANE}px`);
    const widths: number[] = [];
    for (let i = 0; i < 40; i++) {
      run(16);
      if (slot().classList.contains("is-sliding")) widths.push(boxWidth());
      expect(pane()!.style.width).toBe(`${PANE}px`); // never re-wraps
    }
    expect(widths.length).toBeGreaterThan(10);
    expect(widths).toEqual([...widths].sort((a, b) => a - b));
    expect(slot()).not.toHaveClass("is-sliding");

    // Close: still drawn while its box shrinks, then gone, with the camera back where it was.
    const node = pane()!;
    close();
    expect(pane()).toBe(node);
    run(80);
    const half = boxWidth();
    expect(half).toBeGreaterThan(0);
    expect(half).toBeLessThan(PANE);
    // Turned round from where it is.
    fireEvent.click(screen.getByTestId("map-agent-s-1"));
    expect(boxWidth()).toBeCloseTo(PANE, -3);
    expect(pane()).toBe(node);
    run(700);
    close();
    run(700);
    expect(pane()).toBeNull();
    expect(world()).toBe(before);
  });

  it("tells the store of a pick at once and of a close when the slide ends", async () => {
    useMapViewStore.setState({ viewByPlace: { [baseKey(base)]: "map" } });
    await mount();
    const stored = () => useMapViewStore.getState().selectedByMap["project:p1"] ?? null;
    fireEvent.click(screen.getByTestId("map-agent-s-1"));
    expect(stored()).toBe("s-1");
    expect(slot()).toHaveClass("is-sliding");
    // The chat is asked for with the click, not when the pane has arrived.
    expect(useAgentPanes.getState().mapOverride?.pane.tab.id).toBe("agent:s-1");
    run(80);
    fireEvent.click(screen.getByTestId("map-agent-s-2"));
    expect(stored()).toBe("s-2");
    run(700);

    const dismiss = () => {
      const { actions, pane: open } = useAgentPanes.getState().mapOverride!;
      act(() => actions.dismiss(open));
    };
    dismiss();
    run(80);
    expect(stored()).toBe("s-2");
    // A pick from outside while the pane is leaving is not undone by that close.
    act(() => selectFromOutside(session("s-2", "tmux"), base));
    run(700);
    expect(stored()).toBe("s-2");
    dismiss();
    run(700);
    expect(stored()).toBeNull();
    expect(pane()).toBeNull();

    useMapViewStore.setState({ viewByPlace: { [baseKey(base)]: "map" } });
    fireEvent.click(screen.getByTestId("map-agent-s-1"));
    run(80);
    act(() => void leaveMapForAgent(base, 0));
    expect(useMapViewStore.getState().viewByPlace[baseKey(base)]).toBe("tabs");
  });

  it.each([
    ["a chat link", () => void openSessionFromMap(session("s-1", "json"))],
    ["a sidebar row", () => selectFromOutside(session("s-1", "json"), base)],
  ])("slides in a pick from %s like a click on a tile", async (_name, pick) => {
    useMapViewStore.setState({ viewByPlace: { [baseKey(base)]: "map" } });
    useToolsBaseStore.setState({ base });
    await mount();
    act(() => pick());
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBe("s-1");
    expect(slot()).toHaveClass("is-sliding");
    run(700);
    expect(slot()).not.toHaveClass("is-sliding");
    useToolsBaseStore.setState({ base: null });
  });

  it("closes a chat that was still sliding in when a place without it is picked", async () => {
    useServerStore.setState((s) => ({ worktrees: [...s.worktrees, { ...s.worktrees[0]!, id: "wt-2", branch: "feat/b" }] }));
    useMapViewStore.setState({ viewByPlace: { [baseKey(base)]: "map" } });
    await mount();
    fireEvent.click(screen.getByTestId("map-agent-s-1"));
    run(150);
    act(() => frame(base, { kind: "worktree", id: "wt-2", dir: "" }));
    expect(useMapViewStore.getState().selectedByMap["project:p1"] ?? null).toBeNull();
    run(700);
    expect(pane()).toBeNull();
  });

  it("leaves fullscreen only once the shrinking has finished, with no full-size frame after it", async () => {
    await mount();
    fireEvent.click(screen.getByTestId("map-agent-s-1"));
    run(700);
    const node = pane()!;
    const runs: { onfinish?: () => void; fullAtCancel?: boolean }[] = [];
    patch(Element.prototype, "animate", function () {
      return () => {
        const animation: { onfinish?: () => void; fullAtCancel?: boolean; cancel: () => void } = {
          cancel: () => {
            animation.fullAtCancel = node.classList.contains("pane-viewport-fullscreen");
          },
        };
        runs.push(animation);
        return animation;
      };
    });
    const toggle = () =>
      act(() => {
        const { actions, pane: shown } = useAgentPanes.getState().mapOverride!;
        actions.toggleFullscreen!(shown);
      });

    toggle();
    expect(node).toHaveClass("pane-viewport-fullscreen");
    expect(document.querySelector(".map-pane-space")).not.toBeNull(); // the map keeps its width
    toggle();
    expect(node).toHaveClass("pane-viewport-fullscreen"); // still shrinking
    act(() => runs.at(-1)!.onfinish!());
    expect(node).not.toHaveClass("pane-viewport-fullscreen");
    expect(runs.at(-1)!.fullAtCancel).toBe(false);
    expect(pane()).toBe(node);
  });

  it("drags the edge live, saves once on release and puts it back when cancelled", async () => {
    await mount();
    fireEvent.click(screen.getByTestId("map-agent-s-2"));
    run(700);
    const handle = screen.getByTestId("map-pane-resize");
    handle.setPointerCapture = () => {};
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.classList.contains("map-view") ? VIEW : PANE;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 700, width, height: 700, toJSON: () => ({}) } as DOMRect;
    });
    const save = vi.fn(useMapViewStore.getState().setPaneWidth);
    act(() => useMapViewStore.setState({ setPaneWidth: save }));
    const body = pane()!.querySelector<HTMLElement>(".map-pane__body")!;
    const flexBefore = (body.firstElementChild as HTMLElement).style.flex;
    const camera = world();

    fireEvent.pointerDown(handle, { button: 0, clientX: 800 });
    for (const x of [780, 700, 600]) {
      fireEvent.pointerMove(handle, { clientX: x });
      run(16);
      expect(pane()!.style.width).toBe(`${PANE + 800 - x}px`); // at most a frame behind
    }
    const box = body.firstElementChild as HTMLElement;
    expect(box.style.flex).toBe("0 0 auto"); // a terminal keeps its box until release
    expect(world()).toBe(camera);
    expect(save).not.toHaveBeenCalled();
    expect(document.documentElement).toHaveClass("map-col-resizing");
    fireEvent.pointerUp(handle);
    expect(save).toHaveBeenCalledTimes(1);
    expect(useMapViewStore.getState().paneWidth).toBe(620);
    expect(box.style.flex).toBe(flexBefore);
    expect(document.documentElement).not.toHaveClass("map-col-resizing");

    // "Whole project" frames the tree again once, after the release and not during the drag.
    act(() => useMapViewStore.getState().setWholeProject("project:p1", true));
    settle();
    const framed = world();
    fireEvent.pointerDown(handle, { button: 0, clientX: 600 });
    fireEvent.pointerMove(handle, { clientX: 500 });
    run(300);
    expect(world()).toBe(framed);
    fireEvent.pointerUp(handle);
    settle();
    expect(world()).not.toBe(framed);
    act(() => useMapViewStore.getState().setPaneWidth(620));

    fireEvent.pointerDown(handle, { button: 0, clientX: 600 });
    fireEvent.pointerMove(handle, { clientX: 700 });
    run(16);
    fireEvent.pointerCancel(handle);
    expect(pane()!.style.width).toBe("620px");
    expect(save).toHaveBeenCalledTimes(3);
    rect.mockRestore();
  });
});
