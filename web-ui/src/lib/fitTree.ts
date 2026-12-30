/**
 * Narrow-window rules for the split tree. Render only: the shared layout is never changed here.
 * Per window: clamp every split to a minimum size, and when a row cannot fit, fold the least recently focused group
 * into its nearest kept sibling (its tabs join that strip, for display only).
 */
import { collectTileIds, findLeafId, findNode, insertPane, removePane, type LayoutNode, type Side } from "@/lib/tiling";

export const MIN_SPLIT_WIDTH = 280;
export const MIN_SPLIT_HEIGHT = 120;
export const MAX_SPLITS = 8;

export function minWidth(n: LayoutNode): number {
  if (n.type === "leaf") return MIN_SPLIT_WIDTH;
  const each = n.children.map(minWidth);
  return n.axis === "row" ? each.reduce((a, b) => a + b, 0) : Math.max(...each);
}

export function minHeight(n: LayoutNode): number {
  if (n.type === "leaf") return MIN_SPLIT_HEIGHT;
  const each = n.children.map(minHeight);
  return n.axis === "column" ? each.reduce((a, b) => a + b, 0) : Math.max(...each);
}

/** May a new split be made beside `groupId` in a `w` x `h` area? (`w`/`h` 0 = not measured: only the cap applies.) */
export function canSplit(root: LayoutNode | null, groupId: string, side: Side, w: number, h: number): boolean {
  const leaf = findLeafId(root, groupId);
  return leaf !== null && fitsBeside(root, leaf, side, w, h);
}

/** `canSplit` for a split beside the whole agent area (`area`: the groups in it), whatever its own splits are. */
export function canSplitArea(root: LayoutNode | null, area: string[], side: Side, w: number, h: number): boolean {
  const node = areaNode(root, area);
  return node !== null && fitsBeside(root, node.id, side, w, h);
}

function fitsBeside(root: LayoutNode | null, nodeId: string, side: Side, w: number, h: number): boolean {
  if (collectTileIds(root).length >= MAX_SPLITS) return false;
  const next = insertPane(root, nodeId, side, "__new__", { leaf: "__leaf__", split: "__split__" });
  return (w <= 0 || minWidth(next) <= w) && (h <= 0 || minHeight(next) <= h);
}

/** The part of the tree that holds the agent area and nothing else. */
export function areaNode(node: LayoutNode | null, area: string[]): LayoutNode | null {
  if (!node || collectTileIds(node).every((g) => area.includes(g))) return node;
  if (node.type === "leaf") return null;
  for (const child of node.children) {
    const found = areaNode(child, area);
    if (found) return found;
  }
  return null;
}

/** Does `groupId` reach the `side` edge of `node`? */
export function touchesEdge(node: LayoutNode | null, groupId: string, side: Side): boolean {
  if (!node) return false;
  if (node.type === "leaf") return node.tileId === groupId;
  const along = (side === "left" || side === "right") === (node.axis === "row");
  if (!along) return node.children.some((c) => touchesEdge(c, groupId, side));
  const first = side === "left" || side === "top";
  return touchesEdge(node.children[first ? 0 : node.children.length - 1]!, groupId, side);
}

/** Give each child its share, but none less than `mins` (as fractions of the split). */
function clampSizes(sizes: number[], mins: number[]): number[] {
  const total = sizes.reduce((a, b) => a + b, 0) || 1;
  const out = sizes.map((s) => s / total);
  if (mins.reduce((a, b) => a + b, 0) >= 1) return out;
  const pinned = new Set<number>();
  for (let pass = 0; pass < out.length; pass++) {
    const low = out.findIndex((s, i) => !pinned.has(i) && s < mins[i]!);
    if (low < 0) break;
    pinned.add(low);
    out[low] = mins[low]!;
    const free = out.map((_, i) => i).filter((i) => !pinned.has(i));
    const left = 1 - [...pinned].reduce((a, i) => a + out[i]!, 0);
    const freeSum = free.reduce((a, i) => a + out[i]!, 0) || 1;
    for (const i of free) out[i] = (out[i]! / freeSum) * left;
  }
  return out;
}

