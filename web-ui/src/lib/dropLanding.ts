/** Where a drop will really put things: the drawn tree as it will be, worked out with the same splits the drop makes. */
import { areaNode } from "@/lib/fitTree";
import { findLeafId, insertPane, removePane, type LayoutNode, type Side } from "@/lib/tiling";

/** The new split of a preview. */
const NEW = "drop:new";
/** `.split__sash` */
const SASH_PX = 4;

export interface Landing {
  root: LayoutNode;
  /** The split in `root` the dropped thing ends up in. */
  tile: string;
}

export function landing(
  root: LayoutNode,
  at: {
    target: string;
    side: Side | "center";
    /** A split the drag empties, which closes. */
    from?: string | null;
    /** The new split goes beside all of these, not inside `target`. */
    around?: string[] | null;
  },
): Landing {
  let next = root;
  let tile = at.target;
  if (at.side !== "center") {
    const beside = at.around ? areaNode(root, at.around)?.id : findLeafId(root, at.target);
    if (beside) {
      next = insertPane(root, beside, at.side, NEW, { leaf: NEW, split: `${NEW}:split` });
      tile = NEW;
    }
  }
  const gone = at.from && at.from !== tile ? findLeafId(next, at.from) : null;
  if (gone) next = removePane(next, gone) ?? next;
  return { root: next, tile };
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The box `tile` gets when `root` is drawn in `box`. */
export function tileBox(root: LayoutNode, tile: string, box: Box): Box | null {
  if (root.type === "leaf") return root.tileId === tile ? box : null;
  const row = root.axis === "row";
  const room = (row ? box.width : box.height) - SASH_PX * (root.children.length - 1);
  const total = root.sizes.reduce((a, b) => a + b, 0) || 1;
  let at = row ? box.left : box.top;
  for (const [i, child] of root.children.entries()) {
    const size = (room * (root.sizes[i] ?? 0)) / total;
    const found = tileBox(child, tile, row ? { ...box, left: at, width: size } : { ...box, top: at, height: size });
    if (found) return found;
    at += size + SASH_PX;
  }
  return null;
}

/** Does moving a tab out of `from`, which holds `rest`, close it? */
export function empties(
  rest: { kind: string }[],
  at: { from: string; target: string; side: Side | "center"; split: boolean; views: boolean },
): boolean {
  if (rest.length === 0) return true;
  // Without agent views the Dashboard sits in the first split: it only leaves for a new split made ahead of it.
  const ahead = at.split && at.target === at.from && (at.side === "left" || at.side === "top");
  return !at.views && ahead && rest.every((t) => t.kind === "dashboard");
}
