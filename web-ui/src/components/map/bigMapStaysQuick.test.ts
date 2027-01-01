/* A big project (54 worktrees, over 100 agents) stays quick, and a map that is panned or closed does no work. */
import { act, render } from "@testing-library/react";
import { createElement, Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { ProjectMapGit, Session, Worktree } from "@/api/types";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { useServerStore } from "@/hooks/useServerStore";
import { layoutPlace } from "./layout";
import { createLayoutMemory } from "./layout/branchLayout";
import { MapView } from "./MapView";
import { buildMapScene } from "./model/scope";
import type { MapScope } from "./model/types";
import { relations, routeArrows } from "./routing/arrows";

const now = "2026-01-01T00:00:00.000Z";
const projects = [{ id: "p1", name: "p1", path: "/p", prefix: "p", isGit: true, defaultBranch: "main", createdAt: now, hidden: false, lspEnabled: true }];

function bigProject() {
  const worktrees: Worktree[] = [];
  const sessions: Session[] = [];
  const git: ProjectMapGit = { projectId: "p1", isGit: true, worktrees: [] };
  const agent = (id: string, worktreeId: string, extra: Partial<Session>) =>
    sessions.push({ id, name: `Agent ${id} on a longer task`, worktreeId, projectId: "p1", dir: "", cli: "claude", type: "agent", state: "idle", lifecycleState: "idle", createdAt: now, isMain: false, ...extra } as Session);
  for (let i = 0; i < 54; i++) {
    const id = `w${i}`;
    // Some stacked on the one before, spread over a range of distances behind main.
    const stacked = i % 7 === 3;
    worktrees.push({ id, projectId: "p1", branch: `feat/${id}`, baseBranch: stacked ? `feat/w${i - 1}` : "main", createdAt: now } as Worktree);
    git.worktrees.push({ id, ahead: 1 + (i % 4), behind: i % 11, baseWorktreeId: stacked ? `w${i - 1}` : undefined });
    agent(`${id}-a`, id, { isMain: true, dir: i % 5 === 0 ? "web-ui/src" : "" });
    // Every second one has a helper, reporting within the branch or to the branch before.
    if (i % 2 === 0) agent(`${id}-b`, id, { parentSessionId: i % 4 === 0 ? `${id}-a` : `w${Math.max(0, i - 2)}-a` });
    if (i % 2 === 1 || i % 9 === 0) agent(`${id}-c`, id, { parentSessionId: `${id}-a` });
  }
  return { worktrees, sessions, git };
}

/** Processor time of this thread: the other test files running alongside do not count. */
function cpuMs(): number {
  const { threadCpuUsage } = process as unknown as { threadCpuUsage?: () => { user: number; system: number } };
  if (!threadCpuUsage) return performance.now();
  const { user, system } = threadCpuUsage.call(process);
  return (user + system) / 1000;
}

/** `round` draws one branch's commits differently, which moves its agents: nothing is answered from the routing memo. */
function draw(narrow: boolean, round: number) {
  const { worktrees, sessions, git } = bigProject();
  git.worktrees[0]!.ahead = 1 + round;
  const scope = { kind: "project", id: "p1", key: "project:p1" } as MapScope;
  const viewport = narrow ? { w: 390, h: 844 } : { w: 1600, h: 900 };
  const start = cpuMs();
  const scene = buildMapScene({ scope, projects, worktrees, sessions, sessionStates: {}, gitByProject: { p1: git }, spaces: [], vibes: [], showMerged: false });
  const layout = layoutPlace(scene, scope, { narrow, viewport, memory: createLayoutMemory() });
  const rel = relations(scene.allAgents, { sessions, projects, worktrees, vibes: [] });
  const arrows = routeArrows(layout, rel, { narrow: layout.vertical });
  return { ms: cpuMs() - start, scene, layout, arrows };
}

describe("a big map", () => {
  it.each([
    ["wide", false],
    ["on a phone", true],
  ])("is laid out and its lines routed within 150 ms (%s)", (_, narrow) => {
    // The fastest of five: the budget is for the work, not for what else the machine is doing.
    const runs = [0, 1, 2, 3, 4].map((round) => draw(narrow, round));
    const { scene, layout, arrows } = runs[0]!;
    expect(scene.allAgents.length).toBeGreaterThan(100);
    // The git facts reached the map: branches are stacked and behind main.
    const places = scene.lines.flatMap((l) => l.places);
    expect(places.filter((p) => p.baseId).length).toBeGreaterThan(5);
    expect(places.some((p) => p.behind > 0)).toBe(true);
    // A line sign list is the memo's own: the same one twice would mean a run that routed nothing.
    expect(new Set(runs.map((r) => r.arrows.signs)).size).toBe(runs.length);
    expect(Object.keys(layout.nodes)).toHaveLength(scene.allAgents.length);
    expect(arrows.links.length).toBeGreaterThan(40);
    expect(Math.min(...runs.map((r) => r.ms))).toBeLessThan(150);
  });
});

describe("the work a map does", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function open() {
    vi.useFakeTimers();
    const { worktrees, sessions, git } = bigProject();
    useServerStore.getState().replaceAll({ projects, worktrees, sessions });
    const api = createMockApi();
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    api.on = ((type: string, f: (e: unknown) => void) => {
      const set = listeners.get(type) ?? listeners.set(type, new Set()).get(type)!;
      set.add(f);
      return () => void set.delete(f);
    }) as typeof api.on;
    const fetched = vi.fn(async () => git);
    api.getProjectMap = fetched;
    const commits = vi.fn();
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const view = render(
      createElement(
        PaneOutletProvider,
        null,
        createElement(Profiler, { id: "map", onRender: commits }, createElement(MapView, { api, base: { kind: "project", id: "p1", dir: "" }, isMobile: false })),
      ),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    return { view, listeners, fetched, commits, added, removed };
  }

  it("does not render anything again to pan", async () => {
    const { view, commits } = await open();
    const cv = view.container.querySelector<HTMLElement>(".map-cv")!;
    const world = view.container.querySelector<HTMLElement>(".map-world")!;
    const before = world.style.transform;
    commits.mockClear();
    await act(async () => {
      for (let i = 0; i < 20; i++) cv.dispatchEvent(new WheelEvent("wheel", { deltaX: 30, deltaY: 20, bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(world.style.transform).not.toBe(before);
    expect(commits).not.toHaveBeenCalled();
  });

  it("leaves no listener, fetch or frame behind when it is closed", async () => {
    const { view, listeners, fetched, added, removed } = await open();
    view.unmount();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
    const left = added.mock.calls.filter(([type, f]) => !removed.mock.calls.some(([t, g]) => t === type && g === f));
    expect(left.map(([type]) => type)).toEqual([]);
    expect([...listeners.values()].reduce((n, s) => n + s.size, 0)).toBe(0);
    const frames = vi.spyOn(window, "requestAnimationFrame");
    const asked = fetched.mock.calls.length;
    window.dispatchEvent(new Event("focus"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    expect(fetched.mock.calls.length).toBe(asked);
    expect(frames).not.toHaveBeenCalled();
  });
});
