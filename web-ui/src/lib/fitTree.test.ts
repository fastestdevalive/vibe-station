import { describe, expect, it } from "vitest";
import { collectTileIds, type LayoutNode } from "./tiling";
import { canSplit, canSplitArea, fitTree, storedSizes, touchesEdge } from "./fitTree";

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

  it("with an agent area, folds shared splits into each other before anything in the area", () => {
    const root = row(leaf("v1"), leaf("v2"), leaf("s1"), leaf("s2"));
    // s2 is the most recent after the focused v1, v2 the oldest.
    const mru = ["v1", "s2", "s1", "v2"];
    expect(fitTree(root, 900, 500, mru, ["v1", "v2"]).folded).toEqual({ s2: ["s1"] });
    expect(fitTree(root, 600, 500, mru, ["v1", "v2"]).folded).toEqual({ s2: ["s1"], v1: ["v2"] });
    expect(fitTree(root, 300, 500, mru, ["v1", "v2"]).folded).toEqual({ v1: ["v2", "s2", "s1"] });
  });

  it("measures a split beside the whole agent area, and which groups are on its edge", () => {
    const area: LayoutNode = { ...row(leaf("v1"), leaf("v2")), id: "area" };
    const root = row(area, leaf("s1"));
    expect(canSplitArea(root, ["v1", "v2"], "right", 1000, 500)).toBe(false);
    expect(canSplitArea(root, ["v1", "v2"], "right", 1200, 500)).toBe(true);
    expect(touchesEdge(area, "v1", "right")).toBe(false);
    expect(touchesEdge(area, "v2", "right")).toBe(true);
    expect(touchesEdge(area, "v1", "top")).toBe(true);
  });
});
