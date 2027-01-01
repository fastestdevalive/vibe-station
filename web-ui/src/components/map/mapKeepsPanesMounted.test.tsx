import { StrictMode, useEffect } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, beforeEach } from "vitest";
import type { Session } from "@/api/types";
import { PaneOutletProvider, PaneOutlet } from "@/components/layout/paneOutlets";
import { PaneHostLayer, type PaneKey } from "@/components/layout/PaneHostLayer";
import { DEFAULT_MAP_PANE_WIDTH, useMapViewStore } from "@/store/mapViewStore";
import { MapAgentPane } from "./MapAgentPane";
import { mergeMapPaneKeys } from "./mapPaneKeys";
import { setWaitingAgent } from "./motion/pendingPane";

let mounts: Record<string, number> = {};
let unmounts: Record<string, number> = {};

function SpyPane({ id }: { id: string }) {
  useEffect(() => {
    mounts[id] = (mounts[id] ?? 0) + 1;
    return () => {
      unmounts[id] = (unmounts[id] ?? 0) + 1;
    };
  }, [id]);
  return <div data-testid={`spy-pane-${id}`}>pane:{id}</div>;
}

const makeSessions = (...ids: string[]): Pick<Session, "id" | "state" | "supersededBy">[] =>
  ids.map((id) => ({ id, state: "idle", supersededBy: null }));

