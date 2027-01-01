import { describe, expect, it } from "vitest";
import type { Project, Session, Worktree } from "@/api/types";
import { layoutBranch } from "../layout/branchLayout";
import { buildMapScene } from "../model/scope";
import type { MapLayout } from "../model/types";
import { casing, lineD, relations, routeArrows, type ArrowLink } from "./arrows";

const now = "2026-01-01T00:00:00.000Z";
const projects = [{ id: "p1", name: "orbit", path: "/p", prefix: "p", isGit: true, defaultBranch: "main", createdAt: now, hidden: false, lspEnabled: true }] as Project[];
const worktrees = ["a", "b", "c", "d"].map(
  (id) => ({ id, projectId: "p1", branch: `feat/${id}`, baseBranch: "main", createdAt: now, pinnedAt: null, hiddenAt: null, lspEnabled: true }) as Worktree,
);
const session = (id: string, worktreeId: string | null, extra: Partial<Session> = {}) =>
  ({ id, name: `Agent ${id}`, worktreeId, projectId: "p1", dir: "", cli: "claude", type: "agent", state: "idle", createdAt: now, ...extra }) as Session;

/** Agents on main, in folders and on four branches, with leads across all of them. */
const team: Session[] = [
  session("boss", null),
  session("docs1", null, { dir: "docs", parentSessionId: "boss" }),
  session("docs2", null, { dir: "docs" }),
  session("a1", "a", { parentSessionId: "boss" }),
  session("a2", "a", { parentSessionId: "a1" }),
  session("a3", "a", { parentSessionId: "a1" }),
  session("b1", "b", { parentSessionId: "boss" }),
  session("b2", "b", { dir: "packages/sync", parentSessionId: "a1" }),
  session("c1", "c", { parentSessionId: "docs1" }),
  session("d1", "d", { parentSessionId: "c1" }),
];
/** A branch wider than a phone's window. */
const crowd = [2, 3, 4, 5, 6].map((n) => session(`d${n}`, "d", { parentSessionId: n % 2 ? "boss" : "d1", name: `Agent number ${n} with a long name` }));

function draw(sessions: Session[], narrow = false) {
  const scene = buildMapScene({
    scope: { key: "project:p1", kind: "project", id: "p1", focus: null },
    projects,
    worktrees,
    sessions,
    sessionStates: {},
    gitByProject: {},
    spaces: [],
    vibes: [],
    showMerged: true,
  });
  const layout = layoutBranch(scene.lines[0]!, scene.groups, { narrow, viewport: { w: 1600, h: 900 } });
  const rel = relations(scene.allAgents, { sessions, projects, worktrees, vibes: [] });
  return { layout, ...routeArrows(layout, rel, { narrow }) };
}

/** Whether a stretch of the line runs through the inside of a box. */
function crosses(link: ArrowLink, box: { x: number; y: number; w: number; h: number }): boolean {
  return link.pts.slice(1).some((q, i) => {
    const p = link.pts[i]!;
    return (
      Math.max(p[0], q[0]) > box.x + 0.5 &&
      Math.min(p[0], q[0]) < box.x + box.w - 0.5 &&
      Math.max(p[1], q[1]) > box.y + 0.5 &&
      Math.min(p[1], q[1]) < box.y + box.h - 0.5
    );
  });
}

const tileOf = (layout: MapLayout, id: string) => {
  const n = layout.nodes[id]!;
  return { x: n.x - n.w / 2, y: n.y - n.h / 2, w: n.w, h: n.h };
};
const onEdge = (layout: MapLayout, id: string, [x, y]: [number, number]) => {
  const b = tileOf(layout, id);
  return x >= b.x - 0.5 && x <= b.x + b.w + 0.5 && y >= b.y - 0.5 && y <= b.y + b.h + 0.5;
};

