import { describe, expect, it } from "vitest";
import type { Session, SpaceMember } from "@/api/types";
import {
  addTab,
  agentTab,
  artifactTab,
  browserPlacement,
  browserTab,
  closeTab,
  contentPlacement,
  deviceTab,
  evenSplit,
  fileTab,
  groupOfTab,
  groupOrder,
  hiddenTabs,
  hideTab,
  moveTab,
  newTabPage,
  normalize,
  parseBaseLayout,
  reconcile,
  replaceTab,
  setSplitSizes,
  splitArea,
  splitGroup,
  takeOut,
  terminalGroupId,
  terminalTab,
  visibleTabs,
  type BaseLayoutV1,
  type BaseRef,
  type LayoutOp,
  type TabGroup,
} from "./baseLayout";
import { AREA_GROUP, compose, DASHBOARD_VIEW, defaultAgentTabId, selectedViewId, viewOfTab } from "./baseViews";
import { addDevices } from "./devices/group";
import type { LayoutNode } from "./tiling";

const WT: BaseRef = { kind: "worktree", id: "w1", dir: "" };
const PROJECT: BaseRef = { kind: "project", id: "p1", dir: "" };
const FOLDER: BaseRef = { kind: "project", id: "p1", dir: "web" };
const CHECKOUT = { kind: "worktree", id: "w1" } as const;

const session = (id: string, over: Partial<Session> = {}): Session =>
  ({ id, type: "agent", state: "idle", projectId: "p1", worktreeId: "w1", supersededBy: null, ...over }) as Session;
const agents = ["a1", "a2", "a3"].map((id, sortOrder) => session(id, { sortOrder }));
const term = session("t1", { type: "terminal" });
const all = [...agents, term];
const file = (p: string) => fileTab(CHECKOUT, p);
const F = file("x.ts").id;

const withViews = (l: BaseLayoutV1 | null, sessions = all, base = WT) => reconcile(l, base, sessions, [], undefined, { views: true });
const run = (l: BaseLayoutV1, ...ops: LayoutOp[]) => ops.reduce((acc, op) => op(acc), l);

/** A tree as text: `row(...)` / `col(...)` of `[tab ids]`, the area as `AREA`; hidden tabs in parentheses. */
function draw(l: BaseLayoutV1, root: LayoutNode | null, groups: Record<string, TabGroup>): string {
  const node = (n: LayoutNode): string => {
    if (n.type === "split") return `${n.axis === "row" ? "row" : "col"}(${n.children.map(node).join(" ")})`;
    const names = groups[n.tileId]!.tabs.map((id) => {
      const tab = l.tabs[id]!;
      const name = id.split(":").pop()!;
      return "hidden" in tab && tab.hidden ? `(${name})` : name;
    });
    return `${n.tileId === AREA_GROUP ? "AREA" : ""}[${names.join(" ")}]`;
  };
  return root ? node(root) : "";
}
const shared = (l: BaseLayoutV1) => draw(l, l.root, l.groups);
const views = (l: BaseLayoutV1) => Object.fromEntries(Object.entries(l.views!).map(([id, v]) => [id, draw(l, v.root, v.groups)]));
const drawn = (l: BaseLayoutV1, selected: string | null) => {
  const c = compose(l, selected);
  return draw(c, c.root, c.groups);
};

/** A layout as today's app saves it. */
const flat = (...ops: LayoutOp[]) => run(reconcile(null, WT, all), ...ops);
/** a1 and a2 side by side in one view, a3 alone; x.ts right of the area, t1 below. */
const paired = () =>
  run(
    withViews(null),
    splitGroup("g_v_a1", "right", agentTab("a2"), "g_two"),
    addTab(file("x.ts")),
    addTab(terminalTab("t1")),
  );