describe("Map keeps panes mounted", () => {
  beforeEach(() => {
    mounts = {};
    unmounts = {};
    useMapViewStore.setState({
      viewByPlace: {},
      cameraByMap: {},
      selectedByMap: {},
      heldPanes: [],
      returnTo: null,
      showMerged: false,
      showLinks: true,
    });
  });

  function Harness({
    mapOpen,
    mapKey = "project:p1",
    rawKeys,
    sessions = makeSessions("s1", "s2"),
  }: {
    mapOpen: boolean;
    mapKey?: string;
    rawKeys: PaneKey[];
    sessions?: Pick<Session, "id" | "state" | "supersededBy">[];
  }) {
    const selectedAgentId = useMapViewStore((s) => s.selectedByMap[mapKey] ?? null);
    const heldPanes = useMapViewStore((s) => s.heldPanes);
    const paneKeys = mergeMapPaneKeys(rawKeys, { mapOpen, selectedAgentId, heldPanes, sessions });
    return (
      <PaneOutletProvider>
        {mapOpen && selectedAgentId ? (
          <div data-testid="map-area">
            <PaneOutlet paneKey={`agent:${selectedAgentId}`} priority={1} />
          </div>
        ) : null}
        <div data-testid="tabs-area">
          {rawKeys.includes("agent:s1") ? <PaneOutlet paneKey="agent:s1" /> : null}
        </div>
        <PaneHostLayer paneKeys={paneKeys} renderPane={(k) => <SpyPane id={k} />} />
      </PaneOutletProvider>
    );
  }

  it("does not build the chat of a pick still sliding in, even when the hidden Tabs view asks for it", () => {
    act(() => setWaitingAgent("s1"));
    render(<Harness mapOpen={true} rawKeys={["agent:s1"]} />);
    expect(mounts["agent:s1"]).toBeUndefined();
    act(() => setWaitingAgent(null));
    expect(mounts["agent:s1"]).toBe(1);
    // Once built it stays, whatever waits.
    act(() => setWaitingAgent("s1"));
    expect([mounts["agent:s1"], unmounts["agent:s1"] ?? 0]).toEqual([1, 0]);
    act(() => setWaitingAgent(null));
  });

  it("keeps mount=1, unmount=0 and identical host node across tabs -> map -> select -> close -> tabs", () => {
    const { rerender, container } = render(<Harness mapOpen={false} rawKeys={["agent:s1"]} />);
    const host = container.querySelector('[data-pane-host][data-pane-key="agent:s1"]') as HTMLElement;
    expect(host).toBeTruthy();
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);
    expect(screen.getByTestId("tabs-area").contains(host)).toBe(true);

    rerender(<Harness mapOpen={true} rawKeys={["agent:s1"]} />);
    act(() => useMapViewStore.getState().select("project:p1", "s1"));
    expect(screen.getByTestId("map-area").contains(host)).toBe(true);
    expect(container.querySelector('[data-pane-host][data-pane-key="agent:s1"]')).toBe(host);

    act(() => useMapViewStore.getState().select("project:p1", null));
    expect(screen.getByTestId("tabs-area").contains(host)).toBe(true);

    rerender(<Harness mapOpen={false} rawKeys={["agent:s1"]} />);
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);
    expect(container.querySelector('[data-pane-host][data-pane-key="agent:s1"]')).toBe(host);
  });

  it("priority outlet wins even if the tabs outlet re-registers after it", () => {
    function PriorityHarness({ tabsKey }: { tabsKey: string }) {
      return (
        <PaneOutletProvider>
          <div data-testid="map-area">
            <PaneOutlet paneKey="agent:s1" priority={1} />
          </div>
          <div data-testid="tabs-area">
            <PaneOutlet key={tabsKey} paneKey="agent:s1" priority={0} />
          </div>
          <PaneHostLayer paneKeys={["agent:s1"]} renderPane={(k) => <SpyPane id={k} />} />
        </PaneOutletProvider>
      );
    }

    const { rerender, container } = render(<PriorityHarness tabsKey="t1" />);
    const host = container.querySelector('[data-pane-host][data-pane-key="agent:s1"]') as HTMLElement;
    expect(screen.getByTestId("map-area").contains(host)).toBe(true);

    rerender(<PriorityHarness tabsKey="t2" />);
    expect(screen.getByTestId("map-area").contains(host)).toBe(true);
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);
  });

  it("exit to a place whose layout is not loaded yet keeps the pane mounted", () => {
    act(() => useMapViewStore.getState().select("project:p1", "s1"));
    const { rerender, container } = render(<Harness mapOpen={true} rawKeys={[]} />);
    const host = container.querySelector('[data-pane-host][data-pane-key="agent:s1"]') as HTMLElement;
    expect(host).toBeTruthy();

    rerender(<Harness mapOpen={false} rawKeys={[]} />);
    expect(container.querySelector('[data-pane-host][data-pane-key="agent:s1"]')).toBe(host);
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);

    rerender(<Harness mapOpen={false} rawKeys={["agent:s1"]} />);
    expect(screen.getByTestId("tabs-area").contains(host)).toBe(true);
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);
  });

  it("return to a map after leaving by sidebar keeps the selected agent mounted (H1)", () => {
    act(() => useMapViewStore.getState().select("project:p1", "s1"));
    const { rerender, container } = render(<Harness mapOpen={true} rawKeys={[]} />);
    const host = container.querySelector('[data-pane-host][data-pane-key="agent:s1"]') as HTMLElement;
    expect(screen.getByTestId("map-area").contains(host)).toBe(true);

    // Leave to worktree W1 in Tabs (W1's rawKeys contain s1), then return to project P on Map.
    rerender(<Harness mapOpen={false} rawKeys={["agent:s1"]} />);
    expect(screen.getByTestId("tabs-area").contains(host)).toBe(true);

    rerender(<Harness mapOpen={true} rawKeys={[]} />);
    expect(screen.getByTestId("map-area").contains(host)).toBe(true);
    expect(container.querySelector('[data-pane-host][data-pane-key="agent:s1"]')).toBe(host);
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);
  });

  it("A -> B -> A on one map keeps both panes mounted without remount (M1)", () => {
    act(() => useMapViewStore.getState().select("project:p1", "s1"));
    const { container } = render(
      <StrictMode>
        <Harness mapOpen={true} rawKeys={[]} />
      </StrictMode>,
    );
    const hostA = container.querySelector('[data-pane-host][data-pane-key="agent:s1"]') as HTMLElement;
    expect(screen.getByTestId("map-area").contains(hostA)).toBe(true);

    act(() => useMapViewStore.getState().select("project:p1", "s2"));
    const hostB = container.querySelector('[data-pane-host][data-pane-key="agent:s2"]') as HTMLElement;
    expect(screen.getByTestId("map-area").contains(hostB)).toBe(true);

    const holdersBefore = Array.from(container.querySelectorAll(".pane-holder--offscreen"));
    const mountsA = mounts["agent:s1"];
    const unmountsA = unmounts["agent:s1"] ?? 0;
    const mountsB = mounts["agent:s2"];
    const unmountsB = unmounts["agent:s2"] ?? 0;

    act(() => useMapViewStore.getState().select("project:p1", "s1"));
    expect(screen.getByTestId("map-area").contains(hostA)).toBe(true);
    expect(container.querySelector('[data-pane-host][data-pane-key="agent:s1"]')).toBe(hostA);
    expect(Array.from(container.querySelectorAll(".pane-holder--offscreen"))).toEqual(holdersBefore);
    expect(mounts["agent:s1"]).toBe(mountsA);
    expect(unmounts["agent:s1"] ?? 0).toBe(unmountsA);
    expect(mounts["agent:s2"]).toBe(mountsB);
    expect(unmounts["agent:s2"] ?? 0).toBe(unmountsB);
  });

  it("MapAgentPane fullscreen, resize, and close keep the pane host node unchanged", () => {
    useMapViewStore.setState({ paneWidth: DEFAULT_MAP_PANE_WIDTH });
    const onClose = () => useMapViewStore.getState().select("project:p1", null);
    act(() => useMapViewStore.getState().select("project:p1", "s1"));

    const { container } = render(
      <PaneOutletProvider>
        <MapAgentPane
          base={{ kind: "project", id: "p1", dir: "" }}
          session={undefined}
          sessionId="s1"
          isMobile={false}
          onClose={onClose}
        />
        <PaneHostLayer paneKeys={["agent:s1"]} renderPane={(k) => <SpyPane id={k} />} />
      </PaneOutletProvider>,
    );

    const pane = screen.getByTestId("map-pane");
    const host = container.querySelector('[data-pane-host][data-pane-key="agent:s1"]') as HTMLElement;
    expect(pane.contains(host)).toBe(true);
    expect(pane.style.width).toBe("420px");

    // Toggle fullscreen: swaps `.pane-viewport-fullscreen` without remounting host.
    fireEvent.click(screen.getByTestId("map-pane-fullscreen"));
    expect(pane.classList.contains("pane-viewport-fullscreen")).toBe(true);
    expect(container.querySelector('[data-pane-host][data-pane-key="agent:s1"]')).toBe(host);
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);

    fireEvent.click(screen.getByTestId("map-pane-fullscreen"));
    expect(pane.classList.contains("pane-viewport-fullscreen")).toBe(false);

    // Double-click resize handle resets persisted width to 420.
    act(() => useMapViewStore.getState().setPaneWidth(510));
    expect(pane.style.width).toBe("510px");
    fireEvent.doubleClick(screen.getByTestId("map-pane-resize"));
    expect(useMapViewStore.getState().paneWidth).toBe(420);
    expect(mounts["agent:s1"]).toBe(1);
    expect(unmounts["agent:s1"] ?? 0).toBe(0);

    // Close clears selection.
    fireEvent.click(screen.getByTestId("map-pane-close"));
    expect(useMapViewStore.getState().selectedByMap["project:p1"]).toBeNull();
  });
});