describe("reporting arrows stay clear", () => {
  it.each([false, true])("never cross an unrelated tile, folder header or branch name (narrow: %s)", (narrow) => {
    const { layout, links } = draw([...team, ...crowd], narrow);
    expect(links).toHaveLength(13);
    // Branch and main names (r 8), and the names on folder boxes (r 60).
    const names = layout.obstacles.filter((o) => (o.kind === "zoomedName" || o.kind === "folderName") && o.w > 40);
    expect(layout.folds.length).toBeGreaterThan(0);
    expect(names.length).toBeGreaterThan(4);
    for (const link of links) {
      for (const id of Object.keys(layout.nodes)) {
        if (id !== link.childId && id !== link.lead.id) expect([link.childId, id, crosses(link, tileOf(layout, id))]).toEqual([link.childId, id, false]);
      }
      for (const name of names) expect([link.childId, name, crosses(link, name)]).toEqual([link.childId, name, false]);
      // Other agents' own names (r 22), which stand centred under their tiles.
      for (const [id, node] of Object.entries(layout.nodes)) {
        if (id === link.childId || id === link.lead.id) continue;
        for (const o of layout.obstacles.filter((o) => o.kind === "agentName" && Math.abs(o.x + o.w / 2 - node.x) < 1 && Math.abs(o.y - node.y - 22) < 1))
          expect([link.childId, id, "name", crosses(link, o)]).toEqual([link.childId, id, "name", false]);
      }
    }
  });

  it("does not route again for a rename, and still hands out the new name", () => {
    const { layout } = draw(team);
    const rel = relations(buildMapScene({ scope: { key: "project:p1", kind: "project", id: "p1", focus: null }, projects, worktrees, sessions: team, sessionStates: {}, gitByProject: {}, spaces: [], vibes: [], showMerged: true }).allAgents, { sessions: team, projects, worktrees, vibes: [] });
    const first = routeArrows(layout, rel, { narrow: false });
    const renamed = routeArrows(layout, rel.map((r) => ({ ...r, childName: `New ${r.childId}` })), { narrow: false });
    expect(renamed.links[0]!.pts).toBe(first.links[0]!.pts);
    expect(renamed.links[0]!.childName).toBe(`New ${renamed.links[0]!.childId}`);
    expect(first.box).toBe(layout.box);
  });

  it("runs from the lead to the subagent", () => {
    const { layout, links } = draw(team);
    for (const link of links) {
      expect(onEdge(layout, link.childId, link.pts.at(-1)!)).toBe(true);
      // A line that shares a trunk starts at the lead all the same.
      expect(onEdge(layout, link.lead.id!, link.pts[0]!)).toBe(true);
    }
    const trunk = links.filter((l) => l.lead.id === "a1" && l.lead.same);
    expect(trunk).toHaveLength(2);
    expect(trunk.filter((l) => l.fork)).toHaveLength(1);
    for (const link of links) {
      expect(lineD(link.pts)).toMatch(/^M/);
      expect(casing(link)).toMatch(/^M/);
    }
  });

  it("starts from a named sign when the lead is not on the map, one per lead", () => {
    const { layout, links, signs, box } = draw([
      session("gone", null, { archivedAt: now }),
      session("x", "a", { parentSessionId: "old" }),
      session("y", "a", { parentSessionId: "gone" }),
      session("old", null, { supersededBy: "gone" }),
    ]);
    expect(signs.map((s) => s.text)).toEqual(["Lead: Agent gone (archived)"]);
    const sign = signs[0]!;
    expect([sign.leadId, sign.childIds]).toEqual([null, ["x", "y"]]);
    expect(box.x0).toBeLessThanOrEqual(sign.x);
    for (const link of links) {
      const [x, y] = link.pts[0]!;
      expect(x >= sign.x - 0.5 && x <= sign.x + sign.w + 0.5 && y >= sign.y - 0.5 && y <= sign.y + sign.h + 0.5).toBe(true);
      expect(onEdge(layout, link.childId, link.pts.at(-1)!)).toBe(true);
    }
  });

  it("goes around another agent's name rather than through it", () => {
    const name = { x: -400, y: 90, w: 800, h: 21, kind: "agentName" as const };
    const layout = {
      vertical: false,
      poses: {},
      folds: [],
      obstacles: [name],
      nodes: { lead: { x: 0, y: 0, w: 38, h: 38 }, kid: { x: 0, y: 200, w: 38, h: 38 } },
      box: { x0: -500, y0: -40, x1: 500, y1: 240 },
    } as unknown as MapLayout;
    const lead = { id: "lead", name: "L", where: "here", same: true };
    const { links } = routeArrows(layout, [{ childId: "kid", childName: "K", lead, onMap: true }], { narrow: false });
    expect(crosses(links[0]!, name)).toBe(false);
  });
});
