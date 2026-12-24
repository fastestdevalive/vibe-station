import { describe, expect, it } from "vitest";
import { collectTileIds, type LayoutNode } from "./tiling";
import { canSplit, fitTree, storedSizes } from "./fitTree";

const leaf = (id: string): LayoutNode => ({ type: "leaf", id: `l_${id}`, tileId: id });
const row = (...children: LayoutNode[]): LayoutNode => ({
  type: "split",
  id: "s",
  axis: "row",
  children,
  sizes: children.map(() => 1 / children.length),
});

describe("fitTree", () => {
  it("folds the least recently focused split, never the focused one, when a row cannot fit", () => {
    const root = row(leaf("a"), leaf("b"), leaf("c"));
    const { root: shown, folded } = fitTree(root, 600, 500, ["c", "a", "b"]);
    expect(collectTileIds(shown)).toEqual(["a", "c"]);
    expect(folded).toEqual({ a: ["b"] });
  });

  it("leaves an unmeasured window alone", () => {
    const root = row(leaf("a"), leaf("b"), leaf("c"));
    expect(fitTree(root, 0, 0, ["a"]).root).toBe(root);
  });

  it("maps a sash drag around a folded split onto the stored one", () => {
    const root = row(leaf("a"), leaf("b"), leaf("c"));
    const { root: shown } = fitTree(root, 600, 500, ["c", "a", "b"]);
    const sizes = storedSizes(root, "s", shown, [0.75, 0.25])!;
    expect(sizes.map((s) => s.toFixed(3))).toEqual(["0.500", "0.333", "0.167"]);
  });

  it("refuses a split that would not fit", () => {
    expect(canSplit(row(leaf("a"), leaf("b")), "a", "right", 700, 500)).toBe(false);
    expect(canSplit(row(leaf("a"), leaf("b")), "a", "right", 900, 500)).toBe(true);
  });
});
