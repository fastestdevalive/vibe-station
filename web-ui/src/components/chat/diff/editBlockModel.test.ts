import { describe, expect, it } from "vitest";
import type { ToolDiff } from "@/api/types";
import type { ToolCallEntry } from "../toolFormat";
import { classifyEdit, firstChangedLine, groupDiffsByPath, placeDiffs, hiddenLinesBetween, gapBetween, gapText, isFileEditTool, LONG_LINES } from "./editBlockModel";

const tool = (o: Partial<ToolCallEntry> = {}): ToolCallEntry => ({ id: "t1", toolName: "Edit", toolKind: "edit", ...o });
const diff = (o: Partial<ToolDiff> = {}): ToolDiff => ({ path: "/app/src/a.ts", oldText: "a\n", newText: "b\n", ...o });

describe("classifyEdit", () => {
  it("classifies a plain edit with counts", () => {
    const c = classifyEdit([diff()], tool());
    expect(c).toMatchObject({ kind: "edit", name: "a.ts", dir: "/app/src/", added: 1, removed: 1, lineCount: 2, collapsedByDefault: false, showFailedNote: false });
  });

  it("new: oldText absent, or empty from a write tool", () => {
    expect(classifyEdit([diff({ oldText: undefined })], tool()).kind).toBe("new");
    expect(classifyEdit([diff({ oldText: "" })], tool({ toolName: "Write" })).kind).toBe("new");
    expect(classifyEdit([diff({ oldText: "" })], tool()).kind).toBe("edit");
  });

  it("delete is collapsed by default", () => {
    const c = classifyEdit([diff({ newText: "" })], tool({ toolKind: "delete" }));
    expect(c.kind).toBe("delete");
    expect(c.collapsedByDefault).toBe(true);
  });

  it("rename carries the old name only when the path changed", () => {
    const moved = tool({ toolKind: "move", locations: [{ path: "/app/src/old.ts" }] });
    expect(classifyEdit([diff({ path: "/app/src/new.ts" })], moved)).toMatchObject({ kind: "rename", name: "new.ts", oldName: "old.ts" });
    const same = tool({ toolKind: "move", locations: [{ path: "/app/src/a.ts" }] });
    expect(classifyEdit([diff()], same).kind).not.toBe("rename");
  });

  it("binary: NUL in the text, no counts, collapsed", () => {
    const c = classifyEdit([diff({ newText: "ab\0cd" })], tool());
    expect(c).toMatchObject({ kind: "binary", lineCount: 0, collapsedByDefault: true });
    expect(c.added).toBeUndefined();
  });

  it("failed wins; the note shows only when there is no diff", () => {
    const failed = tool({ status: "failed" });
    expect(classifyEdit([diff()], failed)).toMatchObject({ kind: "failed", showFailedNote: false });
    expect(classifyEdit([], { ...failed, locations: [{ path: "/app/src/a.ts" }] })).toMatchObject({ kind: "failed", name: "a.ts", showFailedNote: true });
    expect(classifyEdit([diff()], tool({ result: { isError: true } })).kind).toBe("failed");
  });

  it("long: more rows than LONG_LINES", () => {
    const big = Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n") + "\n";
    expect(classifyEdit([diff({ oldText: "", newText: big })], tool({ toolName: "Write" })).lineCount).toBeGreaterThan(LONG_LINES);
  });

  it("CRLF-only change is a normal edit with equal counts", () => {
    const c = classifyEdit([diff({ oldText: "a\r\nb\r\n", newText: "a\nb\n" })], tool());
    expect(c.kind).toBe("edit");
    expect(c.added).toBe(c.removed);
  });

  it("omits counts when hunks are trimmed or omitted", () => {
    expect(classifyEdit([diff({ oldStart: 10, newStart: 10 })], tool()).added).toBeUndefined();
    const omitted = classifyEdit([diff({ newText: "(diff omitted — 214000 bytes)" })], tool());
    expect(omitted.added).toBeUndefined();
    expect(omitted.lineCount).toBe(0);
  });
});

