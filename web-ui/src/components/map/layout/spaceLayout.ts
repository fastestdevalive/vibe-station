import type { MapLayout, MapScene, Rect } from "../model/types";
import { wide } from "./geometry";
import { createLayoutMemory, layoutBranch, type BranchLayoutOptions } from "./branchLayout";

const HEAD = 48;

function joinRect(a: Rect | null, b: Rect): Rect {
  if (!a) return { ...b };
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

/**
 * Space layout: one project line per project in the space, stacked vertically, each laid out by `layoutBranch`.
 */
export function layoutSpace(
  scene: MapScene,
  opts: BranchLayoutOptions,
  projectNames: Record<string, string> = {},
): MapLayout {
  const { narrow } = opts;
  const memory = opts.memory ?? createLayoutMemory();

  if (scene.lines.length === 0) {
    return {
      nodes: {},
      tracks: [],
      mains: [],
      gaps: [],
      labels: [],
      folds: [],
      groups: [],
      obstacles: [],
      bounds: {},
      box: { x0: 0, y0: 0, x1: 300, y1: 200 },
      vertical: narrow,
      poses: {},
      tips: {},
      addButtons: [],
      mainLabels: [],
      directPlates: [],
      lineHeaders: [],
    };
  }

  // First pass at y0 = 0 to measure each line's top extent and align headers on x0.
  const firstPass = scene.lines.map((line, idx) =>
    layoutBranch(line, idx === 0 ? scene.groups : [], {
      ...opts,
      y0: 0,
      keySuffix: `@${line.projectId}`,
      memory,
    }),
  );

  const x0 = Math.min(...firstPass.map((f) => f.box.x0));
  const hx = x0 + (narrow ? 14 : 0);

  const nodes: MapLayout["nodes"] = {};
  const tracks: MapLayout["tracks"] = [];
  const mains: MapLayout["mains"] = [];
  const gaps: MapLayout["gaps"] = [];
  const labels: MapLayout["labels"] = [];
  const folds: MapLayout["folds"] = [];
  const groups: MapLayout["groups"] = [];
  const obstacles: MapLayout["obstacles"] = [];
  const bounds: MapLayout["bounds"] = {};
  const poses: MapLayout["poses"] = {};
  const tips: MapLayout["tips"] = {};
  const addButtons: MapLayout["addButtons"] = [];
  const mainLabels: MapLayout["mainLabels"] = [];
  const directPlates: MapLayout["directPlates"] = [];
  const lineHeaders: NonNullable<MapLayout["lineHeaders"]> = [];

  let box: Rect | null = null;
  let y = 0;

  scene.lines.forEach((line, i) => {
    const top = firstPass[i]!.box.y0;
    const atY = y + HEAD - top;
    const laid = layoutBranch(line, i === 0 ? scene.groups : [], {
      ...opts,
      y0: atY,
      keySuffix: `@${line.projectId}`,
      memory,
    });

    const name = projectNames[line.projectId] ?? line.projectId;
    lineHeaders.push({
      projectId: line.projectId,
      name,
      agentCount: line.agents.length,
      x: hx,
      y,
    });

    Object.assign(nodes, laid.nodes);
    tracks.push(...laid.tracks);
    mains.push(...laid.mains);
    gaps.push(...laid.gaps);
    labels.push(...laid.labels);
    folds.push(...laid.folds);
    groups.push(...laid.groups);
    obstacles.push(...laid.obstacles, { x: hx, y, w: wide(name, 9) + 250, h: 30, kind: "zoomedName" });
    Object.assign(bounds, laid.bounds);
    Object.assign(poses, laid.poses);
    Object.assign(tips, laid.tips);
    addButtons.push(...laid.addButtons);
    mainLabels.push(...laid.mainLabels);
    directPlates.push(...laid.directPlates);

    const lineRect: Rect = {
      x0: Math.min(x0, laid.box.x0),
      y0: y,
      x1: laid.box.x1,
      y1: laid.box.y1,
    };
    box = joinRect(box, lineRect);
    y = laid.box.y1 + (narrow ? 26 : 44);
  });

  return {
    nodes,
    tracks,
    mains,
    gaps,
    labels,
    folds,
    groups,
    obstacles,
    bounds,
    box: box ?? { x0: 0, y0: 0, x1: 300, y1: 200 },
    vertical: narrow,
    poses,
    tips,
    addButtons,
    mainLabels,
    directPlates,
    lineHeaders,
  };
}