describe("migration", () => {
  it("gives agents that were only tabs a view each, and an unseen shell stays hidden", () => {
    const l = withViews(flat());
    expect(shared(l)).toBe("AREA[(t1)]");
    expect(views(l)).toEqual({ "v:a1": "[a1]", "v:a2": "[a2]", "v:a3": "[a3]" });
    expect([shared(withViews(null)), views(withViews(null))]).toEqual([shared(l), views(l)]);
  });

  it("keeps agents in splits together, each group's active one; files and terminals stay around the area", () => {
    const old = flat(
      splitGroup("g_main", "right", agentTab("a2"), "g_two"),
      splitGroup("g_two", "right", file("x.ts"), "g_files"),
      addTab(terminalTab("t1")),
    );
    old.groups.g_main!.lastActive = "agent:a3";
    const l = withViews(old);
    expect(shared(l)).toBe("col(row(AREA[] [x.ts]) [t1])");
    expect(views(l)).toEqual({ "v:a3": "row([a3] [a2])", "v:a1": "[a1]" });
    expect(l.root).toMatchObject({ sizes: [0.7, 0.3] });
    expect(terminalGroupId(l)).toBe("g_terminal");
  });

  it("splits a group of agents and files in two, the files right of the area", () => {
    const l = withViews(flat(addTab(file("x.ts"))));
    expect(shared(l)).toBe("row(AREA[] [(t1) x.ts])");
    expect(groupOrder(l)).toEqual([AREA_GROUP, "g_s_g_main"]);
    expect(views(l)["v:a1"]).toBe("[a1]");
  });

  it("puts a later mixed group's files where the group was", () => {
    const old = flat(
      splitGroup("g_main", "right", agentTab("a2"), "g_two"),
      splitGroup("g_two", "bottom", file("y.ts"), "g_low"),
      addTab(file("x.ts"), { groupId: "g_two" }),
    );
    const l = withViews(old);
    expect(shared(l)).toBe("row(AREA[(t1)] col([x.ts] [y.ts]))");
    expect(views(l)["v:a1"]).toBe("row([a1] [a2])");
  });

  it("reads the hidden flag: a hidden agent is not in the kept view, and is not hidden afterwards", () => {
    const old = flat(splitGroup("g_main", "right", agentTab("a3"), "g_two"), hideTab("agent:a1"));
    const l = withViews(old);
    expect(views(l)).toEqual({ "v:a2": "row([a2] [a3])", "v:a1": "[a1]" });
    expect(l.tabs["agent:a1"]).toEqual(agentTab("a1"));
  });

  it("keeps a layout with no agent, and one where an agent sits with the terminals", () => {
    const none = run(reconcile(null, WT, [term]), addTab(file("x.ts")), addTab(terminalTab("t1")));
    expect(shared(withViews(none, [term]))).toBe("col(row(AREA[] [x.ts]) [t1])");
    const docked = flat(addTab(terminalTab("t1")), moveTab("agent:a2", "g_terminal"));
    const l = withViews(docked);
    expect(shared(l)).toBe("col(AREA[] [t1])");
    expect(l.groups[terminalGroupId(l)!]!.tabs).toEqual(["terminal:t1"]);
    expect(views(l)["v:a1"]).toBe("col([a1] [a2])");
  });

  it("moves the Dashboard of a project to its own view, and drops a folder's", () => {
    const direct = agents.map((s) => ({ ...s, worktreeId: null }));
    const project = withViews(reconcile(null, PROJECT, direct), direct, PROJECT);
    expect(views(project)[DASHBOARD_VIEW]).toBe("[dashboard]");
    expect(views(project)["v:a1"]).toBe("[a1]");
    const inFolder = direct.map((s) => ({ ...s, dir: "web" }));
    const folder = withViews(reconcile(null, FOLDER, inFolder), inFolder, FOLDER);
    expect(folder.tabs.dashboard).toBeUndefined();
    expect(Object.keys(folder.views!)).toEqual(["v:a1", "v:a2", "v:a3"]);
  });

  it("follows a reset of the active agent and does not change its input", () => {
    const old = flat(moveTab("agent:a2", "g_main"));
    old.groups.g_main!.lastActive = "agent:a2";
    const before = JSON.stringify(old);
    const l = withViews(old, [session("a1"), session("a2", { supersededBy: "a4" }), session("a4")]);
    expect(Object.keys(l.views!)).toEqual(["v:a4", "v:a1"]);
    expect(JSON.stringify(old)).toBe(before);
  });
});