describe("groupDiffsByPath / hiddenLinesBetween / isFileEditTool", () => {
  it("merges consecutive same-path diffs only", () => {
    const g = groupDiffsByPath([diff(), diff(), diff({ path: "/b.ts" }), diff()]);
    expect(g.map((x) => x.length)).toEqual([2, 1, 1]);
  });

  it("computes a hidden-lines gap only when both axes agree", () => {
    const a = diff({ oldText: "1\n2\n3\n", newText: "1\n2\n3\n", oldStart: 10, newStart: 10 });
    expect(hiddenLinesBetween(a, { ...a, oldStart: 20, newStart: 20 })).toBe(7);
    expect(hiddenLinesBetween(a, { ...a, oldStart: 20, newStart: 19 })).toBe(0);
  });

  it("gapBetween: count, none for touching, unknown when not certain", () => {
    const a = diff({ oldText: "1\n2\n3\n", newText: "1\n2\n3\n", oldStart: 10, newStart: 10 });
    expect(gapBetween(a, { ...a, oldStart: 20, newStart: 20 })).toBe(7);
    expect(gapBetween(a, { ...a, oldStart: 13, newStart: 13 })).toBe(0);
    expect(gapBetween(a, { ...a, oldStart: 20, newStart: 19 })).toBe("unknown");
    expect(gapBetween(diff(), diff())).toBe("unknown");
    expect(gapBetween(a, { ...a, path: "/other.ts" })).toBe(0);
    expect(gapText(38)).toBe("38 unchanged lines");
    expect(gapText(1)).toBe("1 unchanged line");
    expect(gapText("unknown")).toBe("⋯");
  });

  it("needs a mutation AND a known path", () => {
    expect(isFileEditTool(tool({ locations: [{ path: "/a.ts" }] }))).toBe(true);
    expect(isFileEditTool(tool())).toBe(false);
    expect(isFileEditTool(tool({ toolName: "Bash", toolKind: "execute", locations: [{ path: "/a" }] }))).toBe(false);
    expect(isFileEditTool(tool({ toolKind: "read", locations: [{ path: "/a.ts" }] }))).toBe(false);
  });
});

describe("placeDiffs / firstChangedLine (D1, D2)", () => {
  it("fills missing starts from the location line, never 1", () => {
    const placed = placeDiffs([diff(), diff({ oldText: "x\n", newText: "y\n" })], [
      { path: "/app/src/a.ts", line: 3 },
      { path: "/app/src/a.ts", line: 7 },
    ]);
    expect(placed.map((d) => d.newStart)).toEqual([3, 7]);
    expect(placed.map((d) => d.oldStart)).toEqual([3, 7]);
  });

  it("keeps explicit starts and ignores other paths / missing lines", () => {
    const explicit = diff({ oldStart: 5, newStart: 6 });
    expect(placeDiffs([explicit], [{ path: "/app/src/a.ts", line: 9 }])[0]).toBe(explicit);
    const plain = diff();
    expect(placeDiffs([plain], [{ path: "/other.ts", line: 9 }])[0]).toBe(plain);
    expect(placeDiffs([plain], [{ path: "/app/src/a.ts" }])[0]).toBe(plain);
  });

  it("first changed line skips leading context", () => {
    const d = diff({ oldText: "k\nold\n", newText: "k\nnew\n", oldStart: 54, newStart: 54 });
    expect(firstChangedLine([d])).toBe(55);
    expect(firstChangedLine([diff()])).toBe(1);
  });
});

describe("failed edit stats (D4)", () => {
  it("shows no counts for a failed edit", () => {
    const c = classifyEdit([diff()], tool({ status: "failed" }));
    expect(c.kind).toBe("failed");
    expect(c.added).toBeUndefined();
    expect(c.removed).toBeUndefined();
  });
});
