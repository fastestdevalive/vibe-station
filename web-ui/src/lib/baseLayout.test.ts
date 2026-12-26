import { describe, expect, it } from "vitest";
import type { Session, SpaceMember } from "@/api/types";
import {
  addTab,
  browserTab,
  agentTab,
  closeTab,
  contentPlacement,
  diffTab,
  keepsDraft,
  evenSplit,
  fileTab,
  firstContentGroupId,
  groupOfTab,
  groupOrder,
  hasDashboard,
  hiddenTabs,
  hideTab,
  moveTab,
  normalize,
  parseBaseLayout,
  pinTab,
  reconcile,
  replaceTab,
  resolveActiveTab,
  setSplitSizes,
  splitGroup,
  terminalGroupId,
  terminalTab,
  unhideTab,
  visibleTabs,
  type BaseLayoutV1,
  type BaseRef,
} from "./baseLayout";

const WT: BaseRef = { kind: "worktree", id: "w1", dir: "" };
const PROJECT: BaseRef = { kind: "project", id: "p1", dir: "" };
const CHECKOUT = { kind: "worktree", id: "w1" } as const;

const session = (id: string, over: Partial<Session> = {}): Session =>
  ({ id, type: "agent", state: "idle", projectId: "p1", worktreeId: "w1", supersededBy: null, ...over }) as Session;
const agents = [session("a1", { sortOrder: 1 }), session("a2", { sortOrder: 2 })];
const term = session("t1", { type: "terminal" });

const ids = (l: BaseLayoutV1, g: string) => visibleTabs(l, g).map((t) => t.id);
// The layout of someone who has the shell open (on its own it starts hidden).
const base = (sessions = [...agents, term]) => unhideTab("terminal:t1")(reconcile(null, WT, sessions));

describe("reconcile", () => {
  it("derives the same default everywhere: agents on top (no dashboard on worktree root), terminals below at 70/30", () => {
    const l = base();
    expect(l).toEqual(base());
    expect(hasDashboard(WT)).toBe(false);
    expect(hasDashboard(PROJECT)).toBe(true);
    const [top, bottom] = groupOrder(l);
    expect(ids(l, top!)).toEqual(["agent:a1", "agent:a2"]);
    expect(ids(l, bottom!)).toEqual(["terminal:t1"]);
    expect(terminalGroupId(l)).toBe(bottom);
    expect(l.root).toMatchObject({ type: "split", axis: "column", sizes: [0.7, 0.3] });
    expect(l.tabs.dashboard).toBeUndefined();
  });

  it("never opens a shell by itself: one the layout has not seen starts hidden until it is asked for", () => {
    const fresh = reconcile(null, WT, [...agents, term]);
    expect(groupOrder(fresh)).toHaveLength(1);
    expect(hiddenTabs(fresh, "g_main").map((t) => t.id)).toEqual(["terminal:t1"]);
    const shown = addTab(terminalTab("t1"))(fresh);
    expect(ids(shown, terminalGroupId(shown)!)).toEqual(["terminal:t1"]);
    expect(reconcile(shown, WT, [...agents, term])).toEqual(shown);
  });

  it("makes no terminal group without a terminal", () => {
    expect(groupOrder(base(agents))).toHaveLength(1);
  });

  it("leaves sessions of another base, folder or Vibe out", () => {
    const others = [
      session("x1", { worktreeId: "w2" }),
      session("x2", { dir: "web" }),
      session("x3", { worktreeId: null }),
      session("x4", { archivedAt: "2026-01-01" }),
    ];
    expect(ids(base([...agents, ...others]), "g_main")).toEqual(["agent:a1", "agent:a2"]);
    expect(ids(reconcile(null, { ...WT, dir: "web" }, others), "g_main")).toEqual(["dashboard", "agent:x2"]);
    expect(ids(reconcile(null, PROJECT, others), "g_main")).toEqual(["dashboard", "agent:x3"]);
  });

  it("shows a tab draft, keeps its tab when it goes live, and hides drafts that live at /draft/:id", () => {
    const draft = session("d1", { state: "drafting", draftConfig: { entryPoint: "tab" } });
    const elsewhere = session("d2", { state: "drafting", draftConfig: { entryPoint: "worktree" } });
    const l = base([draft, elsewhere]);
    expect(ids(l, "g_main")).toEqual(["agent:d1"]);
    const live = reconcile(l, WT, [session("d1"), elsewhere]);
    expect(live).toEqual(l);
  });

  it("follows a reset agent in place and drops tabs of deleted sessions", () => {
    const l = moveTab("agent:a2", "g_main", "agent:a1")(base());
    const next = reconcile(l, WT, [
      session("a2", { supersededBy: "a3" }),
      session("a3", { sortOrder: 9 }),
      session("a1"),
    ]);
    expect(ids(next, "g_main")).toEqual(["agent:a3", "agent:a1"]);
    expect(groupOrder(next)).toEqual(["g_main"]);
  });

  it("space: members by session, terminals only when the layout has them", () => {
    const space: BaseRef = { kind: "space", id: "s1", dir: "" };
    const members = [{ id: "m1", kind: "session", sessionId: "a2", viaRule: true }] as SpaceMember[];
    const all = [...agents, term];
    const l = reconcile(null, space, all, members);
    expect(ids(l, "g_main")).toEqual(["dashboard", "agent:a2"]);
    const withTerm = reconcile(addTab(terminalTab("t1"))(l), space, all, members);
    expect(groupOfTab(withTerm, "terminal:t1")).toBe(terminalGroupId(withTerm));
    expect(groupOfTab(reconcile(withTerm, space, agents, members), "terminal:t1")).toBeNull();
  });
});

