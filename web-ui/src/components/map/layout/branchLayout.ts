import { statusMeta } from "../model/placeMeta";
import type {
  Fold,
  Gap,
  GroupBox,
  MainLine,
  MapAgent,
  MapGroup,
  MapLayout,
  MapLine,
  MapPlace,
  Obstacle,
  PlaceLabel,
  Rect,
  Track,
} from "../model/types";
import {
  BEND,
  clamp,
  FOLDER_BOTTOM,
  FOLDER_TOP,
  mainD,
  NAME_HEIGHT,
  LABEL_RISE,
  TILE,
  trackD,
  nameLineH,
  nameLines,
  underTile,
  wide,
  type RawObstacle,
} from "./geometry";
import { lanePlanner, type BranchParts } from "./branchLanes";
import { putFold, seatsOf } from "./seats";

export interface BranchLayoutMemory {
  side: Record<string, -1 | 1>;
  max: Record<string, number>;
  out: Record<string, number>;
}

export function createLayoutMemory(): BranchLayoutMemory {
  return { side: {}, max: {}, out: {} };
}

export interface BranchLayoutOptions {
  narrow: boolean;
  viewport: { w: number; h: number };
  y0?: number;
  keySuffix?: string;
  memory?: BranchLayoutMemory;
}

function nameW(p: MapPlace, placeById: Map<string, MapPlace>): number {
  const basePlace = p.baseId ? placeById.get(p.baseId) : undefined;
  return (
    26 +
    wide(p.name) +
    (p.pr ? 58 : 0) +
    wide(statusMeta(p, basePlace), 6.6) +
    (p.terminals || p.drafts ? 34 : 0)
  );
}

/**
 * Pure branch-tree layout for one project line (and its outside groups).
 * Wide: main runs horizontally with newest commit at x = 0; branches pack into lanes above/below.
 * Narrow: main runs vertically down the left edge, newest on top, one row per branch.
 */
