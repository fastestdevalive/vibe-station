import type { MapCamera } from "@/store/mapViewStore";
import type { MapLayout, MapScene, MapScope, Rect } from "../model/types";
import { clampZoom, ZOOM_MIN } from "./camera";

export interface FocusLitState {
  focused: boolean;
  focusPlaceId: string | null;
  focusDir: string;
  directOn: boolean;
  litAgentIds: Set<string>;
  litPlaceIds: Set<string>;
  litFoldKeys: Set<string>;
}

/**
 * For any agent: itself, everyone it reports to and everyone under it. Each call walks with its own `seen`, so one
 * agent's chain never cuts another's short.
 */
function reportingChain(agents: MapScene["allAgents"]): (startId: string) => Set<string> {
  const parentOf = new Map(agents.map((a) => [a.id, a.parentId]));
  const kids = new Map<string, string[]>();
  for (const a of agents) {
    if (!a.parentId) continue;
    const list = kids.get(a.parentId);
    if (list) list.push(a.id);
    else kids.set(a.parentId, [a.id]);
  }
  return (startId) => {
    const seen = new Set([startId]);
    let up = parentOf.get(startId);
    while (up && !seen.has(up)) {
      seen.add(up);
      up = parentOf.get(up);
    }
    const down = [startId];
    for (let id = down.pop(); id !== undefined; id = down.pop()) {
      for (const k of kids.get(id) ?? []) {
        if (seen.has(k)) continue;
        seen.add(k);
        down.push(k);
      }
    }
    return seen;
  };
}

function focusTarget(
  scene: MapScene,
  scope: MapScope,
  wholeProject: boolean,
): { placeId: string; dir: string; direct: boolean; agentIds: string[] } | null {
  if (scope.kind !== "project" || !scope.focus || wholeProject) return null;
  const line = scene.lines[0];
  if (!line) return null;
  const placeId = scope.focus.worktreeId ?? line.mainPlaceId;
  const dir = scope.focus.dir ?? "";
  const direct = !!scope.focus.direct;
  const agentIds = line.agents
    .filter((a) => a.placeId === placeId && (dir ? a.dir === dir : direct ? !a.dir : true))
    .map((a) => a.id);
  return { placeId, dir, direct, agentIds };
}

/**
 * Compute which stops, tracks, and folder boxes stay lit when a worktree or folder is focused
 * (everything outside the focused place and its reporting chain is dimmed).
 */
export function computeFocusLit(
  scene: MapScene,
  scope: MapScope,
  wholeProject: boolean,
): FocusLitState {
  const f = focusTarget(scene, scope, wholeProject);
  if (!f) {
    return {
      focused: false,
      focusPlaceId: null,
      focusDir: "",
      directOn: false,
      litAgentIds: new Set(),
      litPlaceIds: new Set(),
      litFoldKeys: new Set(),
    };
  }

  const byId = new Map(scene.allAgents.map((a) => [a.id, a]));
  const chain = reportingChain(scene.allAgents);
  const litAgentIds = new Set(f.agentIds.flatMap((id) => [...chain(id)]));

  const litPlaceIds = new Set<string>([f.placeId]);
  for (const id of litAgentIds) {
    const a = byId.get(id);
    if (a) litPlaceIds.add(a.placeId);
  }

  const litFoldKeys = new Set<string>();
  if (f.dir) {
    litFoldKeys.add(`${f.placeId}|${f.dir}`);
  }

  return {
    focused: true,
    focusPlaceId: f.placeId,
    focusDir: f.dir,
    directOn: f.direct,
    litAgentIds,
    litPlaceIds,
    litFoldKeys,
  };
}

/**
 * Compute camera target framing the focused worktree or folder (with its reporting chain if it fits).
 */