describe("reconcile with views", () => {
  it("is stable, also through the daemon's sorted json", () => {
    const l = paired();
    expect(JSON.stringify(withViews(l))).toBe(JSON.stringify(l));
    const sort = (v: unknown): unknown =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sort(x)]))
        : Array.isArray(v)
          ? v.map(sort)
          : v;
    expect(withViews(parseBaseLayout(sort(l)).layout)).toEqual(l);
  });

  it("follows a reset inside a view, drops a gone agent and gives a new one its own view", () => {
    const next = withViews(paired(), [
      session("a1"),
      session("a2", { supersededBy: "a5" }),
      session("a5"),
      session("a6"),
      term,
    ]);
    expect(views(next)).toEqual({ "v:a1": "row([a1] [a5])", "v:a6": "[a6]" });
    expect(shared(next)).toBe(shared(paired()));
  });

  it("makes the files of a view shared when its last agent goes", () => {
    const l = run(withViews(null), addTab(file("x.ts")), moveTab(F, "g_v_a1"));
    expect(shared(l)).toBe("AREA[(t1)]");
    expect(views(l)["v:a1"]).toBe("[a1 x.ts]");
    expect(shared(withViews(l, all.slice(1)))).toBe("row(AREA[(t1)] [x.ts])");
  });

  it("repairs a layout that breaks the rules", () => {
    const l = paired();
    const broken = structuredClone(l);
    broken.views!["v:a3"]!.groups.g_v_a3!.tabs.push("terminal:t1", "agent:a1", "gone");
    broken.groups[AREA_GROUP]!.tabs.push(F);
    broken.groups.g_shared!.tabs = ["agent:a3"];
    expect(normalize(broken, false)).toEqual(l);
    // Ids used twice are told apart, each with its own tabs.
    const twice = structuredClone(l);
    twice.views!["v:a3"] = { root: { id: "leaf-g_two", type: "leaf", tileId: "g_two" }, groups: { g_two: { id: "g_two", tabs: ["agent:a3"] } } };
    expect(views(normalize(twice, false))).toEqual(views(l));
    expect(Object.keys(normalize(twice, false).views!["v:a3"]!.groups)).toEqual(["g_two_"]);
  });

  it("does nothing to space and Vibe layouts, nor without the option", () => {
    const members = [{ id: "m1", kind: "session", sessionId: "a1" }] as SpaceMember[];
    const sessions = [...all, session("v1", { vibeId: "vb" })];
    for (const base of [{ kind: "space", id: "s1", dir: "" }, { kind: "vibe", id: "vb", dir: "" }] as BaseRef[]) {
      const plain = reconcile(null, base, sessions, members);
      expect(reconcile(plain, base, sessions, members, undefined, { views: true })).toEqual(plain);
      expect(plain).not.toHaveProperty("views");
      expect(compose(plain, "agent:a1")).toBe(plain);
    }
    expect(reconcile(null, WT, all)).not.toHaveProperty("views");
  });
});

