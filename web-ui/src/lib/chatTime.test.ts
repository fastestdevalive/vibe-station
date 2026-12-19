import { describe, it, expect } from "vitest";
import { formatChatTime, formatWorkedDuration } from "./chatTime";

describe("formatChatTime", () => {
  const now = new Date(2026, 11, 18, 15, 0, 0);
  it("today shows time only; earlier adds the date", () => {
    const today = formatChatTime(new Date(2026, 11, 18, 14, 41).toISOString(), now)!;
    expect(today.label).toMatch(/2:41/);
    expect(today.label).not.toMatch(/Dec/);
    const earlier = formatChatTime(new Date(2026, 11, 17, 14, 41).toISOString(), now)!;
    expect(earlier.label).toMatch(/Dec/);
    expect(earlier.label).toMatch(/17/);
    expect(earlier.full).toMatch(/:\d\d:\d\d|\d:\d\d/);
  });
  it("returns null for missing/invalid", () => {
    expect(formatChatTime(undefined)).toBeNull();
    expect(formatChatTime("nope")).toBeNull();
  });
});

describe("formatWorkedDuration", () => {
  it("formats s / m s / h m", () => {
    expect(formatWorkedDuration(200)).toBe("1s");
    expect(formatWorkedDuration(45_000)).toBe("45s");
    expect(formatWorkedDuration(192_000)).toBe("3m 12s");
    expect(formatWorkedDuration(3_900_000)).toBe("1h 5m");
  });
});
