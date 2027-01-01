import { describe, expect, it } from "vitest";
import { apiErrorRaw, apiErrorText } from "./apiErrorText";

describe("apiErrorText", () => {
  it("unwraps the daemon's { error } body", () => {
    expect(apiErrorText(new Error('{"error":"fire_at must be in the future"}'))).toBe("fire_at must be in the future");
  });
  it("passes plain messages through and falls back when empty", () => {
    expect(apiErrorText(new Error("Network down"))).toBe("Network down");
    expect(apiErrorText(undefined, "nope")).toBe("nope");
  });
  it("words a known code and still exposes it raw", () => {
    const err = new Error('{"error":"dir_not_found"}');
    expect(apiErrorText(err)).toBe("That folder is gone from disk.");
    expect(apiErrorRaw(err)).toBe("dir_not_found");
  });
});

describe("a refused change of lead", () => {
  it.each(["parent_cycle", "parent_invalid", "session_archived", "session_not_found"])("says %s in words", (code) => {
    const text = apiErrorText(new Error(JSON.stringify({ error: code })));
    expect(text).not.toContain("_");
    expect(text.endsWith(".")).toBe(true);
  });
});
