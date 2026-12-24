import { describe, expect, it } from "vitest";
import type { Session } from "@/api/types";
import { canReorderAgent, moveId, nestAgents, permuteSortOrders, planAgentDrop, recentOrder, RECENT_HYSTERESIS_MS } from "./sidebarTree";

const agent = (id: string, extra: Partial<Session> = {}) =>
  ({ id, projectId: "p", worktreeId: "w", type: "agent", ...extra }) as Session;
const parentOf = (s: Session) => s.parentSessionId ?? null;

describe("sidebarTree", () => {
  it("nests subagents and still shows every row of a parent loop", () => {
    const list = [agent("a"), agent("b"), agent("c", { parentSessionId: "a" })];
    expect(nestAgents(list, parentOf).map((n) => [n.session.id, n.depth])).toEqual([["a", 0], ["c", 1], ["b", 0]]);
    const loop = [agent("a", { parentSessionId: "b" }), agent("b", { parentSessionId: "a" })];
    expect(nestAgents(loop, parentOf)).toHaveLength(2);
  });

  it("holds Recent order until an agent is clearly newer", () => {
    const at: Record<string, number> = { a: 1000, b: 1001 };
    const order = () => recentOrder([agent("a"), agent("b")], () => 1, (s) => at[s.id]!, ["a", "b"]).map((s) => s.id);
    expect(order()).toEqual(["a", "b"]);
    at.b = 1001 + RECENT_HYSTERESIS_MS;
    expect(order()).toEqual(["b", "a"]);
  });

  it("returns the same list for a move that changes nothing it can", () => {
    const ids = ["a", "b"];
    expect(moveId(ids, "a", "x", "before")).toBe(ids);
    expect(moveId(ids, "b", "a", "before")).toEqual(["b", "a"]);
  });

  it("re-parents from the middle, refuses cycles and keeps a remote link on reorder", () => {
    const boss = agent("boss", { worktreeId: "other" });
    const a = agent("a", { parentSessionId: "boss" });
    const t = agent("t");
    const kid = agent("kid", { parentSessionId: "a" });
    const all = [boss, a, t, kid];
    expect(planAgentDrop(a, t, "inside", all, parentOf)).toEqual({ parentId: "t" });
    expect(planAgentDrop(a, kid, "inside", all, parentOf)).toBeNull();
    expect(planAgentDrop(a, t, "before", all, parentOf)).toEqual({ parentId: undefined, ref: { id: "t", pos: "before" } });
  });

  it("refuses re-parenting when either agent is drafting, archived or superseded", () => {
    const a = agent("a");
    const t = agent("t");
    const draft = agent("d", { state: "drafting" });
    const archived = agent("arch", { archivedAt: "2026-01-01T00:00:00Z" });
    const superseded = agent("sup", { supersededBy: "a" });
    const kid = agent("kid", { parentSessionId: "t" });
    const all = [a, t, draft, archived, superseded, kid];

    expect(planAgentDrop(draft, t, "inside", all, parentOf)).toBeNull();
    expect(planAgentDrop(a, draft, "inside", all, parentOf)).toBeNull();
    expect(planAgentDrop(archived, t, "inside", all, parentOf)).toBeNull();
    expect(planAgentDrop(a, superseded, "inside", all, parentOf)).toBeNull();
    // Edge drop that would adopt t as parent is refused for a draft, while plain root reorder stays allowed.
    expect(planAgentDrop(draft, t, "after", all, parentOf)).toBeNull();
    expect(planAgentDrop(draft, t, "before", all, parentOf)).toEqual({ parentId: undefined, ref: { id: "t", pos: "before" } });
  });

  it("refuses reordering main or dropping before main in worktree and folder lists, not direct root", () => {
    const main = agent("m", { isMain: true });
    const other = agent("o");
    expect(canReorderAgent(main, other, "after")).toBe(false);
    expect(canReorderAgent(other, main, "before")).toBe(false);
    expect(canReorderAgent(other, main, "after")).toBe(true);
    expect(canReorderAgent(other, main, "inside")).toBe(true);
    expect(canReorderAgent(main, other, "inside")).toBe(true);

    const folderMain = agent("fm", { worktreeId: undefined, dir: "sub", isMain: true });
    const folderOther = agent("fo", { worktreeId: undefined, dir: "sub" });
    expect(canReorderAgent(folderMain, folderOther, "after")).toBe(false);
    expect(canReorderAgent(folderOther, folderMain, "before")).toBe(false);

    const directMain = agent("dm", { worktreeId: undefined, isMain: true });
    const directOther = agent("do", { worktreeId: undefined });
    expect(canReorderAgent(directMain, directOther, "after")).toBe(true);
    expect(canReorderAgent(directOther, directMain, "before")).toBe(true);
  });

  it("permutes existing sort orders like the daemon", () => {
    expect(permuteSortOrders([undefined, undefined, undefined])).toEqual([0, 1, 2]);
    expect(permuteSortOrders([1700000002, undefined, 1700000001])).toEqual([1700000001, 1700000002, 1700000003]);
    expect(permuteSortOrders([1, 1, 4])).toEqual([1, 2.5, 4]);
  });
});
