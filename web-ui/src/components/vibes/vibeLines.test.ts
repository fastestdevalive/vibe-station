import { describe, expect, it } from "vitest";
import { VIBE_ICON_KEYS } from "@/api/types";
import { LINE_ART, LINE_KEYS, lineOf } from "./vibeLines";

describe("lineOf", () => {
  it("gives every server icon key a drawing, and keeps a drawn key's own", () => {
    for (const key of VIBE_ICON_KEYS) expect(LINE_ART[lineOf(key)!]).toBeDefined();
    for (const key of LINE_KEYS) expect(lineOf(key)).toBe(key);
    expect(lineOf("not-a-bot")).toBeNull();
  });
});