describe("normalize", () => {
  it("repairs a broken layout and is idempotent", () => {
    const broken = {
      version: 1,
      root: {
        id: "s",
        type: "split",
        axis: "row",
        sizes: [0.3, 0.3, 0.4],
        children: [
          { id: "l1", type: "leaf", tileId: "g1" },
          { id: "l2", type: "leaf", tileId: "gone" },
          { id: "l3", type: "leaf", tileId: "g2" },
        ],
      },
      groups: {
        g1: { id: "g1", tabs: ["agent:a1", "missing"], role: "terminal" },
        g2: { id: "g2", tabs: ["agent:a1", "dashboard", "agent:a2"], role: "terminal" },
        orphan: { id: "orphan", tabs: ["agent:a3"] },
      },
      tabs: { "agent:a1": agentTab("a1"), "agent:a2": agentTab("a2"), "agent:a3": agentTab("a3") },
    } as BaseLayoutV1;
    const l = normalize(broken);
    expect(groupOrder(l)).toEqual(["g1", "g2"]);
    expect(ids(l, "g1")).toEqual(["agent:a1"]);
    expect(ids(l, "g2")).toEqual(["dashboard", "agent:a2", "agent:a3"]);
    expect(l.groups.g2!.role).toBeUndefined();
    expect(normalize(l)).toEqual(l);
  });

  it("round-trips unknown fields and tab kinds", () => {
    const l = base();
    const json = JSON.parse(JSON.stringify(l)) as BaseLayoutV1 & Record<string, unknown>;
    json.future = 1;
    json.tabs["map:1"] = { id: "map:1", kind: "map", zoom: 3 };
    json.groups.g_main!.tabs.push("map:1");
    const out = reconcile(parseBaseLayout(json).layout, WT, [...agents, term]);
    expect(out).toMatchObject({ future: 1, tabs: { "map:1": { kind: "map", zoom: 3 } } });
    expect(ids(out, "g_main")).not.toContain("map:1");
  });

  it("strips dashboard when withDashboard is false and keeps at least one non-terminal content group", () => {
    const withDash = reconcile(null, PROJECT, [
      ...agents.map((a) => ({ ...a, worktreeId: null })),
      { ...term, worktreeId: null },
    ]);
    expect(withDash.tabs.dashboard).toBeDefined();
    const stripped = normalize(withDash, false);
    expect(stripped.tabs.dashboard).toBeUndefined();
    expect(ids(stripped, "g_main")).not.toContain("dashboard");

    // Empty content group with a terminal group must NOT collapse into the terminal group.
    const termOnly = base([term]);
    expect(groupOrder(termOnly)).toEqual(["g_main", "g_terminal"]);
    expect(termOnly.groups.g_main?.role).toBeUndefined();
    expect(termOnly.groups.g_terminal?.role).toBe("terminal");
    expect(firstContentGroupId(termOnly)).toBe("g_main");
  });
});

