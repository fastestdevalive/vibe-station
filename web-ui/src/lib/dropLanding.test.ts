import { describe, expect, it } from "vitest";
import type { LayoutNode } from "@/lib/tiling";
import { landing, tileBox } from "./dropLanding";

const leaf = (id: string): LayoutNode => ({ id: `leaf-${id}`, type: "leaf", tileId: id });
const row = (...ids: string[]): LayoutNode => ({
  id: "s",
  type: "split",
  axis: "row",
  children: ids.map(leaf),
  sizes: ids.map(() => 1 / ids.length),
});
const BOX = { left: 0, top: 0, width: 1004, height: 600 };
const lands = (root: LayoutNode, at: Parameters<typeof landing>[1]) => {
  const l = landing(root, at);
  return tileBox(l.root, l.tile, BOX);
};

describe("landing", () => {
  it("counts the room a closing split gives back", () => {
    const two = row("a", "b");
    expect(lands(two, { target: "b", side: "right", from: "a" })).toEqual({ left: 504, top: 0, width: 500, height: 600 });
    expect(lands(two, { target: "b", side: "bottom", from: "a" })).toEqual({ left: 0, top: 302, width: 1004, height: 298 });
    expect(lands(two, { target: "b", side: "center", from: "a" })).toEqual(BOX);
    // Nothing closes: half of the split under the pointer.
    expect(lands(two, { target: "b", side: "right" })).toMatchObject({ left: 755, width: 249 });
  });
});