describe("compose", () => {
  it("puts the selected agent's view in the area and keeps every tab", () => {
    const l = paired();
    expect(drawn(l, "agent:a2")).toBe("col(row(row([a1] [a2]) [x.ts]) [t1])");
    expect(drawn(l, "agent:a3")).toBe("col(row([a3] [x.ts]) [t1])");
    const c = compose(l, "agent:a2");
    expect(c.area).toEqual(["g_v_a1", "g_two"]);
    expect(c.tabs).toBe(l.tabs);
    expect(c).not.toHaveProperty("views");
    expect(groupOfTab(c, "agent:a3")).toBeNull();
    expect(groupOfTab(l, "agent:a3")).toBe("g_v_a3");
  });

  it("falls back to the Dashboard, else the main agent, else the first view", () => {
    const l = withViews(null);
    const sessions = [agents[0]!, { ...agents[1]!, isMain: true }, agents[2]!];
    expect(defaultAgentTabId(l, sessions)).toBe("agent:a2");
    expect(defaultAgentTabId(l, agents)).toBe("agent:a1");
    expect(selectedViewId(l, "agent:gone", "agent:a2")).toBe("v:a2");
    expect(selectedViewId(l, null)).toBe("v:a1");
    const direct = agents.map((s) => ({ ...s, worktreeId: null }));
    expect(selectedViewId(withViews(null, direct, PROJECT), null, "agent:a2")).toBe(DASHBOARD_VIEW);
  });

  it("shows the area's hidden shells behind the first group, and the empty area without agents", () => {
    const c = compose(withViews(null), "agent:a2");
    expect(hiddenTabs(c, "g_v_a2").map((t) => t.id)).toEqual(["terminal:t1"]);
    const none = compose(run(withViews(null, [term]), addTab(file("x.ts"))), null);
    expect(none.area).toEqual([AREA_GROUP]);
    expect(groupOrder(none)).toEqual([AREA_GROUP, "g_shared"]);
  });
});

