import { describe, expect, it } from "vitest";
import { toolFileTarget } from "./toolPathHints";

describe("toolFileTarget", () => {
  it("claude Read: raw file_path, 1-based offset + limit -> a range", () => {
    expect(toolFileTarget({ toolName: "Read", toolInput: { file_path: "/w/a.ts", offset: 10, limit: 11 } })).toEqual({
      path: "/w/a.ts",
      line: 10,
      endLine: 20,
    });
  });

  it("Read without offset: path only", () => {
    expect(toolFileTarget({ toolName: "Read", toolInput: { file_path: "a.ts", limit: 50 } })).toEqual({ path: "a.ts" });
  });

  it("locations[0].line wins for the start line; no table range without a matching offset", () => {
    expect(toolFileTarget({ toolName: "Read", toolInput: {}, locations: [{ path: "/w/a.ts", line: 7 }] })).toEqual({
      path: "/w/a.ts",
      line: 7,
    });
    expect(
      toolFileTarget({ toolName: "Read", toolInput: { file_path: "/w/a.ts", offset: 10, limit: 5 }, locations: [{ path: "/w/a.ts", line: 3 }] }),
    ).toEqual({ path: "/w/a.ts", line: 3 });
  });

  it("unknown tool: path from common keys and the location start line only, never a range", () => {
    expect(toolFileTarget({ toolName: "mystery", toolInput: { filePath: "a.ts", offset: 10, limit: 5 }, locations: [{ path: "a.ts", line: 4 }] })).toEqual({
      path: "a.ts",
      line: 4,
    });
  });

  it("no path anywhere -> null", () => {
    expect(toolFileTarget({ toolName: "Read", toolInput: { command: "ls" } })).toBeNull();
  });
});
