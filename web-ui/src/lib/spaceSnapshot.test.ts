import { describe, expect, it } from "vitest";
import type { Session } from "@/api/types";
import { addTab, agentTab, fileTab, groupOrder, newTabPage, reconcile, splitGroup, type BaseRef } from "@/lib/baseLayout";
import { compose } from "@/lib/baseViews";
import { snapshotLayout, snapshotMembers } from "./spaceSnapshot";

const base: BaseRef = { kind: "worktree", id: "wt", dir: "" };
const agent = (id: string, extra: Partial<Session> = {}) =>
  ({ id, type: "agent", state: "idle", worktreeId: "wt", projectId: "p", ...extra }) as Session;

describe("space snapshot", () => {
  it("keeps agents and files, leaves out hidden agents and new-tab pages, and does not touch the source", () => {
    const sessions = [agent("a"), agent("b")];
    let view = reconcile(null, base, sessions);
    view = addTab(fileTab({ kind: "worktree", id: "wt" }, "x.ts"))(view);
    view = addTab(newTabPage())(view);
    view.tabs["agent:b"] = { id: "agent:b", kind: "agent", sessionId: "b", hidden: true };
    const before = JSON.stringify(view);
    const snap = snapshotLayout(view, sessions);
    expect(snap.agentIds).toEqual(["a"]);
    expect(snap.hiddenAgents).toBe(1);
    expect(snap.content).toHaveLength(1);
    expect(Object.values(snap.layout.tabs).map((t) => t.kind).sort()).toEqual(["agent", "dashboard", "file"]);
    expect(JSON.stringify(view)).toBe(before);
  });

  it("copies only the view on screen, as plain splits", () => {
    const sessions = [agent("a"), agent("b"), agent("c")];
    let full = reconcile(null, base, sessions, [], undefined, { views: true });
    full = splitGroup("g_v_a", "right", agentTab("b"), "g_b")(full);
    full = addTab(fileTab({ kind: "worktree", id: "wt" }, "x.ts"))(full);
    const snap = snapshotLayout(compose(full, "agent:a"), sessions);
    expect(snap.agentIds).toEqual(["a", "b"]);
    expect(snap.hiddenAgents).toBe(0);
    expect(snap.layout.tabs["agent:c"]).toBeUndefined();
    expect(groupOrder(snap.layout)).toHaveLength(3);
    expect(snap.layout).not.toHaveProperty("views");
    expect(snap.layout).not.toHaveProperty("area");
    const empty = snapshotLayout(compose(reconcile(null, base, [], [], undefined, { views: true }), null), []);
    expect(Object.values(empty.layout.groups).map((g) => g.role)).toEqual([undefined]);
  });

  it("does not list an agent twice when the folder rule covers it", () => {
    const sessions = [agent("a", { dir: "src" }), agent("b")];
    const snap = { ...snapshotLayout(reconcile(null, base, [agent("b")]), sessions), agentIds: ["a", "b"] };
    const folder = { kind: "folder", baseKind: "worktree" as const, baseId: "wt", dir: "src" };
    expect(snapshotMembers(snap, sessions, folder)).toEqual([folder, { kind: "session", sessionId: "b" }]);
  });
});
