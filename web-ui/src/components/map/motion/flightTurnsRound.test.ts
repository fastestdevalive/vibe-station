import { describe, expect, it } from "vitest";
import { aim, flightTiming, restingSpring, stepSpring, type Spring } from "./fly";

const DT = 1 / 60;
function run(s: Spring, from: number, frames: number): number {
  let t = from;
  for (let i = 0; i < frames; i++) {
    t += DT * 1000;
    stepSpring(s, t, DT);
  }
  return t;
}

describe("a flight between Tabs and the map", () => {
  it("waits its turn, then arrives without overshooting", () => {
    const s = restingSpring(0);
    aim(s, 1, 8.3, 100, 0);
    expect(stepSpring(s, 50, DT)).toBe(true);
    expect(s.k).toBe(0);
    let t = 100;
    let moving = true;
    let max = 0;
    for (let i = 0; moving && i < 600; i++) {
      t += DT * 1000;
      moving = stepSpring(s, t, DT);
      max = Math.max(max, s.k);
    }
    expect(moving).toBe(false);
    expect(s).toMatchObject({ k: 1, v: 0 });
    expect(max).toBeLessThanOrEqual(1);
  });

  it("turns round at once, carrying its speed, and settles back", () => {
    const s = restingSpring(0);
    aim(s, 1, 8.3, 0, 0);
    let t = run(s, 0, 8);
    const { k, v } = s;
    expect(v).toBeGreaterThan(0);

    aim(s, 0, 8.8, 300, t);
    expect(s).toMatchObject({ k, v, at: t });
    // Still going the old way for a moment, without a jump.
    t = run(s, t, 1);
    expect(s.k).toBeGreaterThan(k);
    expect(s.k - k).toBeLessThan(v * DT);
    expect(s.v).toBeLessThan(v);

    run(s, t, 600);
    expect(s).toMatchObject({ k: 0, v: 0 });
  });

  it("sends panes first and staggers rows", () => {
    expect(flightTiming("pane", 0, 1).wait).toBeLessThan(flightTiming("row", 1, 1).wait);
    expect(flightTiming("row", 2, 0).wait).toBeGreaterThan(flightTiming("row", 1, 0).wait);
  });
});
