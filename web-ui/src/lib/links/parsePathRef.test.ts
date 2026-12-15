import { describe, it, expect } from "vitest";
import { parsePathRef } from "./parsePathRef";

describe("parsePathRef", () => {
  it("parses line suffixes: :line:col, :10-20, #L10-L20, #L10-20; drops a reversed range", () => {
    expect(parsePathRef("src/a.rs:42:7")).toEqual({ path: "src/a.rs", line: 42, col: 7 });
    expect(parsePathRef("a.md#L10-L20")).toEqual({ path: "a.md", line: 10, endLine: 20 });
    expect(parsePathRef("a.rs:10-20")).toEqual({ path: "a.rs", line: 10, endLine: 20 });
    expect(parsePathRef("a.rs#L10-20")).toEqual({ path: "a.rs", line: 10, endLine: 20 });
    expect(parsePathRef("a.rs:20-10")).toEqual({ path: "a.rs", line: 20 });
    expect(parsePathRef("a.rs:10-10")).toEqual({ path: "a.rs", line: 10 });
  });

  it.each([
    ["plan.md.", "plan.md"], // trailing punctuation
    ["(see x/y.md),", "x/y.md"], // enclosures and leading words
    ["docs/My%20Plan%20(v2).md", "docs/My Plan (v2).md"], // percent-decoded
    ["src\\a.rs", "src/a.rs"], // Windows separators
    ["%E0%A4%A", "%E0%A4%A"], // a malformed escape is kept, never thrown
  ])("%s -> %s", (raw, path) => {
    expect(parsePathRef(raw)).toEqual({ path });
  });
});
