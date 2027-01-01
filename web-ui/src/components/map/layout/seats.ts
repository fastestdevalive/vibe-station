import type { MapAgent } from "../model/types";
import { cutDir, foldW, TILE, wide, type RawObstacle } from "./geometry";

export interface FolderBoxSpec {
  dir: string;
  placeId: string;
  ids: string[];
  x: number;
  w: number;
}

export interface SeatsResult {
  at: [MapAgent, number][];
  boxes: FolderBoxSpec[];
  root: MapAgent[];
  end: number;
  right: number;
}

export interface PlacedFold {
  key: string;
  placeId: string;
  dir: string;
  ids: string[];
  x: number;
  y: number;
  w: number;
  h: number;
  labelX: number;
  labelY: number;
  labelMaxW: number;
  isOutside?: boolean;
}

/** Agents in the order they stand on a line: first root agents, then one box per folder. */
export function seatsOf(list: MapAgent[], x0: number, pitch: number, narrow: boolean): SeatsResult {
  const root = list.filter((a) => !a.dir);
  const dirs = [...new Set(list.map((a) => a.dir).filter(Boolean))].sort();
  const at: [MapAgent, number][] = root.map((a, i) => [a, x0 + i * pitch]);
  const boxes: FolderBoxSpec[] = [];

  let x = root.length > 0 ? x0 + (root.length - 1) * pitch + pitch / 2 + (narrow ? 0 : 6) : x0 - TILE / 2 - 14;
  for (const dir of dirs) {
    const as = list.filter((a) => a.dir === dir);
    const w = Math.round(Math.max(as.length * pitch + (narrow ? 4 : 14), foldW(dir)));
    as.forEach((a, i) => {
      at.push([a, x + w / 2 + (i - (as.length - 1) / 2) * pitch]);
    });
    boxes.push({
      dir,
      placeId: as[0]!.placeId,
      ids: as.map((a) => a.id),
      x,
      w,
    });
    x += w + 12;
  }

  const end =
    boxes.length > 0
      ? boxes[boxes.length - 1]!.x + 1
      : root.length > 0
        ? x0 + (root.length - 1) * pitch
        : x0;
  const right =
    boxes.length > 0 ? x - 12 : at.length > 0 ? at[at.length - 1]![1] + TILE / 2 : x0;

  return { at, boxes, root, end, right };
}

/** Record a folder box, its label bounds, and its routing obstacles. */
export function putFold(
  target: {
    placeId: string;
    folds: PlacedFold[];
    obstacles: RawObstacle[];
  },
  box: FolderBoxSpec,
  x: number,
  y: number,
  w: number,
  h: number,
  isOutside = false,
): void {
  const key = `${target.placeId}|${box.dir}`;
  target.folds.push({
    key,
    placeId: target.placeId,
    dir: box.dir,
    ids: box.ids,
    x,
    y,
    w,
    h,
    labelX: x + 5,
    labelY: y + 1,
    labelMaxW: w - 8,
    isOutside,
  });
  target.obstacles.push(
    { x0: x - 5, y0: y, x1: x + 5, y1: y + h, kind: "folderSide" },
    { x0: x + w - 5, y0: y, x1: x + w + 5, y1: y + h, kind: "folderSide" },
    { x0: x + 2, y0: y + 2, x1: x + w - 2, y1: y + 46, kind: "folderHead" },
    {
      x0: x + 2,
      y0: y,
      x1: x + Math.min(w - 2, (wide(cutDir(box.dir)) + 40) * 1.35),
      y1: y + 48,
      kind: "folderName",
    },
  );
}