describe("parseBaseLayout", () => {
  it("treats a newer version as read-only and rubbish as no layout", () => {
    expect(parseBaseLayout({ version: 2 })).toEqual({ layout: null, readOnly: true });
    expect(parseBaseLayout({ version: 1 })).toEqual({ layout: null, readOnly: false });
    expect(parseBaseLayout(null)).toEqual({ layout: null, readOnly: false });
  });
});

describe("ops", () => {
  it("hiding the last terminal closes its group; unhiding brings the group back", () => {
    const hidden = hideTab("terminal:t1")(base());
    expect(groupOrder(hidden)).toEqual(["g_main"]);
    expect(hiddenTabs(hidden, "g_main").map((t) => t.id)).toEqual(["terminal:t1"]);
    expect(reconcile(hidden, WT, [...agents, term])).toEqual(hidden);
    const back = unhideTab("terminal:t1")(hidden);
    expect(ids(back, terminalGroupId(back)!)).toEqual(["terminal:t1"]);
  });

  it("splits, and gives the same tree when replayed", () => {
    const split = splitGroup("g_main", "right", agentTab("a2"), "g_new");
    const l = split(base());
    expect(split(base())).toEqual(l);
    expect(groupOrder(l)).toEqual(["g_main", "g_new", "g_terminal"]);
    expect(ids(l, "g_new")).toEqual(["agent:a2"]);
    expect(split(l)).toEqual(l);
    // Moving its only tab away closes the new group.
    expect(groupOrder(moveTab("agent:a2", "g_main")(l))).toEqual(["g_main", "g_terminal"]);
  });

  it("keeps the dashboard first and in place", () => {
    const projSessions = [...agents, term].map((s) => ({ ...s, worktreeId: null }));
    const l = moveTab("agent:a2", "g_main", "dashboard")(reconcile(null, PROJECT, projSessions));
    expect(ids(l, "g_main")).toEqual(["dashboard", "agent:a2", "agent:a1"]);
    for (const op of [closeTab("dashboard"), hideTab("dashboard"), moveTab("dashboard", "g_terminal")]) {
      expect(op(l)).toEqual(l);
    }
  });

  it("a preview replaces the previous one until it is pinned", () => {
    const f = (p: string) => fileTab(CHECKOUT, p, { preview: true });
    let l = addTab(f("b.ts"))(addTab(f("a.ts"))(base(agents)));
    expect(ids(l, "g_main").slice(2)).toEqual([f("b.ts").id]);
    l = addTab(f("c.ts"))(pinTab(f("b.ts").id)(l));
    expect(ids(l, "g_main").slice(2)).toEqual([f("b.ts").id, f("c.ts").id]);
  });

  it("does nothing when the target is gone", () => {
    const l = base();
    for (const op of [
      moveTab("agent:a1", "nope"),
      moveTab("nope", "g_main"),
      splitGroup("nope", "left", agentTab("a1"), "g_x"),
      unhideTab("nope"),
      replaceTab("nope", agentTab("a1")),
      setSplitSizes("nope", [0.5, 0.5]),
      evenSplit("nope"),
    ]) {
      expect(op(l)).toEqual(l);
    }
  });

  it("sets and evens split sizes", () => {
    const l = setSplitSizes("split-g_terminal", [3, 1])(base());
    expect(l.root).toMatchObject({ sizes: [0.75, 0.25] });
    expect(evenSplit("split-g_terminal")(l).root).toMatchObject({ sizes: [0.5, 0.5] });
  });

  it("falls back to the visible tab before a hidden active one", () => {
    const l = hideTab("agent:a2")(base());
    expect(resolveActiveTab(l, firstContentGroupId(l), "agent:a2")?.id).toBe("agent:a1");
    expect(resolveActiveTab(l, firstContentGroupId(l), undefined)?.id).toBe("agent:a1");
  });
});

