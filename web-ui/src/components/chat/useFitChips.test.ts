import { describe, expect, it } from "vitest";
import { fitCount } from "./useFitChips";

describe("fitCount", () => {
  it("returns 0 for no chips", () => {
    expect(fitCount([], 500, 4, 30)).toBe(0);
  });
  it("shows all chips when they fit, without reserving the +N chip", () => {
    expect(fitCount([100, 100, 100], 308, 4, 40)).toBe(3);
    expect(fitCount([100, 100, 100], 308, 4, 400)).toBe(3);
  });
  it("reserves room for +N when some do not fit", () => {
    // 100 + 4 + 100 = 204; +4 +40 = 248 <= 250 -> 2 fit; 3rd would overflow
    expect(fitCount([100, 100, 100], 250, 4, 40)).toBe(2);
    // with a wider +N chip only one fits
    expect(fitCount([100, 100, 100], 250, 4, 60)).toBe(1);
  });
  it("shows zero chips when not even one fits beside +N (count form)", () => {
    expect(fitCount([300, 100], 100, 4, 40)).toBe(0);
    expect(fitCount([300], 0, 4, 40)).toBe(0);
  });
  it("is monotonic in available width", () => {
    const widths = [80, 90, 70, 120, 60];
    let prev = 0;
    for (let a = 0; a <= 600; a += 10) {
      const n = fitCount(widths, a, 4, 36);
      expect(n).toBeGreaterThanOrEqual(prev);
      prev = n;
    }
    expect(fitCount(widths, 1000, 4, 36)).toBe(5);
  });
});
