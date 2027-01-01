import type {
  Fold,
  GroupBox,
  MapAgent,
  MapLayout,
  MapScene,
  Obstacle,
  Rect,
} from "../model/types";
import { FOLDER_BOTTOM, FOLDER_TOP, mainD, TILE, wide, type RawObstacle } from "./geometry";
import { putFold, seatsOf } from "./seats";
import type { BranchLayoutOptions } from "./branchLayout";

/**
 * Vibe layout: no git, so no main branches. The Vibe's chats sit on their own line,
 * and agents they lead in projects sit below in dashed group boxes.
 */
export function layoutVibe(scene: MapScene, opts: BranchLayoutOptions): MapLayout {
  const { narrow } = opts;
  const line = scene.lines[0];
  const vibePlace = line?.places[0];
  const ags = line?.agents ?? [];

  const nodes: MapLayout["nodes"] = {};
  const folds: Fold[] = [];
  const groups: GroupBox[] = [];
  const rawObstacles: RawObstacle[] = [];
  const poses: MapLayout["poses"] = {};
  const box: Rect = { x0: -60, y0: -70, x1: 60, y1: 80 };

  const grow = (x0: number, y0: number, x1: number, y1: number) => {
    box.x0 = Math.min(box.x0, x0);
    box.y0 = Math.min(box.y0, y0);
    box.x1 = Math.max(box.x1, x1);
    box.y1 = Math.max(box.y1, y1);
  };

  const stop = (a: MapAgent, x: number, y: number, isSide: boolean, nw: number, isChat = false) => {
    nodes[a.id] = { x, y, w: TILE, h: TILE, side: isSide };
    if (isSide) {
      rawObstacles.push({
        x0: x + 27,
        y0: y - 10,
        x1: x + 30 + Math.min(nw, wide(a.name)),
        y1: y + 30,
        kind: "zoomedName",
      });
    } else {
      const half = Math.min(nw, wide(a.name)) / 2;
      const h = isChat ? 80 : wide(a.name) > nw ? 56 : 40;
      rawObstacles.push({ x0: x - half, y0: y + 22, x1: x + half, y1: y + h, kind: "zoomedName" });
    }
  };

  const n = ags.length;
  const P = narrow ? 92 : 210;
  const GP = narrow ? 108 : 124;
  const hx = narrow ? 44 : 0;
  const len = narrow ? 70 + n * P : 130 + Math.max(0, n - 1) * P + 90;
  const mainA = 0;
  const mainB = narrow ? len - P + 30 : len;

  poses.main = narrow ? { x: hx, a: mainA, b: mainB } : { x: 0, y: 0, a: mainA, b: mainB };
  const vibeName = vibePlace?.name ?? "Vibe";
  rawObstacles.push(
    narrow
      ? { x0: hx + 42, y0: -12, x1: hx + 50 + wide(vibeName, 9), y1: 14, kind: "zoomedName" }
      : { x0: hx - wide(vibeName) / 2, y0: 36, x1: hx + wide(vibeName) / 2, y1: 58, kind: "zoomedName" },
  );

  ags.forEach((a, i) => {
    if (narrow) stop(a, hx, 86 + i * P, true, 230, true);
    else stop(a, 150 + i * P, 0, false, P - 16, true);
  });

  if (narrow) grow(0, -50, 390, len + 10);
  else grow(-60, -70, len + 10, 90);

  let prevRight = -1e9;
  let y = narrow ? len + 20 : 170;

  for (const o of scene.groups) {
    const k = o.agents.length;
    const os = seatsOf(o.agents, 0, GP, narrow);
    const l0 = os.root.length > 0 ? -GP / 2 : -TILE / 2 - 14;
    const up = os.boxes.length > 0 ? 46 : 0;
    const w = narrow ? 366 : Math.max(250, up ? os.right - l0 + 44 : k * GP + 40);
    const near = o.agents.map((a) => (a.parentId ? nodes[a.parentId] : undefined)).filter((q): q is NonNullable<typeof q> => !!q);
    const cx = near.length > 0 ? near.reduce((s, q) => s + q.x, 0) / near.length : 0;
    const left = narrow ? 12 : Math.max(prevRight + 24, cx - w / 2);
    const cy = y + 72 + up;
    const x0 = up
      ? left + (w - (os.right - l0)) / 2 - l0
      : left + w / 2 - ((k - 1) * GP) / 2;
    const H = 134 + up;
    prevRight = left + w;

    poses[`o:${o.id}`] = { x: left, y: cy };
    groups.push({
      groupId: o.id,
      kind: o.kind,
      name: o.name,
      x: left,
      y,
      cy,
      w,
      h: H,
      trackD: `M34 0H${w - 34}`,
      gapD: `M6 0H30M${w - 30} 0H${w - 6}`,
    });
    rawObstacles.push({ x0: left + 8, y0: y + 4, x1: left + 44 + wide(o.name) + 50, y1: y + 30, kind: "zoomedName" });

    for (const b of os.boxes) putFold({ placeId: o.id, folds, obstacles: rawObstacles }, b, x0 + b.x, cy - FOLDER_TOP, b.w, FOLDER_TOP + FOLDER_BOTTOM - 8, true);
    for (const [a, q] of os.at) stop(a, x0 + q, cy, false, GP - 8, false);

    grow(left, y, left + w, y + 128 + up);
    if (narrow) y += 144 + up;
  }

  const obstacles: Obstacle[] = rawObstacles.map((o) => ({
    x: o.x0,
    y: o.y0,
    w: o.x1 - o.x0,
    h: o.y1 - o.y0,
    kind: o.kind,
  }));

  return {
    nodes,
    tracks: [],
    mains: [
      {
        projectId: "",
        placeId: vibePlace?.id ?? "vibe",
        d: mainD({ a: mainA, b: mainB, x: hx, y: 0 }, narrow),
        a: mainA,
        b: mainB,
        x: hx,
        y: 0,
        noGit: true,
        olderLen: 0,
        olderAt: 0,
      },
    ],
    gaps: [],
    labels: [],
    folds,
    groups,
    obstacles,
    bounds: {},
    box,
    vertical: narrow,
    poses,
    tips: {},
    addButtons: [],
    mainLabels: [],
    directPlates: [],
    vibeHead: { placeId: vibePlace?.id ?? "vibe", name: vibeName, x: hx, y: 0 },
  };
}
