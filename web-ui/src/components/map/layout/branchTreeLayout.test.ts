import { nameLines } from "./geometry";
import { describe, expect, it } from "vitest";
import type { Session } from "@/api/types";
import type { MapAgent, MapLine, MapPlace, MapScene, Rect } from "../model/types";
import { createLayoutMemory, layoutBranch, layoutPlace } from "./index";

const now = "2026-01-01T00:00:00.000Z";

function makeAgent(id: string, placeId: string, dir = ""): MapAgent {
  const session: Session = {
    id,
    worktreeId: placeId.startsWith("main:") ? null : placeId,
    projectId: "p1",
    dir,
    cli: "claude",
    modeId: "m1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: id,
    createdAt: now,
    lastTurnEndedAt: null,
    lastViewedAt: null,
  };
  return {
    id,
    name: id,
    session,
    placeId,
    dir,
    parentId: null,
    status: "idle",
    needsYou: false,
    liveState: "idle",
  };
}

function makePlace(id: string, overrides: Partial<MapPlace> = {}): MapPlace {
  return {
    id,
    kind: "worktree",
    name: id,
    projectId: "p1",
    baseId: null,
    ahead: 1,
    behind: 0,
    pr: null,
    finished: null,
    terminals: 0,
    drafts: 0,
    ...overrides,
  };
}

const mainPlace: MapPlace = makePlace("main:p1", { kind: "main", name: "main" });

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