describe("ops with views", () => {
  const web = browserTab(CHECKOUT);

  it("addTab: new content is shared wherever it is aimed; an agent joins the view it is aimed at", () => {
    for (const tab of [file("n.ts"), web, artifactTab(CHECKOUT, "r"), deviceTab("d1"), newTabPage()]) {
      const l = addTab(tab, { groupId: "g_v_a1" })(withViews(null));
      expect(viewOfTab(l, tab.id)).toBeNull();
      expect(groupOfTab(l, tab.id)).toBe("g_shared");
      expect(groupOfTab(addTab(tab, { groupId: "g_two" })(paired()), tab.id)).toBe("g_shared");
    }
    const joined = addTab(agentTab("a9"), { groupId: "g_v_a3" })(paired());
    expect(views(joined)["v:a3"]).toBe("[a3 a9]");
    expect(views(addTab(agentTab("a9"), { groupId: "g_shared" })(paired()))["v:a9"]).toBe("[a9]");
    expect(shared(addTab(terminalTab("t1"), { groupId: "g_v_a1" })(withViews(null)))).toBe("col(AREA[] [t1])");
  });

  it("addTab: a preview replaces the shared preview, never a file in a view", () => {
    const preview = (p: string) => fileTab(CHECKOUT, p, { preview: true });
    const l = run(paired(), addTab(preview("p1")), moveTab(preview("p1").id, "g_v_a3"), addTab(preview("p2")), addTab(preview("p3")));
    expect(shared(l)).toBe("col(row(AREA[] [x.ts p3]) [t1])");
    expect(views(l)["v:a3"]).toBe("[a3 p1]");
  });

  it("moveTab: agents only into views, files anywhere, the rest only between shared groups", () => {
    const l = addTab(web)(paired());
    expect(views(moveTab("agent:a3", "g_two", "agent:a2")(l))).toEqual({ "v:a1": "row([a1] [a3 a2])" });
    expect(views(moveTab(F, "g_v_a3")(l))["v:a3"]).toBe("[a3 x.ts]");
    expect(run(l, moveTab(F, "g_v_a3"), moveTab(F, "g_shared")).views).toEqual(l.views);
    for (const op of [
      moveTab("agent:a3", "g_shared"),
      moveTab("agent:a3", AREA_GROUP),
      moveTab(web.id, "g_v_a3"),
      moveTab("terminal:t1", "g_v_a3"),
    ]) {
      expect(op(l)).toEqual(l);
    }
  });

  it("splitGroup: inside the view for its own tabs, beside the area for anything opened", () => {
    const l = paired();
    expect(views(splitGroup("g_two", "bottom", agentTab("a3"), "g_n")(l))["v:a1"]).toBe("row([a1] col([a2] [a3]))");
    expect(shared(splitGroup("g_two", "bottom", file("n.ts"), "g_n")(l))).toBe("col(row(col(AREA[] [n.ts]) [x.ts]) [t1])");
    expect(shared(splitGroup("g_v_a3", "left", file("x.ts"), "g_n")(l))).toBe("col(row([x.ts] AREA[]) [t1])");
    expect(shared(splitGroup("g_v_a3", "right", web, "g_n", { intoView: true })(l))).toContain("AREA[] [");
    const into = splitGroup("g_v_a3", "bottom", file("x.ts"), "g_n", { intoView: true })(l);
    expect(views(into)["v:a3"]).toBe("col([a3] [x.ts])");
    const own = run(l, moveTab(F, "g_v_a3"), splitGroup("g_v_a3", "right", file("x.ts"), "g_n"));
    expect(views(own)["v:a3"]).toBe("row([a3] [x.ts])");
    expect(splitGroup("g_shared", "right", agentTab("a3"), "g_n")(l)).toEqual(l);
  });

  it("replaceTab: a new-tab page becomes a file in place; an agent gets its own view", () => {
    const page = newTabPage();
    const l = addTab(page)(paired());
    expect(shared(replaceTab(page.id, file("n.ts"))(l))).toBe("col(row(AREA[] [x.ts n.ts]) [t1])");
    const agent = replaceTab(page.id, agentTab("a9"))(l);
    expect(agent.groups).toEqual(paired().groups);
    expect(views(agent)["v:a9"]).toBe("[a9]");
    expect(shared(replaceTab("agent:a3", web)(l))).toContain(web.id.split(":").pop()!);
  });

  it("splitArea: a shared split beside the whole area, not for agents", () => {
    const l = paired();
    const split = splitArea("left", file("x.ts"), "g_n");
    expect(shared(split(l))).toBe("col(row([x.ts] AREA[]) [t1])");
    expect(split(split(l))).toEqual(split(l));
    expect(splitArea("left", agentTab("a3"), "g_n")(l)).toEqual(l);
    expect(splitArea("left", file("x.ts"), "g_n")(flat())).toEqual(flat());
  });

  it("takeOut: the agent a view is named after leaves it, and a replay gives the same ids", () => {
    const out = takeOut("agent:a1");
    const l = out(paired());
    expect(views(l)).toEqual({ "v:a1": "[a2]", "v:a3": "[a3]", "v:a1_": "[a1]" });
    expect(out(paired())).toEqual(l);
    // Over a layout another window changed meanwhile.
    const other = addTab(file("other.ts"))(paired());
    expect(out(other).views).toEqual(l.views);
    expect(withViews(l)).toEqual(l);
    expect(views(takeOut("agent:a1")(l))["v:a1_"]).toBe("[a1]");
  });

  it("takeOut: an only agent leaves its files to everyone; a file becomes shared", () => {
    const l = run(withViews(null), addTab(file("x.ts")), moveTab(F, "g_v_a1"));
    for (const op of [takeOut("agent:a1"), takeOut(F)]) {
      expect(shared(op(l))).toBe("row(AREA[(t1)] [x.ts])");
      expect(views(op(l))["v:a1"]).toBe("[a1]");
    }
    expect(takeOut(F)(paired())).toEqual(paired());
  });

  it("does not hide an agent; closing and hiding shared tabs works as before", () => {
    const l = paired();
    expect(hideTab("agent:a2")(l)).toEqual(l);
    expect(shared(run(l, closeTab(F), hideTab("terminal:t1")))).toBe("AREA[(t1)]");
  });

  it("sizes splits of the shared tree and of a view", () => {
    const l = paired();
    const split = l.views!["v:a1"]!.root.id;
    const sized = setSplitSizes(split, [3, 1])(l);
    expect(sized.views!["v:a1"]!.root).toMatchObject({ sizes: [0.75, 0.25] });
    expect(sized.root).toEqual(l.root);
    expect(evenSplit(split)(sized)).toEqual(l);
    expect(evenSplit(l.root!.id)(l).root).toMatchObject({ sizes: [0.5, 0.5] });
  });

  it("device tab edits keep the views", () => {
    const l = addTab(deviceTab("d1"))(paired());
    const next = addDevices("device:d1", ["d2"], "device:+g")(l);
    expect(next.views).toEqual(l.views);
    expect(groupOfTab(next, "device:+g")).toBe("g_shared");
  });
});

