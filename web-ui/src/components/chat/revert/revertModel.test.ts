import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "@/preview/diffParser";
import type { RevertFile } from "@/api/types";
import { carryTicks, defaultTicks, holdsMessage, rowWords, totals, type RevertMode, diffPatch } from "./revertModel";

const file = (
  path: string,
  verdict: RevertFile["verdict"],
  change: RevertFile["change"] = "modified",
): RevertFile => ({ path, verdict, change, additions: 2, deletions: 1 });

describe("revertModel", () => {
  it.each<[RevertMode, RevertFile["verdict"], RevertFile["change"], string, string]>([
    ["revert", "clean", "modified", "Revert", "Left as is"],
    ["revert", "clean", "created", "Revert, deletes this new file", "Left as is"],
    ["revert", "keeps_others", "modified", "Revert, keeps others' edits", "Left as is"],
    ["revert", "conflict", "modified", "Conflict, overwrites others' edits", "Conflict, left as is. Tick to overwrite"],
    ["revert", "unknown", "modified", "Also changed by a script or someone else, reverts that too", "Also changed by a script or someone else, left as is. Tick to revert"],
    ["revert", "unknown", "created", "Also changed by a script or someone else, deletes this file", "Also changed by a script or someone else, left as is. Tick to revert"],
    ["undo", "clean", "modified", "Restore", "Left as is"],
    ["undo", "clean", "created", "Restore, brings this file back", "Left as is"],
    ["undo", "edited", "modified", "Edited since the revert, will be replaced", "Edited since the revert, will be kept"],
  ])("%s %s %s row words", (mode, verdict, change, ticked, unticked) => {
    expect(rowWords(mode, file("a", verdict, change), true)).toBe(ticked);
    expect(rowWords(mode, file("a", verdict, change), false)).toBe(unticked);
  });

  it("ticks only safe rows by default and totals the ticked ones", () => {
    const files = (["clean", "keeps_others", "conflict", "unknown", "edited"] as const).map((v) => file(v, v));
    const ticks = defaultTicks(files);
    expect([...ticks]).toEqual(["clean", "keeps_others"]);
    expect(totals(files, ticks)).toEqual({ count: 2, additions: 4, deletions: 2 });
  });

  it("keeps ticks of unchanged rows after the list changed", () => {
    const before = [file("a", "clean"), file("b", "conflict"), file("c", "clean")];
    const after = [file("a", "clean"), file("b", "conflict"), file("c", "conflict"), file("d", "clean")];
    expect([...carryTicks(before, new Set(["b", "c"]), after)]).toEqual(["b", "d"]);
  });

  it("knows whether the composer still holds the returned message", () => {
    const attachment = { id: "u1", name: "a.png", path: "/a", size: 1, mime: "image/png" };
    const message = { text: "hi", mentions: [], attachments: [attachment] };
    expect(holdsMessage({ text: "hi", attachments: [attachment] }, message)).toBe(true);
    expect(holdsMessage({ text: "hi", attachments: [] }, message)).toBe(true);
    expect(holdsMessage({ text: "hi!", attachments: [] }, message)).toBe(false);
    expect(holdsMessage({ text: "hi", attachments: [{ ...attachment, id: "u2" }] }, message)).toBe(false);
  });
});

describe("diffPatch", () => {
  it("keeps only the changed parts, with their line numbers", () => {
    const before = Array.from({ length: 60 }, (_, i) => (i === 8 ? "" : `line ${i + 1}`));
    const after = [...before];
    after[9] = "changed 10";
    after.splice(49, 0, "inserted");
    const hunks = parseUnifiedDiff(
      diffPatch("a.txt", `${before.join("\n")}\n`, `${after.join("\n")}\n`) ?? "",
    );
    expect(hunks.map((h) => [h.lines[0]?.oldLineNumber, h.lines[0]?.newLineNumber, h.lines.length])).toEqual([
      [7, 7, 8],
      [47, 47, 7],
    ]);
    // The blank context line does not end its hunk.
    expect(hunks[0]?.lines[2]).toMatchObject({ type: "context", content: "", oldLineNumber: 9 });
  });
});
