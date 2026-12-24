import { describe, expect, it } from "vitest";
import { VIBE_ICON_KEYS } from "@/api/types";
import { LINE_ART } from "./vibeLines";

describe("LINE_ART", () => {
  it("draws every icon key differently", () => {
    expect(new Set(VIBE_ICON_KEYS.map((key) => LINE_ART[key].svg)).size).toBe(VIBE_ICON_KEYS.length);
  });
});