export function layoutBranch(
  line: MapLine,
  groups: MapGroup[],
  opts: BranchLayoutOptions,
): MapLayout {
  const { narrow, viewport, y0 = 0, keySuffix = "" } = opts;
  const memory = opts.memory ?? createLayoutMemory();

  const nodes: MapLayout["nodes"] = {};
  const tracks: Track[] = [];
  const mains: MainLine[] = [];
  const gaps: Gap[] = [];
  const labels: PlaceLabel[] = [];
  const folds: Fold[] = [];
  const groupBoxes: GroupBox[] = [];
  const rawObstacles: RawObstacle[] = [];
  const bounds: Record<string, Rect> = {};
  const poses: Record<string, Record<string, number>> = {};
  const addButtons: { placeId: string; name: string; x: number; y: number }[] = [];
  const box: Rect = { x0: 0, y0, x1: 0, y1: y0 };
  let tip = { x: 0, y: y0 };
  let mainLabel: { x: number; y: number; below: boolean; text: string } | null = null;
  let directPlate: { x: number; y: number; w: number; h: number } | null = null;

  const grow = (x0: number, yy0: number, x1: number, yy1: number) => {
    box.x0 = Math.min(box.x0, x0);
    box.y0 = Math.min(box.y0, yy0);
    box.x1 = Math.max(box.x1, x1);
    box.y1 = Math.max(box.y1, yy1);
  };

  const PITCH = narrow ? 80 : 122;
  const wts = line.places.filter((p) => p.kind === "worktree");
  const boxed = wts.some((w) => line.agents.some((a) => a.placeId === w.id && a.dir));
  const LANE = narrow ? 138 : boxed ? 186 : 168;

  const stop = (a: MapAgent, x: number, y: number, isSide = false) => {
    nodes[a.id] = { x, y, w: TILE, h: TILE, side: isSide };
    if (isSide) {
      rawObstacles.push({
        x0: x + 27,
        y0: y - 10,
        x1: x + 30 + Math.min(230, Math.max(wide(a.name), wide(a.session.cli ?? "", 6.4))),
        y1: y + 24,
        kind: "zoomedName",
      });
    } else {
      rawObstacles.push(...underTile(a, x, y, PITCH - 6));
    }
  };

  const wtById = new Map(wts.map((w) => [w.id, w]));
  const kidsOf = (p: MapPlace): MapPlace[] => wts.filter((w) => w.baseId === p.id);

  // Determine roots, breaking any pure cycle into roots while preserving acyclic stacks.
  const reachable = new Set<string>();
  const naturalRoots = wts.filter((w) => !w.baseId || !wtById.has(w.baseId));
  const markReachable = (p: MapPlace) => {
    if (reachable.has(p.id)) return;
    reachable.add(p.id);
    for (const k of kidsOf(p)) markReachable(k);
  };
  for (const r of naturalRoots) markReachable(r);
  const extraRoots: MapPlace[] = [];
  for (const w of wts) {
    if (!reachable.has(w.id)) {
      extraRoots.push(w);
      markReachable(w);
    }
  }
  const roots = [...naturalRoots, ...extraRoots].sort((a, b) => a.behind - b.behind);

  const step = narrow ? 11 : 14;
  const t0 = narrow ? 34 : 38;
  const placesById = new Map(line.places.map((p) => [p.id, p]));
  const partsCache = new Map<string, BranchParts>();
  const parts = (p: MapPlace): BranchParts => {
    const cached = partsCache.get(p.id);
    if (cached) return cached;
    const ags = line.agents.filter((a) => a.placeId === p.id);
    const ticks = Array.from({ length: Math.min(p.ahead, 5) }, (_, i) => t0 + i * step);
    const brTip = t0 + Math.max(0, ticks.length - 1) * step;
    const first = brTip + (narrow ? 38 : 56);
    const st = seatsOf(ags, first, PITCH, narrow);
    const last = st.at.length ? Math.max(...st.at.map((q) => q[1])) : first;
    const forkOff = kidsOf(p).length > 0 ? brTip + (narrow ? 0 : 12) : 0;
    const head = forkOff ? forkOff + 12 : BEND + 6;
    const len = Math.max(
      last + (narrow ? 30 : 58),
      head + (narrow ? (p.pr ? 250 : 210) : clamp(nameW(p, placesById) * 1.18, 200, 340)),
      st.boxes.length > 0 ? st.right + (narrow ? 4 : 20) : 0,
    );
    const res: BranchParts = { ags, ticks, tip: brTip, first, last, forkOff, head, st, len };
    partsCache.set(p.id, res);
    return res;
  };

  const fold = (placeId: string, b: Parameters<typeof putFold>[1], x: number, y: number, w: number, h: number, isOutside = false) => {
    putFold({ placeId, folds, obstacles: rawObstacles }, b, x, y, w, h, isOutside);
    grow(x - 4, y - 4, x + w + 4, y + h + 4);
  };

  const draw = (p: MapPlace, x: number, y: number, yy: number, size: BranchParts) => {
    const end = size.st.end;
    const up = NAME_HEIGHT + (size.st.boxes.length > 0 ? LABEL_RISE : 0);
    const h = yy - y;
    const d = trackD({ h, tip: size.tip, end });
    poses[`t:${p.id}`] = { x, y, h, tip: size.tip, end };
    bounds[p.id] = { x0: x - 10, y0: yy - up - 6, x1: x + size.len, y1: yy + 78 };

    tracks.push({
      placeId: p.id,
      d: d.sol,
      aheadD: d.ahead,
      x,
      y,
      h,
      tip: size.tip,
      end,
      ticks: size.ticks,
      finished: p.finished,
      baseId: p.baseId,
    });

    for (const b of size.st.boxes) fold(p.id, b, x + b.x, yy - FOLDER_TOP, b.w, FOLDER_TOP + FOLDER_BOTTOM);
    for (const [a, q] of size.st.at) stop(a, x + q, yy, false);

    if (size.ags.length === 0) {
      addButtons.push({ placeId: p.id, name: p.name, x: x + end, y: yy });
    }

    const labelW = size.len - size.head - (narrow ? 0 : 8);
    labels.push({
      placeId: p.id,
      kind: p.kind,
      x: x + size.head,
      y: yy - up,
      w: labelW,
      align: "left",
      finished: p.finished,
    });
    rawObstacles.push({
      x0: x + size.head,
      y0: yy - up,
      x1: x + size.head + Math.min(labelW, nameW(p, placesById) * 1.25),
      y1: yy - up + 24,
      kind: "zoomedName",
    });

    grow(x, yy - up - 6, x + size.len, yy + 76);
  };

  const addGap = (k: number | string, m: number, count: number, half: number, x = 0) => {
    const key = `${k}${keySuffix}`;
    gaps.push({
      key,
      placeId: line.mainPlaceId,
      x0: narrow ? x + 10 : m - 14,
      x1: narrow ? x + 90 : m + 14,
      y0: narrow ? m - 8 : y0 + 8,
      y1: narrow ? m + 8 : y0 + 22,
      m,
      half,
      x: narrow ? x : m,
      y: narrow ? m : y0,
      count,
    });
    rawObstacles.push(
      narrow
        ? { x0: x + 10, y0: m - 8, x1: x + 90, y1: m + 8, kind: "gapMark" }
        : { x0: m - 14, y0: y0 + 8, x1: m + 14, y1: y0 + 22, kind: "gapMark" },
    );
  };

  const mainPlace = line.places.find((p) => p.kind === "main");
  const direct = line.agents.filter((a) => a.placeId === line.mainPlaceId);

  const kidMap = new Map<string, MapPlace[]>();
  for (const w of wts) {
    if (w.baseId && wtById.has(w.baseId)) {
      const list = kidMap.get(w.baseId);
      if (list) list.push(w);
      else kidMap.set(w.baseId, [w]);
    }
  }

  const subtreeDepth = (p: MapPlace, seen = new Set<string>()): number => {
    if (seen.has(p.id)) return 0;
    seen.add(p.id);
    const ks = kidMap.get(p.id) ?? [];
    if (ks.length === 0) return 0;
    return 1 + Math.max(...ks.map((k) => subtreeDepth(k, new Set(seen))));
  };

  const placeOutside = (o: MapGroup, x: number, y: number, w: number): number => {
    const os = seatsOf(o.agents, 0, PITCH, narrow);
    const up = os.boxes.length > 0 ? 46 : 0;
    const x0 = up
      ? x + (w - (os.right - (os.root.length > 0 ? -PITCH / 2 : -TILE / 2 - 14))) / 2 - (os.root.length > 0 ? -PITCH / 2 : -TILE / 2 - 14)
      : x + w / 2 - ((o.agents.length - 1) * PITCH) / 2;
    const cy = y + 68 + up;
    const H = 134 + up;

    poses[`o:${o.id}`] = { x, y: cy };
    groupBoxes.push({
      groupId: o.id,
      kind: o.kind,
      name: o.name,
      x,
      y,
      cy,
      w,
      h: H,
      trackD: `M34 0H${w - 34}`,
      gapD: `M6 0H30M${w - 30} 0H${w - 6}`,
    });
    rawObstacles.push({ x0: x + 8, y0: y + 4, x1: x + 44 + wide(o.name) + 44, y1: y + 30, kind: "zoomedName" });

    for (const b of os.boxes) fold(o.id, b, x0 + b.x, cy - FOLDER_TOP, b.w, FOLDER_TOP + FOLDER_BOTTOM - 6, true);
    for (const [a, q] of os.at) stop(a, x0 + q, cy, false);
    grow(x, y, x + w, y + H);
    return H;
  };

  if (!narrow) {
    const behindVals = [...new Set(roots.map((r) => r.behind))];
    const behindGroups: [number, MapPlace[]][] = behindVals.map((b) => [b, roots.filter((r) => r.behind === b)]);

    const plan = lanePlanner({ behindGroups, parts, kidMap, subtreeDepth, memory, direct, PITCH, LANE, groups, viewport });

    let pick: ReturnType<typeof plan>;
    if (wts.length > 20) {
      pick = plan(3);
    } else {
      const plans = [2, 3, 4].map(plan);
      const best = [...plans].sort((a, b) => b.z - a.z)[0]!;
      const was = plans.find((p) => p.max === memory.max[line.projectId]);
      pick = was && was.z > best.z * 0.72 ? was : best;
    }

    memory.max[line.projectId] = pick.max;
    Object.assign(memory.side, pick.sides);
    const { todo, groupStarts, left } = pick;

    const dx0 = direct.length > 0 && direct.every((a) => !!a.dir) ? 150 : 96;
    const directSeats = seatsOf(direct, dx0, PITCH, false);
    const hasFolders = directSeats.boxes.length > 0;
    const laneY = (side: -1 | 1, lane: number) => y0 + (side < 0 ? -LANE * lane - (hasFolders ? 46 : 0) : 200 + (boxed ? 18 : 0) + (lane - 1) * LANE);
    const x0 = left - 80;

    const endX = direct.length > 0 ? (hasFolders ? directSeats.right - 44 : directSeats.at[directSeats.at.length - 1]![1]) : 0;
    const gapList = groupStarts
      .map(([x, b], i) => (i > 0 ? ([x, groupStarts[i - 1]![2], b - groupStarts[i - 1]![1], b] as const) : ([x, 0, b, b] as const)))
      .filter((g) => g[1] > g[0]);
    for (const [a, b, g, k] of gapList) {
      if (g > 1) addGap(k, (a + b) / 2, g, clamp((b - a) / 2 - 7, 10, 80));
    }

    const mgA = line.noGit ? dx0 - 58 : groupStarts.length > 0 ? groupStarts[groupStarts.length - 1]![0] : 0;
    const mgB = hasFolders ? directSeats.end : line.noGit ? endX + 58 : endX;
    poses[`main${keySuffix}`] = { a: mgA, b: mgB, y: y0, x: 0 };
    mains.push({
      projectId: line.projectId,
      placeId: line.mainPlaceId,
      d: mainD({ a: mgA, b: mgB, y: y0 }, false),
      a: mgA,
      b: mgB,
      x: 0,
      y: y0,
      noGit: line.noGit,
      olderLen: line.noGit ? 0 : Math.max(0, mgA - x0),
      olderAt: x0,
      mergeDot: line.noGit ? null : { x: 0, y: y0 },
    });

    for (const t of todo) {
      draw(t.p, t.startX, t.from ? laneY(t.side, t.from) : y0, laneY(t.side, t.lane), t.size);
    }

    if (!line.noGit) {
      const f = todo.filter((t) => t.startX - x0 < 100 && !t.from);
      const lowLab = f.some((t) => t.side < 0) && !f.some((t) => t.side > 0);
      mainLabel = {
        x: x0 + 4,
        y: y0 + (lowLab ? 12 : -34),
        below: lowLab,
        text: mainPlace?.name ?? "main",
      };
      rawObstacles.push({
        x0,
        y0: y0 + (lowLab ? 12 : -34),
        x1: x0 + (lowLab ? 36 : 130),
        y1: y0 + (lowLab ? 30 : -14),
        kind: "zoomedName",
      });
    }

    if (direct.length > 0 && mainPlace) {
      const plateX = dx0 - 60;
      const plateY = y0 - 80 - (hasFolders ? 46 : 0);
      const plateW = endX - dx0 + 122;
      const plateH = 166 + (hasFolders ? 46 : 0);
      directPlate = { x: plateX, y: plateY, w: plateW, h: plateH };
      const labelX = dx0 - 50;
      const labelY = y0 - 75 - (hasFolders ? 35 : 0);
      labels.push({
        placeId: line.mainPlaceId,
        kind: "main",
        x: labelX,
        y: labelY,
        w: endX - dx0 + 96,
        align: "left",
        finished: null,
      });
      rawObstacles.push({
        x0: labelX,
        y0: labelY,
        x1: dx0 - 46 + wide(mainPlace.name) + 130,
        y1: y0 - 51 - (hasFolders ? 35 : 0),
        kind: "zoomedName",
      });
      grow(plateX, y0 - 84 - (hasFolders ? 46 : 0), endX + 64, y0 + 88);
      for (const b of directSeats.boxes) fold(line.mainPlaceId, b, b.x, y0 - FOLDER_TOP, b.w, FOLDER_TOP + FOLDER_BOTTOM);
      bounds[line.mainPlaceId] = {
        x0: dx0 - 64,
        y0: y0 - 84 - (hasFolders ? 46 : 0),
        x1: directSeats.root.length > 0 ? dx0 + (directSeats.root.length - 1) * PITCH + PITCH / 2 : dx0 + PITCH / 2,
        y1: y0 + 88,
      };
    }

    for (const [a, x] of directSeats.at) stop(a, x, y0, false);
    if (!line.noGit) grow(x0, y0 - 60, endX + 60, y0 + 60);

    // Outside groups: Vibes above (-1), other projects / Merged & done below (+1)
    const spans: { side: -1 | 1; cx: number; w: number }[] = [];
    const kidsIdx = new Map<string, string[]>();
    for (const a of line.agents) {
      if (a.parentId) {
        const list = kidsIdx.get(a.parentId);
        if (list) list.push(a.id);
        else kidsIdx.set(a.parentId, [a.id]);
      }
    }

    for (const o of groups) {
      const side: -1 | 1 = o.kind === "vibe" ? -1 : 1;
      const nearIds = o.agents.flatMap((a) => [a.parentId, ...(kidsIdx.get(a.id) ?? [])]).filter((id): id is string => !!id);
      const near = nearIds.map((id) => nodes[id]).filter((n): n is NonNullable<typeof n> => !!n);
      const os = seatsOf(o.agents, 0, PITCH, false);
      const up = os.boxes.length > 0 ? 46 : 0;
      const w = Math.max(230, up ? os.right - (os.root.length > 0 ? -PITCH / 2 : -TILE / 2 - 14) + 44 : o.agents.length * PITCH + 60);
      const cx0 = near.length > 0 ? near.reduce((n, k) => n + k.x, 0) / near.length : 0;
      const laneAt = (cx: number) =>
        Math.max(0, ...todo.filter((t) => t.side === side && t.startX < cx + w / 2 + 20 && t.startX + t.size.len > cx - w / 2 - 20).map((t) => t.lane));
      const overMain = (cx: number) => direct.length > 0 && cx + w / 2 > dx0 - 70 && cx - w / 2 < endX + 70;
      const topAt = (cx: number) => {
        const lane = laneAt(cx);
        if (side < 0) return (lane ? laneY(side, lane) : y0) - (lane || !overMain(cx) ? 242 - (lane ? 0 : 40) : 230 + (hasFolders ? 46 : 0)) - up;
        return lane ? laneY(side, lane) + 94 : y0 + 108;
      };
      const zoomScore = (bx0: number, by0: number, bx1: number, by1: number) =>
        Math.min(
          viewport.w / (Math.max(box.x1, bx1) - Math.min(box.x0, bx0) + 60),
          Math.max(1, viewport.h - 120) / (Math.max(box.y1, by1) - Math.min(box.y0, by0) + 60),
        );
      const z0 = zoomScore(0, y0, 0, y0);

      let cx = cx0;
      let best = 1e9;
      let was = 1e9;
      let bk = 0;
      const memKey = `${o.id}${keySuffix}`;
      for (let k = -16; k <= 16; k++) {
        const c = cx0 + k * 40;
        if (spans.some((q) => q.side === side && Math.abs(q.cx - c) < (q.w + w) / 2 + 20)) continue;
        const t = topAt(c);
        const q = Math.abs(t - y0) * 0.25 + Math.abs(k) * 14 + 3000 * (1 - zoomScore(c - w / 2, t, c + w / 2, t + 134 + up) / z0);
        if (q < best) {
          best = q;
          cx = c;
          bk = k;
        }
        if (k === memory.out[memKey]) was = q;
      }
      if (was < best + 330 && memory.out[memKey] !== undefined) cx = cx0 + memory.out[memKey]! * 40;
      else memory.out[memKey] = bk;

      spans.push({ side, cx, w });
      placeOutside(o, cx - w / 2, topAt(cx), w);
    }
  } else {
    // Narrow (vertical) layout
    const mx = 46;
    const W = 366;
    let y = y0;

    for (const o of groups.filter((g) => g.kind === "vibe")) {
      y += placeOutside(o, 12, y, W) + 12;
    }

    if (mainPlace) {
      labels.push({
        placeId: line.mainPlaceId,
        kind: "main",
        x: 14,
        y,
        w: 300,
        align: "left",
        finished: null,
      });
      rawObstacles.push({ x0: 14, y0: y, x1: 60 + wide(mainPlace.name) + 110, y1: y + 24, kind: "zoomedName" });
      y += 52;
    }

    const dirs = [...new Set(direct.map((d) => d.dir).filter(Boolean))].sort();
    if (dirs.length > 0) y -= 20;
    for (const dir of dirs) {
      const as = direct.filter((d) => d.dir === dir);
      const h = 54 + as.length * 62;
      fold(
        line.mainPlaceId,
        { dir, placeId: line.mainPlaceId, ids: as.map((d) => d.id), x: 14, w: 352 },
        14,
        y,
        352,
        h,
      );
      as.forEach((d, i) => stop(d, mx, y + 76 + i * 62, true));
      y += h + 10;
    }
    const y1 = y;
    if (dirs.length > 0) y += 32;
    const mainStartY = dirs.length > 0 ? y1 - 10 : y;

    const rootDirect = direct.filter((d) => !d.dir);
    for (const d of rootDirect) {
      stop(d, mx, y, true);
      y += 64;
    }
    if (rootDirect.length > 0) {
      bounds[line.mainPlaceId] = { x0: 10, y0: y1 - 26, x1: 380, y1: y - 30 };
    }
    tip = { x: mx, y: y - 14 };

    const behindVals = [...new Set(roots.map((r) => r.behind))];
    let prev = 0;

    // An agent waiting just above the first gap label says what for in two lines beside its tile: start below them.
    const above = rootDirect[rootDirect.length - 1];
    if (above?.needsYou && above.session.lastLine && behindVals[0]! > 0) {
      const name = Math.min(2, Math.max(1, Math.ceil((wide(above.name, 7.8) * 1.75) / 230))) * nameLineH(0);
      // The words start 9 above the agent's centre; the gap's own label reaches 25 above its middle.
      const clear = y - 64 - 9 + name + 2 * 23 + 25;
      y = Math.max(y, clear - 12);
    }

    const drawNarrowSubtree = (
      p: MapPlace,
      parentX: number,
      forkY: number,
      curY: number,
      visited: Set<string>,
    ): number => {
      visited.add(p.id);
      const size = parts(p);
      const startY = curY + (size.st.boxes.length > 0 ? LABEL_RISE : 0);
      const rowY = startY + 56;
      const fy = forkY < 0 ? rowY - 26 : forkY;
      draw(p, parentX, fy, rowY, size);

      let nextY = rowY;
      // Down to the last line of the longest name (and its need-you pill), clear of what comes next,
      // whose words start a little above it.
      const need = Math.max(
        80,
        ...size.ags.map((a) => 22 + nameLines(a.name, PITCH - 6) * nameLineH(PITCH - 6) + (a.needsYou ? 28 : 0) + 16),
      );
      let bottom = rowY + Math.max(need, size.ags.some((a) => a.needsYou) ? 106 : 80);
      for (const k of kidMap.get(p.id) ?? []) {
        if (visited.has(k.id)) continue;
        nextY += LANE + need - 80;
        const childBottom = drawNarrowSubtree(k, parentX + size.forkOff, rowY, nextY - 56, visited);
        bottom = Math.max(bottom, childBottom);
        nextY = Math.max(nextY, childBottom - 80);
      }
      return bottom;
    };

    for (const b of behindVals) {
      const g = b - prev;
      if (g > 0) {
        addGap(b, y + 12, g, 26, mx);
        y += 42;
      }
      for (const p of roots.filter((r) => r.behind === b)) {
        y = drawNarrowSubtree(p, mx, -1, y, new Set());
      }
      prev = b;
    }

    const mgB = line.noGit ? Math.max(mainStartY, y - 64) : y - 14;
    poses[`main${keySuffix}`] = { a: mainStartY, b: mgB, x: mx, y: 0 };
    mains.push({
      projectId: line.projectId,
      placeId: line.mainPlaceId,
      d: mainD({ a: mainStartY, b: mgB, x: mx }, true),
      a: mainStartY,
      b: mgB,
      x: mx,
      y: 0,
      noGit: line.noGit,
      olderLen: line.noGit ? 0 : 44,
      olderAt: mgB,
      mergeDot: line.noGit ? null : { x: mx, y: mainStartY },
    });

    y += 34;
    for (const o of groups.filter((g) => g.kind !== "vibe")) {
      y += placeOutside(o, 12, y, W) + 12;
    }
    grow(0, y0, 390, y);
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
    tracks,
    mains,
    gaps,
    labels,
    folds,
    groups: groupBoxes,
    obstacles,
    bounds,
    box,
    vertical: narrow,
    poses,
    tips: { [line.mainPlaceId]: tip },
    addButtons,
    mainLabels: mainLabel ? [mainLabel] : [],
    directPlates: directPlate ? [directPlate] : [],
  };
}
