import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useMapViewStore } from "@/store/mapViewStore";
import { useMapFlight } from "./FlyLayer";

const BASE = { kind: "project" as const, id: "p1", dir: "" };
const agent = (id: string) =>
  ({ id, name: id, type: "agent", cli: "claude", projectId: "p1", worktreeId: null, state: "idle", createdAt: "" }) as unknown as Session;

/** Tabs with the given agents as panes, and a map with their tiles and (on desktop) the pane beside it. */
function Harness({ open, panes, mapPane = true }: { open: boolean; panes: string[]; mapPane?: boolean }) {
  const { mapBase, flyLayer } = useMapFlight(BASE, open);
  return (
    <div>
      <div className="main-stack__tabs">
        {panes.map((id) => (
          <div key={id} data-pane-host="" data-pane-key={`agent:${id}`} />
        ))}
      </div>
      {mapBase ? (
        <div className="map-layer">
          {mapPane ? <div className="map-pane" /> : null}
          {["a", "b"].map((id) => (
            <div key={id} className="map-stop" data-agent={id}>
              <span className="map-stop__tile" />
            </div>
          ))}
        </div>
      ) : null}
      {flyLayer}
    </div>
  );
}

const flip = (open: boolean) => act(() => useMapViewStore.getState().setView("project:p1:", open ? "map" : "tabs"));
const tick = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const boxes = () =>
  [...document.querySelectorAll("[data-fly-box]")].map(
    (el) => `${el.getAttribute("data-fly-box")}${el.classList.contains("is-frame") ? " beside" : ""}`,
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}),
  } as DOMRect);
  useServerStore.setState({ sessions: [agent("a"), agent("b")] });
  useMapViewStore.setState({ viewByPlace: {}, selectedByMap: { "project:p1": "a" } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("agents flying between Tabs and the map", () => {
  it("flies what Tabs shows now when turned round after another agent was picked", () => {
    const view = render(<Harness open={false} panes={["a"]} />);
    flip(true);
    view.rerender(<Harness open panes={["a"]} />);
    expect(boxes()).toEqual(["a beside"]);
    tick(80);

    act(() => useMapViewStore.getState().select("project:p1", "b"));
    flip(false);
    view.rerender(<Harness open={false} panes={["b"]} />);
    expect(boxes()).toEqual(["b beside"]);
  });

  it("looks again on the way out when Tabs were not drawn yet", () => {
    useMapViewStore.setState({ viewByPlace: { "project:p1:": "map" } });
    const view = render(<Harness open panes={[]} />);
    flip(false);
    view.rerender(<Harness open={false} panes={[]} />);
    expect(boxes()).toEqual([]);
    view.rerender(<Harness open={false} panes={["a"]} />);
    tick(48);
    expect(boxes()).toEqual(["a beside"]);
  });

  it("starts looking at the first frame, however late it comes", () => {
    useMapViewStore.setState({ viewByPlace: { "project:p1:": "map" } });
    const view = render(<Harness open panes={[]} />);
    flip(false);
    view.rerender(<Harness open={false} panes={[]} />);
    // The new place takes longer to draw than the whole time it is looked for.
    const real = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => real() + 400);
    tick(16);
    view.rerender(<Harness open={false} panes={["a"]} />);
    tick(32);
    expect(boxes()).toEqual(["a beside"]);
  });

  it("flies to the tile where there is no pane beside the map (phone)", () => {
    const view = render(<Harness open={false} panes={["a"]} mapPane={false} />);
    flip(true);
    view.rerender(<Harness open panes={["a"]} mapPane={false} />);
    expect(boxes()).toEqual(["a"]);
  });
});
