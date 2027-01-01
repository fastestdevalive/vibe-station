import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Session, Worktree } from "@/api/types";
import { joinD, joinPath, useMergeHold } from "./motion/mergeEffect";
import type { MapLayout } from "./model/types";
import type { MapAgent, MapPlace, MapScene } from "./model/types";
import { sceneChanges, type SceneMemory } from "./motion/sceneChanges";
import type { Relation } from "./routing/arrows";

const place = (id: string, over: Partial<MapPlace> = {}) =>
  ({ id, kind: "worktree", name: id, projectId: "p", ahead: 0, pr: null, gitKnown: true, ...over }) as MapPlace;
const agent = (id: string, placeId: string) => ({ id, name: id, placeId }) as MapAgent;
const scene = (places: MapPlace[], agents: MapAgent[]): MapScene => ({
  lines: [{ projectId: "p", mainPlaceId: "main", noGit: false, places, agents }],
  groups: [],
  allAgents: agents,
  finishedCount: 0,
});
const lead = (childId: string, id: string): Relation => ({ childId, childName: childId, onMap: true, lead: { id, name: id, where: "", same: true } });
const pr = (state: "open" | "draft" | "merged") => ({ state }) as MapPlace["pr"];

const first = scene([place("w1", { pr: pr("open"), ahead: 1 })], [agent("a", "w1"), agent("b", "w1")]);
const open = (known: string[] = []): SceneMemory => sceneChanges(null, first, [lead("b", "a")], known).memory;

describe("what just happened on the map", () => {
  it("is nothing when the map opens, and nothing when nothing changed", () => {
    expect(sceneChanges(null, first, [lead("b", "a")]).changes).toEqual([]);
    expect(sceneChanges(open(), first, [lead("b", "a")]).changes).toEqual([]);
  });

  it("grows a new worktree and shows its new agent with its lead", () => {
    const next = scene([...first.lines[0]!.places, place("w2")], [...first.allAgents, agent("c", "w2")]);
    expect(sceneChanges(open(), next, [lead("b", "a"), lead("c", "a")]).changes).toEqual([
      { kind: "grow", placeId: "w2" },
      { kind: "appear", agentId: "c", placeId: "w2" },
      { kind: "lead", agentId: "c" },
    ]);
  });

  it("does not take what a filter reveals for something new", () => {
    const next = scene([...first.lines[0]!.places, place("old")], [...first.allAgents, agent("hidden", "old")]);
    expect(sceneChanges(open(["old", "hidden"]), next, [lead("b", "a")]).changes).toEqual([]);
  });

  it("sees a changed lead, a commit and a merge, each once", () => {
    const next = scene([place("w1", { pr: pr("merged"), ahead: 2 })], first.allAgents);
    const rel = [lead("a", "b")];
    const seen = sceneChanges(open(), next, rel);
    expect(seen.changes).toEqual([{ kind: "merged", placeId: "w1" }, { kind: "commit", placeId: "w1" }, { kind: "lead", agentId: "a" }]);
    expect(sceneChanges(seen.memory, next, rel).changes).toEqual([]);
  });

  it("sees a draft PR merged too: ready and merge can fall between two checks", () => {
    const draft = scene([place("w1", { pr: pr("draft") })], []);
    const memory = sceneChanges(null, draft, []).memory;
    expect(sceneChanges(memory, scene([place("w1", { pr: pr("merged") })], []), []).changes).toEqual([{ kind: "merged", placeId: "w1" }]);
  });

  it("tells of a branch falling further behind only when its number goes up", () => {
    const at = (behind: number) => scene([place("w1", { behind })], []);
    const memory = sceneChanges(null, at(2), []).memory;
    expect(sceneChanges(memory, at(2), []).changes).toEqual([]);
    expect(sceneChanges(memory, at(3), []).changes).toEqual([{ kind: "behind", placeId: "w1" }]);
  });

  it("is not told of a PR that was already merged, or of commits git had not yet counted", () => {
    const loading = scene([place("w1", { pr: pr("merged"), gitKnown: false })], []);
    const memory = sceneChanges(null, loading, []).memory;
    expect(sceneChanges(memory, scene([place("w1", { pr: pr("merged"), ahead: 3 })], []), []).changes).toEqual([]);
  });
});

const worktrees = [{ id: "w1", projectId: "p", branch: "feat/x" }] as Worktree[];
const withPr = (state: string) =>
  [{ id: "a", worktreeId: "w1", isMain: true, pr: { state, number: 42, prBranch: "feat/x" } }] as unknown as Session[];
const hold = (first: string, play = true) =>
  renderHook((p: { sessions: Session[]; leaving: boolean }) => useMergeHold({ mapKey: "k", worktrees, play, ...p }), {
    initialProps: { sessions: withPr(first), leaving: false },
  });

describe("a PR merged while the map is open", () => {
  it("holds the branch from the same drawing on, until its story is over", () => {
    const h = hold("open");
    expect([h.result.current.holding.size, h.result.current.merges]).toEqual([0, []]);
    h.rerender({ sessions: withPr("merged"), leaving: false });
    expect([...h.result.current.holding]).toEqual(["w1"]);
    expect(h.result.current.merges).toEqual([{ id: "w1", projectId: "p", number: 42 }]);
    act(() => h.result.current.release("w1"));
    expect(h.result.current.holding.size).toBe(0);
    expect(h.result.current.merged.has("w1")).toBe(true);
  });

  it("skips to the end when you leave the map, and without motion", () => {
    const h = hold("open");
    h.rerender({ sessions: withPr("merged"), leaving: false });
    h.rerender({ sessions: withPr("merged"), leaving: true });
    expect(h.result.current.holding.size).toBe(0);

    const still = hold("open", false);
    still.rerender({ sessions: withPr("merged"), leaving: false });
    expect([still.result.current.holding.size, still.result.current.merged.size]).toEqual([0, 1]);
  });

  it("holds a draft that turns merged as well", () => {
    const h = hold("draft");
    h.rerender({ sessions: withPr("merged"), leaving: false });
    expect([...h.result.current.holding]).toEqual(["w1"]);
  });

  it("tells nothing of a PR that was merged before the map opened", () => {
    const h = hold("merged");
    expect([h.result.current.holding.size, h.result.current.merges]).toEqual([0, []]);
  });

  it("draws the way back from the branch's tip to the newest end of main", () => {
    const layout = { vertical: false, nodes: {}, obstacles: [] } as unknown as MapLayout;
    const pts = joinPath(layout, { x: -300, y: 0, h: -168, tip: 120 }, { x: 0, y: 0 });
    expect(pts[0]).toEqual([-180, -168]);
    expect(pts.at(-1)).toEqual([0, 0]);
    expect(joinD(pts, false)).toMatch(/^M-180,-168.*Q.* 0 0$/);
  });
});
