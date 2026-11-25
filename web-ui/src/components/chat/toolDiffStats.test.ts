import { describe, expect, it } from "vitest";
import { summarizeToolDiffs } from "./toolDiffStats";
import type { ToolDiff } from "@/api/types";

describe("summarizeToolDiffs", () => {
  it("counts mixed hunks (additions and deletions)", () => {
    const diffs: ToolDiff[] = [
      { path: "/a.ts", oldText: "line1\nline2\nline3\n", newText: "line1\nline2-changed\nline4\n" },
    ];
    expect(summarizeToolDiffs(diffs)).toEqual({
      additions: 2,
      deletions: 2,
      untracked: false,
    });
  });

  it("treats write-only (empty oldText) as untracked with additions only", () => {
    const diffs: ToolDiff[] = [
      { path: "/new.ts", oldText: "", newText: "one\ntwo\nthree\n" },
    ];
    expect(summarizeToolDiffs(diffs)).toEqual({
      additions: 3,
      deletions: 0,
      untracked: true,
    });
  });

  it("aggregates multiple hunks on the same file", () => {
    const diffs: ToolDiff[] = [
      { path: "/a.ts", oldText: "a\n", newText: "A\n" },
      { path: "/a.ts", oldText: "b\n", newText: "b\nc\n" },
    ];
    expect(summarizeToolDiffs(diffs)).toEqual({
      additions: 2,
      deletions: 1,
      untracked: false,
    });
  });

  it("returns null for size-capped placeholder diffs", () => {
    const diffs: ToolDiff[] = [
      { path: "/a.ts", oldText: "a\n", newText: "(diff omitted — 24006 bytes)" },
    ];
    expect(summarizeToolDiffs(diffs)).toBeNull();
  });

  it("returns null when there is no net change", () => {
    const diffs: ToolDiff[] = [
      { path: "/a.ts", oldText: "same\n", newText: "same\n" },
    ];
    expect(summarizeToolDiffs(diffs)).toBeNull();
  });
});