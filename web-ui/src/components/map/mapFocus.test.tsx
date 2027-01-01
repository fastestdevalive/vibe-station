/* Where keyboard focus is on the map: as it opens, as Tab walks it, and as the pane closes. */
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Session, Worktree } from "@/api/types";
import { useAgentPanes } from "@/components/layout/agentPanes";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { useServerStore } from "@/hooks/useServerStore";
import { useMapViewStore } from "@/store/mapViewStore";
import { MapView } from "./MapView";

const now = "2026-01-01T00:00:00.000Z";
const projects = [{ id: "p1", name: "p1", path: "/p", prefix: "p", isGit: true, defaultBranch: "main", createdAt: now, hidden: false, lspEnabled: true }];
const worktrees = [{ id: "a", projectId: "p1", branch: "feat/a", baseBranch: "main", createdAt: now, pinnedAt: null, hiddenAt: null, lspEnabled: true }] as Worktree[];
const sessions = [
  { id: "one", name: "Agent one", worktreeId: "a", projectId: "p1", dir: "", cli: "claude", type: "agent", state: "idle", lifecycleState: "idle", createdAt: now, isMain: true },
] as Session[];
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function open() {
  useServerStore.getState().replaceAll({ projects, worktrees, sessions });
  const api = createMockApi();
  api.getProjectMap = async (projectId: string) => ({ projectId, isGit: true, worktrees: [] });
  const view = render(
    <PaneOutletProvider>
      <MapView api={api} base={{ kind: "project", id: "p1", dir: "" }} isMobile={false} />
    </PaneOutletProvider>,
  );
  await tick(1000);
  const q = (selector: string) => view.container.querySelector<HTMLElement>(selector)!;
  return { view, q };
}

beforeEach(() => {
  vi.useFakeTimers();
  useMapViewStore.setState({ selectedByMap: {}, cameraByMap: {}, keptByMap: {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("focus on the map", () => {
  it("goes to the canvas when the map opens with focus nowhere or under it", async () => {
    const { q } = await open();
    expect(document.activeElement).toBe(q(".map-cv"));
  });

  it.each([
    ["under the map", true],
    ["anywhere else", false],
  ])("as it opens, moves only from %s", async (_, inert) => {
    const outside = document.body.appendChild(document.createElement("div"));
    if (inert) outside.setAttribute("inert", "");
    const field = outside.appendChild(document.createElement("button"));
    field.focus();
    const { q } = await open();
    expect(document.activeElement).toBe(inert ? q(".map-cv") : field);
  });

  it("brings what Tab lands on outside the view into the middle", async () => {
    const { q } = await open();
    const world = q(".map-world");
    const stop = q('.map-stop[data-agent="one"]');
    const rect = (x: number, y: number, w: number, h: number) => ({ left: x, top: y, right: x + w, bottom: y + h, width: w, height: h }) as DOMRect;
    q(".map-cv").getBoundingClientRect = () => rect(0, 0, 800, 600);
    stop.getBoundingClientRect = () => rect(1500, 280, 40, 40);
    stop.matches = ((s: string) => s === ":focus-visible" || Element.prototype.matches.call(stop, s)) as typeof stop.matches;
    const before = world.style.transform;
    act(() => stop.focus());
    await tick(1000);
    expect(world.style.transform).not.toBe(before);

    const after = world.style.transform;
    act(() => q(".map-cv").focus());
    stop.getBoundingClientRect = () => rect(100, 100, 40, 40);
    act(() => stop.focus());
    await tick(1000);
    expect(world.style.transform).toBe(after);
  });

  it("goes back to the agent when the pane it was in closes", async () => {
    const { q } = await open();
    act(() => q('.map-stop[data-agent="one"]').click());
    await tick(1000);
    // Stands for the pane's own content (the agent's bar and composer are put there by the pane host).
    const inside = q(".map-pane__body").appendChild(document.createElement("button"));
    inside.focus();
    expect(document.activeElement).toBe(inside);
    // The bar's close button.
    const { actions, pane } = useAgentPanes.getState().mapOverride!;
    act(() => actions.dismiss(pane));
    await tick(1000);
    expect(document.activeElement).toBe(q('.map-stop[data-agent="one"]'));
  });
});
