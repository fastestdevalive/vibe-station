import { describe, expect, it } from "vitest";
import { mergePins, pinPosition } from "./pins";
import { placeBox } from "./placement";

const box = { w: 320, h: 180 };
const tab = { w: 900, h: 700 };

describe("placeBox", () => {
  it.each([
    ["below when it fits", { x: 100, y: 100, w: 200, h: 40 }, "below"],
    ["above when the target is low", { x: 100, y: 600, w: 200, h: 40 }, "above"],
    ["right when the target is tall", { x: 100, y: 40, w: 200, h: 620 }, "right"],
    ["left when only that is free", { x: 600, y: 40, w: 200, h: 620 }, "left"],
  ])("%s", (_, target, side) => {
    const p = placeBox(target, box, tab)!;
    expect(p.side).toBe(side);
    const covers = p.x < target.x + target.w && p.x + box.w > target.x && p.y < target.y + target.h && p.y + box.h > target.y;
    expect(covers).toBe(false);
  });

  it("docks when nothing fits or the tab is small", () => {
    expect(placeBox({ x: 10, y: 10, w: 880, h: 680 }, box, tab)).toBeNull();
    expect(placeBox({ x: 10, y: 10, w: 20, h: 20 }, box, { w: 359, h: 700 })).toBeNull();
    expect(placeBox({ x: 10, y: 10, w: 20, h: 20 }, box, { w: 900, h: 419 })).toBeNull();
  });
});

describe("pinPosition", () => {
  it("sits outside the mark, and in the corner when the mark fills the surface", () => {
    expect(pinPosition({ x: 100, y: 100, w: 100, h: 30 }, tab)).toEqual({ x: 220, y: 112 });
    expect(pinPosition({ x: 0, y: 0, w: 900, h: 700 }, tab)).toEqual({ x: 885, y: 15 });
  });
});

describe("mergePins", () => {
  it("puts the pins of selected text in the margin of their line, joined when the line is the same", () => {
    const items = [
      { item: "a", box: { x: 100, y: 100, w: 80, h: 18 }, margin: true },
      { item: "same line", box: { x: 300, y: 100, w: 80, h: 18 }, margin: true },
      { item: "three lines", box: { x: 24, y: 200, w: 600, h: 72 }, margin: true },
    ];
    expect(mergePins(items, tab)).toEqual([
      { x: 883, y: 109, items: ["a", "same line"] },
      { x: 883, y: 212, items: ["three lines"] },
    ]);
  });

  it("draws no pin for a target scrolled off the surface, and keeps the corner for one that fills it", () => {
    const items = [
      { item: "above", box: { x: 100, y: -200, w: 100, h: 30 } },
      { item: "point below", box: { x: 100, y: 900, w: 0, h: 0 } },
      { item: "whole", box: { x: 0, y: 0, w: 900, h: 700 } },
    ];
    expect(mergePins(items, tab)).toEqual([{ x: 885, y: 15, items: ["whole"] }]);
  });
});