describe("page tabs", () => {
  it("a page preview and a file preview never replace each other, and a saved address drops query and fragment", () => {
    const file = fileTab(CHECKOUT, "a.ts", { preview: true });
    const first = browserTab(CHECKOUT, { url: "http://localhost:3000/a?token=1#x", preview: true });
    const second = browserTab(CHECKOUT, { preview: true });
    let l = addTab(file, { groupId: "g_main" })(base());
    l = addTab(first, { groupId: "g_main" })(l);
    expect(ids(l, "g_main")).toContain(file.id);
    l = addTab(second, { groupId: "g_main" })(l);
    expect(ids(l, "g_main")).toContain(file.id);
    expect(ids(l, "g_main")).toContain(second.id);
    expect(l.tabs[first.id]).toBeUndefined();
    expect(first.url).toBe("http://localhost:3000/a");
    expect(parseBaseLayout(JSON.parse(JSON.stringify(l))).layout!.tabs[second.id]).toEqual(second);
  });
});

describe("contentPlacement", () => {
  const [main] = groupOrder(base(agents));
  const right = (l: BaseLayoutV1, of: string, id: string) => splitGroup(of, "right", agentTab("a2"), id)(l);

  it("splits right of the only split, also with a terminal docked under it", () => {
    expect(contentPlacement(base(agents), main!)).toEqual({ groupId: main, split: true });
    const docked = base();
    expect(contentPlacement(docked, terminalGroupId(docked)!)).toEqual({ groupId: main, split: true });
  });

  it("uses the rightmost of several splits, by the tree and not the tab order", () => {
    const two = right(base(), main!, "g_right");
    expect(contentPlacement(two, main!)).toEqual({ groupId: "g_right", split: false });
    // A column in the right half: its upper split is the rightmost.
    const nested = splitGroup("g_right", "bottom", fileTab(CHECKOUT, "a"), "g_low")(two);
    // It holds a file, so rule 1 takes it.
    expect(contentPlacement(nested, main!)).toEqual({ groupId: "g_low", split: false });
    const agentsOnly = splitGroup("g_right", "bottom", agentTab("a1"), "g_low")(
      addTab(agentTab("a3"), { groupId: "g_right" })(two),
    );
    expect(contentPlacement(agentsOnly, main!)).toEqual({ groupId: "g_right", split: false });
  });

  it("prefers a split that already holds content: the focused one, else the rightmost", () => {
    let l = right(base(agents), main!, "g_right");
    l = addTab(fileTab(CHECKOUT, "a"), { groupId: main })(l);
    expect(contentPlacement(l, "g_right")).toEqual({ groupId: main, split: false });
    l = addTab(diffTab(CHECKOUT, "b"), { groupId: "g_right" })(l);
    expect(contentPlacement(l, main!)).toEqual({ groupId: main, split: false });
    expect(contentPlacement(l, "gone")).toEqual({ groupId: "g_right", split: false });
  });
});

describe("folder drafts", () => {
  const FOLDER: BaseRef = { kind: "worktree", id: "w1", dir: "web" };
  const draft = (dir: string) =>
    session("d1", { state: "drafting", dir: "", draftConfig: { entryPoint: "tab", dir } });

  it("lands in its folder, before and right after it starts", () => {
    expect(reconcile(null, FOLDER, [draft("web")]).tabs["agent:d1"]).toBeDefined();
    expect(reconcile(null, WT, [draft("web")]).tabs["agent:d1"]).toBeUndefined();
    const started = { ...draft("web"), state: "not_started" } as Session;
    expect(reconcile(null, FOLDER, [started]).tabs["agent:d1"]).toBeDefined();
  });

  it("stays where its tab is while the folder is edited, and leaves once started elsewhere", () => {
    const shown = reconcile(null, FOLDER, [draft("web")]);
    expect(reconcile(shown, FOLDER, [draft("we")]).tabs["agent:d1"]).toBeDefined();
    expect(reconcile(null, FOLDER, [draft("we")], [], new Set(["agent:d1"])).tabs["agent:d1"]).toBeDefined();
    const started = { ...draft("we"), state: "not_started" } as Session;
    expect(reconcile(shown, FOLDER, [started]).tabs["agent:d1"]).toBeUndefined();
    expect(keepsDraft(draft("we"), { kind: "worktree", id: "w2", dir: "web" })).toBe(false);
  });
});
