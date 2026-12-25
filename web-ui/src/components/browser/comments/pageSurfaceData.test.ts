import { describe, expect, it } from "vitest";
import { isHiddenIn } from "./pageSurfaceData";

describe("isHiddenIn", () => {
  const frame = { x: 0, y: 100, width: 390, height: 200 };
  const at = (y: number, height: number) => ({ x: 10, y, width: 50, height });

  it("is true for a thing cut off or below the frame, false for one in full view", () => {
    expect(isHiddenIn(at(120, 40), frame)).toBe(false);
    expect(isHiddenIn(at(290, 40), frame)).toBe(true);
    expect(isHiddenIn(at(350, 20), frame)).toBe(true);
  });

  it("leaves a thing taller than the frame while it fills half of it", () => {
    expect(isHiddenIn(at(0, 900), frame)).toBe(false);
    expect(isHiddenIn(at(280, 900), frame)).toBe(true);
  });
});
