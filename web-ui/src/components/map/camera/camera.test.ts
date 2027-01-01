import { describe, expect, it } from "vitest";
import { clampZoom, fitBox, homeCamera, zoomAt, ZOOM_MAX, ZOOM_MIN } from "./camera";

describe("map camera math", () => {
  it("has one smallest zoom, 0.5, for every way of zooming", () => {
    expect(ZOOM_MIN).toBe(0.5);
    expect(clampZoom(0.01)).toBe(ZOOM_MIN);
    expect(zoomAt({ x: 0, y: 0, z: 0.55, home: false }, 0.1, 0, 0).z).toBe(ZOOM_MIN);
    expect(fitBox({ x0: -9000, y0: -4000, x1: 0, y1: 4000 }, { w: 800, h: 600 }, false).z).toBe(ZOOM_MIN);
    expect(clampZoom(5)).toBe(ZOOM_MAX);
    expect(clampZoom(0.8)).toBe(0.8);
  });

  it("zoomAt keeps the pointer world coordinate invariant", () => {
    const cam = { x: 120, y: 80, z: 0.5, home: false };
    const mx = 400;
    const my = 300;
    const worldXBefore = (mx - cam.x) / cam.z;
    const worldYBefore = (my - cam.y) / cam.z;

    const next = zoomAt(cam, 1.25, mx, my);
    const worldXAfter = (mx - next.x) / next.z;
    const worldYAfter = (my - next.y) / next.z;

    expect(worldXAfter).toBeCloseTo(worldXBefore, 6);
    expect(worldYAfter).toBeCloseTo(worldYBefore, 6);
    expect(next.home).toBe(false);
  });

  it("fitBox fits the bounding box inside the viewport capped at 1.05", () => {
    const small = fitBox({ x0: 0, y0: 0, x1: 200, y1: 100 }, { w: 1200, h: 800 }, false);
    expect(small.z).toBe(1.05);

    const large = fitBox({ x0: -2000, y0: -500, x1: 600, y1: 500 }, { w: 1000, h: 600 }, false);
    expect(large.z).toBeGreaterThanOrEqual(ZOOM_MIN);
    expect(large.z).toBeLessThan(1.05);
  });

  it("homeCamera keeps min zoom 0.55 on wide and anchors newest end when wider than viewport", () => {
    const cam = homeCamera({ x0: -3000, y0: -200, x1: 400, y1: 200 }, { w: 1000, h: 700 }, false, "project");
    expect(cam.z).toBeGreaterThanOrEqual(0.55);
    expect(cam.home).toBe(true);
    expect(cam.x).toBeCloseTo(1000 - 36 - 400 * cam.z, 4);
  });
});
