import { closestCenter, type CollisionDetection } from "@dnd-kit/core";

/** How far (px) past a group's first or last row a drop still counts as inside it. */
const EDGE_SLACK_PX = 6;

/**
 * `closestCenter`, limited to the group's own rows. Plain `closestCenter` always
 * finds a nearest row, so dropping on a neighbouring group would move the item to
 * that end of its own group. Outside the group there is no target, and the drag
 * end handler leaves the order alone. Keyboard drags have no pointer and are unaffected.
 */
export const closestCenterWithinGroup: CollisionDetection = (args) => {
  const pointer = args.pointerCoordinates;
  if (!pointer) return closestCenter(args);
  let top = Infinity;
  let bottom = -Infinity;
  for (const { id } of args.droppableContainers) {
    const rect = args.droppableRects.get(id);
    if (!rect) continue;
    top = Math.min(top, rect.top);
    bottom = Math.max(bottom, rect.top + rect.height);
  }
  if (pointer.y < top - EDGE_SLACK_PX || pointer.y > bottom + EDGE_SLACK_PX) return [];
  return closestCenter(args);
};
