import { describe, expect, it } from "vitest";
import {
  addTab,
  agentTab,
  browserTab,
  fileTab,
  groupOfTab,
  normalize,
  reconcile,
  splitGroup,
  terminalTab,
  type BaseLayoutV1,
  type BaseRef,
  type LayoutOp,
  type TabDescriptor,
} from "./baseLayout";
import type { Session } from "@/api/types";
import { compose, viewOfTab } from "./baseViews";
import { HERE, planTabDrop, STAYS, type TabTarget } from "./tabPlacement";

const WT: BaseRef = { kind: "worktree", id: "w1", dir: "" };
const checkout = { kind: "worktree" as const, id: "w1" };
const file = fileTab(checkout, "a.ts");
const page = browserTab(checkout, { url: "http://localhost/" });
const sessions = ["a1", "a2", "a3"].map(
  (id) => ({ id, type: "agent", state: "idle", projectId: "p1", worktreeId: "w1", isMain: id === "a1" }) as Session,
);
const ROOM = { w: 4000, h: 3000 };

const apply = (l: BaseLayoutV1, ...ops: LayoutOp[]) => ops.reduce((x, op) => op(x), l);
const start = reconcile(null, WT, sessions, [], undefined, { views: true });
/** a1 | a2 in one view, a file and a page in a shared split beside it. */
const full = apply(start, addTab(file), addTab(page), splitGroup("g_v_a1", "right", agentTab("a2"), "g_a2"));
const view = compose(full, "agent:a1");
const shared = groupOfTab(view, file.id)!;

const drop = (tab: TabDescriptor, target: TabTarget, room = ROOM) => {
  const plan = planTabDrop(view, tab, target, room, "main");
  return { label: plan.label, ok: plan.ok, after: plan.ok && plan.op ? plan.op("g_new")(full) : full };
};

describe("planTabDrop with agent views", () => {
  it("keeps agents in the agent area", () => {
    expect(drop(agentTab("a3"), { groupId: shared, side: "center" }).ok).toBe(false);
    expect(drop(agentTab("a3"), { groupId: shared, side: "left" }).ok).toBe(false);
    const joined = drop(agentTab("a3"), { groupId: "g_a2", side: "center" }).after;
    expect(groupOfTab(joined, "agent:a3")).toBe("g_a2");
    const beside = drop(agentTab("a3"), { groupId: "g_a2", side: "right" }).after;
    expect(viewOfTab(beside, "agent:a3")).toBe("v:a1");
  });

  it("a file goes with the agent in the middle or between two agents, and stays for every agent at the outer edge", () => {
    const middle = drop(file, { groupId: "g_a2", side: "center" });
    expect(middle.label).toBe("Goes with main");
    expect(viewOfTab(middle.after, file.id)).toBe("v:a1");
    const between = drop(file, { groupId: "g_a2", side: "left" });
    expect(between.label).toBe("Goes with main");
    expect(viewOfTab(between.after, file.id)).toBe("v:a1");
    const outer = drop(file, { groupId: "g_a2", side: "right" });
    expect(outer.label).toBe(STAYS);
    expect(outer.after.groups.g_new?.tabs).toEqual([file.id]);
  });

  it("a page or terminal never joins an agent: any edge puts it beside the area", () => {
    for (const tab of [page, terminalTab("t1")]) {
      expect(drop(tab, { groupId: "g_a2", side: "center" }).ok).toBe(false);
      expect(drop(tab, { groupId: "g_a2", index: 0 }).ok).toBe(false);
      const inner = drop(tab, { groupId: "g_a2", side: "left" });
      expect(inner.label).toBe(STAYS);
      expect(inner.after.groups.g_new?.tabs).toEqual([tab.id]);
    }
  });

  it("says when there is no room", () => {
    expect(drop(page, { groupId: "g_a2", side: "right" }, { w: 900, h: 600 })).toMatchObject({
      ok: false,
      label: "No room to split",
    });
  });
});

describe("planTabDrop in a space", () => {
  it("moves and splits anything anywhere", () => {
    const space = apply(
      normalize({ version: 1, root: null, groups: {}, tabs: {} }),
      addTab(agentTab("a1")),
      splitGroup("g_main", "right", file, "g_f"),
    );
    const at = (tab: TabDescriptor, target: TabTarget) => planTabDrop(space, tab, target, ROOM, "");
    expect(at(agentTab("a1"), { groupId: "g_f", side: "center" })).toMatchObject({ ok: true, label: "Move here" });
    expect(at(agentTab("a1"), { groupId: "g_f", side: "left" })).toMatchObject({ ok: true, label: "Split left" });
  });

  it("a tab's own spot is a target that changes nothing", () => {
    const own = { ok: true, label: HERE, op: null };
    const at = (tab: TabDescriptor, target: TabTarget) => planTabDrop(view, tab, target, ROOM, "main");
    // Alone in its split: anywhere on it.
    for (const side of ["center", "left", "top"] as const) {
      expect(at(agentTab("a2"), { groupId: "g_a2", side })).toMatchObject(own);
    }
    expect(at(agentTab("a2"), { groupId: "g_a2", index: 1 })).toMatchObject(own);
    // Among others: either side of itself, and the body of its split.
    expect(at(file, { groupId: shared, index: 0 })).toMatchObject(own);
    expect(at(file, { groupId: shared, index: 1 })).toMatchObject(own);
    expect(at(file, { groupId: shared, side: "center" })).toMatchObject(own);
    expect(at(file, { groupId: shared, index: 2 })).toMatchObject({ ok: true, label: "Move here" });
  });
});
