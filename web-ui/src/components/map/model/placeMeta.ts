import type { MapPlace } from "./types";

/**
 * Shared status subtitle for a worktree/branch place (used by both `branchLayout` width
 * estimation and `MapLabels` rendering). Returns `""` for `main`.
 */
export function statusMeta(place: MapPlace, basePlace: MapPlace | undefined): string {
  if (place.kind === "main") {
    return "";
  }
  if (place.finished === "merged") return "merged";
  if (place.finished === "done") return "done";
  if (basePlace?.finished === "merged") return "base PR merged";
  if (place.gitError) return "no git info";
  if (place.gitKnown === false) return "";
  if (place.baseId) {
    return place.behind > 0 ? `${place.behind} behind · stacked` : "stacked";
  }
  if (place.behind > 0) return `${place.behind} behind`;
  return "up to date";
}