function clamp(n: LayoutNode, w: number, h: number): LayoutNode {
  if (n.type === "leaf") return n;
  const row = n.axis === "row";
  const space = row ? w : h;
  const mins = n.children.map((c) => (space > 0 ? (row ? minWidth(c) : minHeight(c)) / space : 0));
  const sizes = clampSizes(n.sizes, mins);
  return { ...n, sizes, children: n.children.map((c, i) => clamp(c, row ? w * sizes[i]! : w, row ? h : h * sizes[i]!)) };
}

export interface FitResult {
  root: LayoutNode | null;
  /** Shown group -> groups folded into it. */
  folded: Record<string, string[]>;
}

/**
 * The tree to draw in a `w` x `h` area. `mru` is the focus order, the focused group first. With `area` (the groups of
 * the agent area) shared groups fold into each other first, then the area's own; one of each shares a strip only last.
 */
export function fitTree(root: LayoutNode | null, w: number, h: number, mru: string[], area?: string[]): FitResult {
  const folded: Record<string, string[]> = {};
  let out = root;
  if (!out || w <= 0) return { root: out, folded };
  const rank = (id: string) => {
    const i = mru.indexOf(id);
    return i < 0 ? mru.length + 1 : i;
  };
  while (minWidth(out) > w) {
    const order = collectTileIds(out);
    if (order.length < 2) break;
    const focused = mru.find((g) => order.includes(g)) ?? order[0];
    // Only groups that sit beside others (in a row) can give width back.
    const candidates = order.filter((g) => {
      if (g === focused) return false;
      const without = removePane(out, findLeafId(out, g)!);
      return !!without && minWidth(without) < minWidth(out!);
    });
    const inArea = (g: string) => area?.includes(g) === true;
    const mates = (g: string) => order.filter((o) => inArea(o) === inArea(g));
    const steps = area
      ? [
          candidates.filter((g) => !inArea(g) && mates(g).length > 1),
          candidates.filter((g) => inArea(g) && mates(g).length > 1),
        ]
      : [];
    const pool = [...steps, candidates].find((s) => s.length > 0) ?? order.filter((g) => g !== focused);
    const victim = pool.reduce((a, b) => (rank(b) > rank(a) ? b : a));
    const near = area && mates(victim).length > 1 ? mates(victim) : order;
    const at = near.indexOf(victim);
    const heir = near[at - 1] ?? near[at + 1]!;
    folded[heir] = [...(folded[heir] ?? []), victim, ...(folded[victim] ?? [])];
    delete folded[victim];
    out = removePane(out, findLeafId(out, victim)!)!;
  }
  return { root: clamp(out, w, h), folded };
}

/** Sash sizes of a split as drawn (`fitted`), mapped onto the stored split: folded children keep their size. */
export function storedSizes(
  root: LayoutNode | null,
  splitId: string,
  fitted: LayoutNode | null,
  sizes: number[],
): number[] | null {
  const stored = findNode(root, splitId);
  const shown = findNode(fitted, splitId);
  if (stored?.type !== "split" || shown?.type !== "split" || shown.children.length !== sizes.length) return null;
  const share = new Map<number, number>();
  for (const [j, child] of shown.children.entries()) {
    const first = collectTileIds(child)[0]!;
    const i = stored.children.findIndex((c) => collectTileIds(c).includes(first));
    if (i < 0) return null;
    share.set(i, (share.get(i) ?? 0) + sizes[j]!);
  }
  const room = [...share.keys()].reduce((a, i) => a + stored.sizes[i]!, 0);
  const sum = [...share.values()].reduce((a, b) => a + b, 0);
  return stored.sizes.map((s, i) => (share.has(i) ? (share.get(i)! / sum) * room : s));
}
