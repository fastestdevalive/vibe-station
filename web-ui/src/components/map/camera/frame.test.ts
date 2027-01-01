import { describe, expect, it } from "vitest";
import type { MapLayout, MapScene, Rect } from "../model/types";
import { frameTree } from "./frame";

const view = { w: 1000, h: 600 };
const layout = (box: Rect, bounds: Record<string, Rect> = {}) =>
  ({ box, bounds, mains: [{ x: 0, y: 0 }], nodes: {} }) as unknown as MapLayout;
const scene = { allAgents: [] } as unknown as MapScene;
/** The world area on screen. */
const seen = (c: { x: number; y: number; z: number }): Rect => ({
  x0: -c.x / c.z,
  y0: -c.y / c.z,
  x1: (view.w - c.x) / c.z,
  y1: (view.h - c.y) / c.z,
});

describe("framing the whole tree", () => {
  it("fits a tree that fits at the smallest zoom", () => {
    const cam = frameTree(layout({ x0: -1600, y0: -300, x1: 0, y1: 300 }), scene, view, false, null);
    expect(cam.z).toBeGreaterThan(0.5);
    const at = seen(cam);
    expect(at.x0).toBeLessThanOrEqual(-1600);
    expect(at.x1).toBeGreaterThanOrEqual(0);
  });

  it("else shows main's newest end with as many whole branches as fit", () => {
    const branch = (y0: number): Rect => ({ x0: -600, y0, x1: -100, y1: y0 + 150 });
    // Above main two branches far apart, below it three close together.
    const bounds = { a: branch(-1500), b: branch(-900), c: branch(100), d: branch(300), e: branch(500) };
    const cam = frameTree(layout({ x0: -4000, y0: -1500, x1: 100, y1: 700 }, bounds), scene, view, false, null);
    expect(cam.z).toBe(0.5);
    const at = seen(cam);
    expect(at.x1).toBeGreaterThanOrEqual(100);
    expect(at.y0).toBeLessThanOrEqual(0);
    expect(Object.values(bounds).filter((r) => r.y0 >= at.y0 && r.y1 <= at.y1)).toHaveLength(3);
  });
});
