/* The map's motion on the real view: what a new branch, a filter and a merge show, moment by moment. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Session, Worktree } from "@/api/types";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { useServerStore } from "@/hooks/useServerStore";
import { useMapViewStore } from "@/store/mapViewStore";
import { MapView } from "../MapView";
import { PART_SPEED, spring } from "./springs";

const now = "2026-01-01T00:00:00.000Z";
const agent = (id: string, worktreeId: string, extra: Partial<Session> = {}) =>
  ({ id, name: `Agent ${id}`, worktreeId, projectId: "p1", dir: "", cli: "claude", type: "agent", state: "idle", lifecycleState: "idle", createdAt: now, isMain: true, ...extra }) as Session;
const tree = (id: string) => ({ id, projectId: "p1", branch: `feat/${id}`, baseBranch: "main", createdAt: now, pinnedAt: null, hiddenAt: null, lspEnabled: true }) as Worktree;
const pr = (id: string, state: "open" | "merged", number: number) => ({ pr: { state, number, prBranch: `feat/${id}`, checkedAt: now } }) as Partial<Session>;
const projects = [{ id: "p1", name: "p1", path: "/p", prefix: "p", isGit: true, defaultBranch: "main", createdAt: now, hidden: false, lspEnabled: true }];

const store = (worktrees: string[], sessions: Session[]) =>
  act(() => useServerStore.getState().replaceAll({ projects, worktrees: worktrees.map(tree), sessions }));
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function open(worktrees: string[], sessions: Session[]) {
  store(worktrees, sessions);
  const api = createMockApi();
  const getProjectMap = vi.fn(async (projectId: string) => ({ projectId, isGit: true, worktrees: [] }));
  api.getProjectMap = getProjectMap;
  const view = render(
    <PaneOutletProvider>
      <MapView api={api} base={{ kind: "project", id: "p1", dir: "" }} isMobile={false} />
    </PaneOutletProvider>,
  );
  await tick(600);
  const q = <T extends Element = HTMLElement>(selector: string) => view.container.querySelector<T & HTMLElement>(selector);
  return { view, q, getProjectMap };
}

const size = (name: "clientWidth" | "clientHeight", value: number) =>
  Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });

beforeEach(() => {
  vi.useFakeTimers();
  size("clientWidth", 1400);
  size("clientHeight", 800);
});
afterEach(() => {
  vi.useRealTimers();
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  useMapViewStore.getState().setShowMerged(false);
});

describe("motion on the map", () => {
  it("shows a new worktree's agent once the branch has arrived, then draws its line from nothing", async () => {
    const { q } = await open(["a"], [agent("boss", "a")]);
    // The worktree first, its agent a moment later, as the daemon tells it.
    store(["a", "b"], [agent("boss", "a")]);
    await tick(120);
    store(["a", "b"], [agent("boss", "a"), agent("kid", "b", { parentSessionId: "boss" })]);
    const tile = () => q('[data-agent="kid"]')!;
    const line = () => q('.map-link[data-link="kid"]')!;
    expect([tile().style.opacity, line().style.opacity, line().style.transition]).toEqual(["0", "0", "none"]);
    await tick(900);
    expect([tile().style.opacity, line().style.opacity]).toEqual(["0", "0"]);
    await tick(900);
    expect(Number(tile().style.opacity)).toBeGreaterThan(0);
    await tick(3000);
    expect([tile().style.opacity, line().style.opacity, line().style.transition]).toEqual(["", "", ""]);
  });

  it("fades finished branches in when they are shown, and out when they are hidden", async () => {
    const { q, view } = await open(["a", "old"], [agent("one", "a"), agent("two", "old", pr("old", "merged", 3))]);
    expect(q('.map-track[data-place-of="old"]')).toBeNull();
    act(() => useMapViewStore.getState().setShowMerged(true));
    const label = () => q('.map-label[data-place="old"]')!;
    expect([label().style.opacity, q('[data-agent="two"]')!.style.opacity]).toEqual(["0", "0"]);
    await tick(1500);
    expect(label().style.opacity).toBe("");
    act(() => useMapViewStore.getState().setShowMerged(false));
    const ghosts = () => view.container.querySelectorAll("[data-ghost]");
    // The branch and its words are still there, and no longer anything to click or find.
    expect(label()).toBeNull();
    expect(ghosts().length).toBeGreaterThan(1);
    expect(view.container.querySelector("[data-ghost][data-place], [data-ghost] [data-agent]")).toBeNull();
    await tick(1500);
    expect(ghosts()).toHaveLength(0);
  });

  it("fades a dimmed branch to and from its own strength, not full", async () => {
    // The real styles, which dim what is finished.
    const styles = document.head.appendChild(document.createElement("style"));
    styles.textContent = readFileSync(resolve(__dirname, "../../../styles/mapTree.css"), "utf8");
    const { q, view } = await open(["a", "old"], [agent("one", "a"), agent("two", "old", pr("old", "merged", 3))]);
    const parts = () => [q('.map-stop[data-agent="two"]')!, q('.map-label[data-place="old"]')!];
    const most = async (els: () => HTMLElement[]) => {
      const seen = els().map(() => 0);
      for (let i = 0; i < 60; i++) {
        await tick(16);
        els().forEach((el, n) => (seen[n] = Math.max(seen[n]!, Number(el.style.opacity))));
      }
      return seen;
    };
    act(() => useMapViewStore.getState().setShowMerged(true));
    // Rising towards 0.6 (the tile) and 0.75 (its branch's words), never past them.
    const [tile, words] = await most(parts);
    expect(tile).toBeLessThanOrEqual(0.6);
    expect(tile).toBeGreaterThan(0.45);
    expect(words).toBeLessThanOrEqual(0.75);
    expect(words).toBeGreaterThan(0.6);
    await tick(1500);
    act(() => useMapViewStore.getState().setShowMerged(false));
    const ghosts = () => [".map-stop[data-ghost]", ".map-label[data-ghost]"].map((s) => view.container.querySelector<HTMLElement>(s)!);
    const [stop, label] = ghosts().map((g) => Number(g.style.opacity));
    expect(stop).toBeLessThanOrEqual(0.6);
    expect(stop).toBeGreaterThan(0.4);
    expect(label).toBeLessThanOrEqual(0.75);
    styles.remove();
  });

  it("keeps an older merge dot in place until the next commit lands, and asks git only then", async () => {
    const both = (a: "open" | "merged", b: "open" | "merged") => [agent("one", "a", pr("a", a, 1)), agent("two", "b", pr("b", b, 2))];
    const { q, getProjectMap } = await open(["a", "b"], both("open", "open"));
    store(["a", "b"], both("merged", "open"));
    await tick(8000);
    const older = () => q('.map-merge[data-mg="a"]')!.getAttribute("transform");
    const first = older();
    const asked = getProjectMap.mock.calls.length;

    store(["a", "b"], both("merged", "merged"));
    await tick(1500);
    expect(older()).toBe(first);
    expect(getProjectMap.mock.calls.length).toBe(asked);
    await tick(600);
    expect(getProjectMap.mock.calls.length).toBe(asked + 1);
    await tick(3000);
    expect(older()).not.toBe(first);
  });

  it("gets its parts there with the camera", () => {
    const cur = { x: 0 };
    spring(cur, {}, { x: 100 }, PART_SPEED, 0.67);
    expect(cur.x).toBeGreaterThan(99);
  });
});