export function frameOfFocus(
  layout: MapLayout,
  scene: MapScene,
  scope: MapScope,
  viewport: { w: number; h: number },
  narrow: boolean,
): MapCamera | null {
  const f = focusTarget(scene, scope, false);
  if (!f) return null;

  let me: Rect | undefined = layout.bounds[f.placeId];
  if (f.dir) {
    const fold = layout.folds.find((x) => x.key === `${f.placeId}|${f.dir}`);
    if (fold) me = { x0: fold.x, y0: fold.y, x1: fold.x + fold.w, y1: fold.y + fold.h };
  }
  if (!me || me.x1 < me.x0) return null;

  const lo = narrow ? 0.72 : 0.8;
  const maxZ = narrow ? 0.95 : 1;
  const fitZ = (b: Rect) =>
    Math.min(viewport.w / Math.max(1, b.x1 - b.x0), Math.max(40, viewport.h - 40) / Math.max(1, b.y1 - b.y0));

  let chain: Rect | null = null;
  const lit = computeFocusLit(scene, scope, false);
  for (const id of lit.litAgentIds) {
    const n = layout.nodes[id];
    if (!n) continue;
    const r = { x0: n.x - n.w / 2, y0: n.y - n.h / 2, x1: n.x + n.w / 2, y1: n.y + n.h / 2 };
    chain = chain
      ? { x0: Math.min(chain.x0, r.x0), y0: Math.min(chain.y0, r.y0), x1: Math.max(chain.x1, r.x1), y1: Math.max(chain.y1, r.y1) }
      : r;
  }
  const all =
    !f.dir && !f.direct && chain
      ? { x0: Math.min(me.x0, chain.x0), y0: Math.min(me.y0, chain.y0), x1: Math.max(me.x1, chain.x1), y1: Math.max(me.y1, chain.y1) }
      : me;
  const b = fitZ(all) >= lo ? all : me;

  const z = clampZoom(Math.min(maxZ, Math.max(lo, fitZ(b) * 0.94)));
  let x = viewport.w / 2 - ((b.x0 + b.x1) / 2) * z;
  const y = viewport.h / 2 - ((b.y0 + b.y1) / 2) * z;
  if ((b.x1 - b.x0) * z > viewport.w) x = -b.x0 * z;
  if (narrow) x = Math.min(x, 6);
  return { x, y, z, home: false };
}

function nodeBox(layout: MapLayout, ids: string[]): Rect | null {
  let box: Rect | null = null;
  for (const id of ids) {
    const n = layout.nodes[id];
    if (!n) continue;
    const r: Rect = {
      x0: n.x - n.w / 2 - 18,
      y0: n.y - n.h / 2 - 14,
      x1: n.x + n.w / 2 + 18,
      y1: n.y + n.h / 2 + 34,
    };
    box = box
      ? { x0: Math.min(box.x0, r.x0), y0: Math.min(box.y0, r.y0), x1: Math.max(box.x1, r.x1), y1: Math.max(box.y1, r.y1) }
      : r;
  }
  return box;
}

/**
 * Move as little as possible so `agentId` and its reporting chain are visible
 * (zooming out only if the chain does not fit; `agentId` always wins when there is no room for all).
 */
export function keepAgentChainBox(
  layout: MapLayout,
  scene: MapScene,
  agentId: string,
  currentCam: MapCamera,
  viewport: { w: number; h: number },
  narrow: boolean,
  keepZoom = false,
): MapCamera | null {
  const must = nodeBox(layout, [agentId]);
  if (!must) return null;

  const byId = new Map(scene.allAgents.map((a) => [a.id, a]));
  const chainIds = reportingChain(scene.allAgents)(agentId);

  const b = nodeBox(layout, [...chainIds]) ?? must;
  const p = {
    x: narrow ? 12 : 28,
    y: narrow ? 10 : 20,
    w: Math.max(40, viewport.w - (narrow ? 24 : 56)),
    h: Math.max(40, viewport.h - (narrow ? 20 : 80)),
  };
  const zmin = narrow ? 0.6 : ZOOM_MIN;
  const fitZ = Math.min(p.w / Math.max(1, b.x1 - b.x0), p.h / Math.max(1, b.y1 - b.y0));
  const z = keepZoom
    ? currentCam.z
    : clampZoom(Math.min(currentCam.z, Math.max(Math.min(zmin, currentCam.z), fitZ)));
  const mx = p.x + p.w / 2;
  const my = p.y + p.h / 2;
  let x = mx - ((mx - currentCam.x) / currentCam.z) * z;
  let y = my - ((my - currentCam.y) / currentCam.z) * z;

  const fitAxis = (v: number, a: number, c: number, lo: number, hi: number) =>
    a * z + v < lo ? lo - a * z : c * z + v > hi ? hi - c * z : v;

  if ((b.x1 - b.x0) * z <= p.w + 1) x = fitAxis(x, b.x0, b.x1, p.x, p.x + p.w);
  if ((b.y1 - b.y0) * z <= p.h + 1) y = fitAxis(y, b.y0, b.y1, p.y, p.y + p.h);
  // All do not fit: the agent with its lead, if those do.
  const lead = byId.get(agentId)?.parentId;
  const pair = lead ? nodeBox(layout, [agentId, lead]) : null;
  if (pair && (pair.x1 - pair.x0) * z <= p.w + 1) x = fitAxis(x, pair.x0, pair.x1, p.x, p.x + p.w);
  if (pair && (pair.y1 - pair.y0) * z <= p.h + 1) y = fitAxis(y, pair.y0, pair.y1, p.y, p.y + p.h);
  x = fitAxis(x, must.x0, must.x1, p.x, p.x + p.w);
  y = fitAxis(y, must.y0, must.y1, p.y, p.y + p.h);

  if (Math.abs(x - currentCam.x) + Math.abs(y - currentCam.y) > 1 || Math.abs(z - currentCam.z) > 0.002) {
    return { x, y, z, home: false };
  }
  return null;
}