describe("branchTreeLayout", () => {
  it("stays compact when more branches are equally far behind than the lanes hold", () => {
    const ids = Array.from({ length: 9 }, (_, i) => `wt-${i}`);
    const line: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [mainPlace, ...ids.map((id) => makePlace(id))],
      agents: ids.map((id) => makeAgent(`a-${id}`, id)),
    };

    const { box } = layoutBranch(line, [], { narrow: false, viewport: { w: 1200, h: 800 } });
    expect(box.x1 - box.x0).toBeLessThan(1000);
  });

  it("places newest branch at x=0 and never overlaps branches", () => {
    const line: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [
        mainPlace,
        makePlace("wt-new", { behind: 0, ahead: 2 }),
        makePlace("wt-mid", { behind: 0, ahead: 1 }),
        makePlace("wt-old", { behind: 4, ahead: 3 }),
      ],
      agents: [
        makeAgent("a-new", "wt-new"),
        makeAgent("a-mid", "wt-mid"),
        makeAgent("a-old", "wt-old"),
      ],
    };

    const layout = layoutBranch(line, [], { narrow: false, viewport: { w: 1200, h: 800 } });
    expect(layout.vertical).toBe(false);

    const newTrack = layout.tracks.find((t) => t.placeId === "wt-new")!;
    expect(newTrack.x).toBe(0);

    const wtBounds = ["wt-new", "wt-mid", "wt-old"].map((id) => layout.bounds[id]!);
    for (let i = 0; i < wtBounds.length; i++) {
      for (let j = i + 1; j < wtBounds.length; j++) {
        expect(rectsOverlap(wtBounds[i]!, wtBounds[j]!)).toBe(false);
      }
    }
  });

  it("draws a 3-deep stack with each child leaving its base, and draws a base cycle", () => {
    const line: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [
        mainPlace,
        makePlace("wt-1", { behind: 0, ahead: 2 }),
        makePlace("wt-2", { baseId: "wt-1", behind: 0, ahead: 1 }),
        makePlace("wt-3", { baseId: "wt-2", behind: 0, ahead: 1 }),
        makePlace("wt-cyc-a", { baseId: "wt-cyc-b", behind: 2, ahead: 1 }),
        makePlace("wt-cyc-b", { baseId: "wt-cyc-a", behind: 2, ahead: 1 }),
      ],
      agents: [
        makeAgent("a1", "wt-1"),
        makeAgent("a2", "wt-2"),
        makeAgent("a3", "wt-3"),
        makeAgent("ca", "wt-cyc-a"),
        makeAgent("cb", "wt-cyc-b"),
      ],
    };

    const layout = layoutBranch(line, [], { narrow: false, viewport: { w: 1400, h: 900 } });
    const t1 = layout.tracks.find((t) => t.placeId === "wt-1")!;
    const t2 = layout.tracks.find((t) => t.placeId === "wt-2")!;
    const t3 = layout.tracks.find((t) => t.placeId === "wt-3")!;
    expect(t1).toBeTruthy();
    expect(t2).toBeTruthy();
    expect(t3).toBeTruthy();

    // Child leaves its base's horizontal row (y = t1.y + t1.h) and is to the right of t1.x.
    expect(t2.y).toBe(t1.y + t1.h);
    expect(t2.x).toBeGreaterThan(t1.x);
    expect(t3.y).toBe(t2.y + t2.h);
    expect(t3.x).toBeGreaterThan(t2.x);

    // Cycle nodes are still drawn.
    expect(layout.tracks.find((t) => t.placeId === "wt-cyc-a")).toBeTruthy();
    expect(layout.tracks.find((t) => t.placeId === "wt-cyc-b")).toBeTruthy();
    expect(layout.nodes["a3"]).toBeTruthy();
    expect(layout.nodes["ca"]).toBeTruthy();
    expect(layout.nodes["cb"]).toBeTruthy();
  });

  it("adding a branch does not move main agents", () => {
    const memory = createLayoutMemory();
    const directAgent = makeAgent("a-direct", "main:p1");
    const baseLine: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [mainPlace, makePlace("wt-1", { behind: 0 })],
      agents: [directAgent, makeAgent("a1", "wt-1")],
    };

    const before = layoutBranch(baseLine, [], { narrow: false, viewport: { w: 1200, h: 800 }, memory });
    const afterLine: MapLine = {
      ...baseLine,
      places: [...baseLine.places, makePlace("wt-2", { behind: 3 })],
      agents: [...baseLine.agents, makeAgent("a2", "wt-2")],
    };
    const after = layoutBranch(afterLine, [], { narrow: false, viewport: { w: 1200, h: 800 }, memory });

    expect(after.nodes["a-direct"]).toEqual(before.nodes["a-direct"]);
  });

  it("uses vertical layout when narrow is true", () => {
    const line: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [
        mainPlace,
        makePlace("wt-1", { behind: 0 }),
        makePlace("wt-2", { baseId: "wt-1", behind: 0 }),
      ],
      agents: [makeAgent("a-direct", "main:p1"), makeAgent("a1", "wt-1"), makeAgent("a2", "wt-2")],
    };

    const layout = layoutBranch(line, [], { narrow: true, viewport: { w: 390, h: 844 } });
    expect(layout.vertical).toBe(true);
    expect(layout.mains[0]!.d).toMatch(/^M\d+ [\d.-]+V[\d.-]+$/);
    expect(layout.nodes["a2"]!.y).toBeGreaterThan(layout.nodes["a1"]!.y);
  });

  it("narrow: three branches with equal behind and long names do not overlap label obstacles", () => {
    const line: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [
        mainPlace,
        makePlace("wt-1", { behind: 0 }),
        makePlace("wt-2", { behind: 0 }),
        makePlace("wt-3", { behind: 0 }),
      ],
      agents: [
        { ...makeAgent("a1", "wt-1"), name: "Image rendering demo with a very long two-line name", needsYou: true },
        { ...makeAgent("a2", "wt-2"), name: "docs/guide documentation updates and extra words", needsYou: false },
        { ...makeAgent("a3", "wt-3"), name: "Another long agent name spanning two lines here", needsYou: false },
      ],
    };

    const layout = layoutBranch(line, [], { narrow: true, viewport: { w: 390, h: 844 } });
    const rectsOverlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
      a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

    const labelObs = layout.obstacles.filter((o) => o.kind === "zoomedName");
    const nameObs = layout.obstacles.filter((o) => o.kind === "agentName");
    expect(labelObs.length).toBeGreaterThanOrEqual(3);
    expect(nameObs.length).toBeGreaterThanOrEqual(3);
    for (const n of nameObs) {
      for (const l of labelObs) {
        expect(rectsOverlap(n, l)).toBe(false);
      }
    }
  });

  it("counts a phone name's lines word by word", () => {
    expect(nameLines("Fix pasted lists", 74)).toBe(3);
    expect(nameLines("Share links", 74)).toBe(2);
    expect(nameLines("Fix pasted lists", 116)).toBe(2);
  });

  it("narrow: the commit gap stands below a three-line name", () => {
    const line: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [mainPlace, makePlace("wt-1", { behind: 0 }), makePlace("wt-2", { behind: 1 })],
      agents: [{ ...makeAgent("a1", "wt-1"), name: "Fix pasted lists", needsYou: false }, makeAgent("a2", "wt-2")],
    };
    const layout = layoutBranch(line, [], { narrow: true, viewport: { w: 390, h: 844 } });
    const name = layout.obstacles.find((o) => o.kind === "agentName" && Math.abs(o.y - layout.nodes["a1"]!.y - 22) < 1)!;
    expect(name.h).toBe(81);
    expect(layout.gaps[0]!.y - 8).toBeGreaterThanOrEqual(name.y + name.h);
  });

  it("layout memory keeps max keyed per projectId so visiting another project does not alter layout", () => {
    const memory = createLayoutMemory();
    const lineA: MapLine = {
      projectId: "proj-a",
      mainPlaceId: "main:proj-a",
      noGit: false,
      places: [
        makePlace("main:proj-a", { kind: "main", name: "main", projectId: "proj-a" }),
        makePlace("wt-a1", { projectId: "proj-a", behind: 0 }),
        makePlace("wt-a2", { projectId: "proj-a", behind: 0 }),
        makePlace("wt-a3", { projectId: "proj-a", behind: 1 }),
      ],
      agents: [makeAgent("a1", "wt-a1"), makeAgent("a2", "wt-a2"), makeAgent("a3", "wt-a3")],
    };
    const lineB: MapLine = {
      projectId: "proj-b",
      mainPlaceId: "main:proj-b",
      noGit: false,
      places: [
        makePlace("main:proj-b", { kind: "main", name: "main", projectId: "proj-b" }),
        makePlace("wt-b1", { projectId: "proj-b", behind: 0 }),
      ],
      agents: [makeAgent("b1", "wt-b1")],
    };

    const firstA = layoutBranch(lineA, [], { narrow: false, viewport: { w: 1200, h: 800 }, memory });
    layoutBranch(lineB, [], { narrow: false, viewport: { w: 1200, h: 800 }, memory });
    const secondA = layoutBranch(lineA, [], { narrow: false, viewport: { w: 1200, h: 800 }, memory });

    expect(memory.max["proj-a"]).toBeDefined();
    expect(memory.max["proj-b"]).toBeDefined();
    expect(secondA.box).toEqual(firstA.box);
    expect(secondA.mains[0]!.d).toEqual(firstA.mains[0]!.d);
  });

  it("space layout: two projects do not overlap vertically", () => {
    const line1: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [makePlace("main:p1", { kind: "main", name: "main" }), makePlace("wt-1", { projectId: "p1" })],
      agents: [makeAgent("a1", "wt-1")],
    };
    const line2: MapLine = {
      projectId: "p2",
      mainPlaceId: "main:p2",
      noGit: false,
      places: [makePlace("main:p2", { kind: "main", projectId: "p2", name: "main" }), makePlace("wt-2", { projectId: "p2" })],
      agents: [makeAgent("a2", "wt-2")],
    };
    const scene: MapScene = {
      lines: [line1, line2],
      groups: [],
      allAgents: [...line1.agents, ...line2.agents],
      finishedCount: 0,
    };

    const layout = layoutPlace(
      scene,
      { key: "space:sp1", kind: "space", id: "sp1", focus: null },
      { narrow: false, viewport: { w: 1200, h: 900 } },
      { p1: "Proj 1", p2: "Proj 2" },
    );

    expect(layout.lineHeaders).toHaveLength(2);
    expect(layout.mains).toHaveLength(2);
    const b1 = layout.bounds["wt-1"]!;
    const b2 = layout.bounds["wt-2"]!;
    expect(b2.y0).toBeGreaterThan(b1.y1);
    expect(layout.lineHeaders![1]!.y).toBeGreaterThan(b1.y1);
  });

  it("vibe layout: lays out chats on the Vibe line and led project agents below", () => {
    const chat1 = makeAgent("c1", "vibe:v1");
    const chat2 = makeAgent("c2", "vibe:v1");
    const ledAgent = { ...makeAgent("p-ag", "wt-1"), parentId: "c1" };
    const scene: MapScene = {
      lines: [
        {
          projectId: "",
          mainPlaceId: "vibe:v1",
          noGit: true,
          places: [makePlace("vibe:v1", { kind: "vibe", name: "Research", projectId: "" })],
          agents: [chat1, chat2],
        },
      ],
      groups: [
        {
          ...makePlace("x:p1", { kind: "project", name: "Proj 1", projectId: "p1" }),
          agents: [ledAgent],
        },
      ],
      allAgents: [chat1, chat2, ledAgent],
      finishedCount: 0,
    };

    const layout = layoutPlace(
      scene,
      { key: "vibe:v1", kind: "vibe", id: "v1", focus: null },
      { narrow: false, viewport: { w: 1200, h: 800 } },
    );

    expect(layout.vibeHead?.name).toBe("Research");
    expect(layout.mains).toHaveLength(1);
    expect(layout.nodes["c1"]!.y).toBe(0);
    expect(layout.nodes["c2"]!.y).toBe(0);
    expect(layout.nodes["c2"]!.x).toBeGreaterThan(layout.nodes["c1"]!.x);
    expect(layout.groups).toHaveLength(1);
    expect(layout.nodes["p-ag"]!.y).toBeGreaterThan(layout.nodes["c1"]!.y);
  });
});

describe("the first gap label on a phone", () => {
  const draw = (needsYou: boolean) => {
    const waiting = makeAgent("boss", "main:p1");
    waiting.needsYou = needsYou;
    waiting.session = { ...waiting.session, lastLine: "Waiting for you to approve the release notes before it tags" };
    const line: MapLine = {
      projectId: "p1",
      mainPlaceId: "main:p1",
      noGit: false,
      places: [mainPlace, makePlace("w", { behind: 1 })],
      agents: [waiting, makeAgent("a", "w")],
    };
    const layout = layoutBranch(line, [], { narrow: true, viewport: { w: 390, h: 844 } });
    return { room: layout.gaps[0]!.m - layout.nodes["boss"]!.y, layout };
  };

  it("starts below what a waiting agent above it says", () => {
    // Tile centre to the end of a one-line name and two lines of waiting text (64), and the label's reach (25).
    expect(draw(true).room).toBeGreaterThanOrEqual(89);
    expect(draw(false).room).toBe(76);
  });
});