describe("placement of new content", () => {
  it("counts only shared splits, and splits beside the area when there is none", () => {
    const alone = compose(withViews(null), "agent:a1");
    expect(contentPlacement(alone, "g_v_a1")).toEqual({ groupId: "g_v_a1", split: true });
    const l = run(paired(), moveTab(F, "g_v_a1"), addTab(newTabPage(), { groupId: "g_two" }));
    const c = compose(l, "agent:a1");
    expect(visibleTabs(c, "g_v_a1").map((t) => t.id)).toContain(F);
    for (const place of [contentPlacement, browserPlacement]) {
      expect(place(c, "g_v_a1")).toEqual({ groupId: "g_shared", split: false });
    }
  });
});

describe("a build without views", () => {
  /** Such a build keeps `views` as an unknown field and edits the rest. */
  const olderBuild = (stored: BaseLayoutV1, sessions: Session[], ...ops: LayoutOp[]): BaseLayoutV1 => {
    const plain = { ...stored };
    delete plain.views;
    return { ...run(reconcile(plain, WT, sessions), ...ops), ...(stored.views ? { views: stored.views } : {}) };
  };

  it("can open and edit the layout, and the views are back afterwards", () => {
    const l = run(paired(), addTab(file("own.ts")), moveTab(file("own.ts").id, "g_v_a3"));
    const old = olderBuild(l, all, addTab(file("new.ts")));
    expect(visibleTabs(old, AREA_GROUP).map((t) => t.id)).toContain("agent:a1");
    const back = withViews(parseBaseLayout(JSON.parse(JSON.stringify(old))).layout);
    expect(back.views).toEqual(l.views);
    expect(visibleTabs(back, "g_shared").map((t) => t.id)).toEqual([F, file("new.ts").id]);
    expect(back.groups[AREA_GROUP]!.tabs).toEqual([]);
  });

  it("puts the area back when that build closed it", () => {
    const old = olderBuild(paired(), all, ...agents.map((a) => moveTab(`agent:${a.id}`, "g_shared")));
    expect(groupOrder(old)).not.toContain(AREA_GROUP);
    expect(shared(withViews(old))).toBe(shared(paired()));
    expect(withViews(old).views).toEqual(paired().views);
  });

  it("follows an agent that was reset there to its place in the view", () => {
    const reset = [session("a1"), session("a2", { supersededBy: "a7" }), session("a7"), session("a3"), term];
    const old = olderBuild(paired(), reset);
    expect(old.tabs["agent:a2"]).toBeUndefined();
    expect(views(withViews(old, reset))).toEqual({ "v:a1": "row([a1] [a7])", "v:a3": "[a3]" });
  });
});

describe("parseBaseLayout with views", () => {
  it("keeps good views and drops broken ones", () => {
    const l = paired();
    const json = JSON.parse(JSON.stringify(l)) as { views: Record<string, unknown> };
    json.views.bad = { root: 1, groups: {} };
    expect(parseBaseLayout(json).layout).toEqual(l);
    expect(parseBaseLayout({ ...json, views: 3 }).layout).not.toHaveProperty("views");
  });
});
