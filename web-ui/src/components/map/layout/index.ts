import type { MapLayout, MapScene, MapScope } from "../model/types";
import { createLayoutMemory, layoutBranch, type BranchLayoutMemory, type BranchLayoutOptions } from "./branchLayout";
import { layoutSpace } from "./spaceLayout";
import { layoutVibe } from "./vibeLayout";

export { createLayoutMemory, layoutBranch, layoutSpace, layoutVibe };
export type { BranchLayoutMemory, BranchLayoutOptions };

const EMPTY_LINE = {
  projectId: "",
  mainPlaceId: "main",
  noGit: true,
  places: [],
  agents: [],
};

/** Dispatch layout by active scope (`project`, `space`, or `vibe`). */
export function layoutPlace(
  scene: MapScene,
  scope: MapScope,
  opts: BranchLayoutOptions,
  projectNames?: Record<string, string>,
): MapLayout {
  if (scope.kind === "space") return layoutSpace(scene, opts, projectNames);
  if (scope.kind === "vibe") return layoutVibe(scene, opts);
  return layoutBranch(scene.lines[0] ?? EMPTY_LINE, scene.groups, opts);
}
