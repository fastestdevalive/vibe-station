import { describe, expect, it } from "vitest";
import { commentJumpLine } from "./text/textJump";
import { countsByPath } from "./data/commentSelectors";
import { rowComments } from "./text/rowComment";
import { currentTarget } from "./surface/describe";
import { buildGroups } from "./list/model";
import { makeThread } from "./testThreads";

describe("a commented file that was renamed", () => {
  // `target` stays as created; `key` is where the file is now.
  const moved = makeThread({ key: "src/new.ts", target: { path: "src/old.ts" } });

  it("shows its rows, counts and heading under the new path", () => {
    expect(rowComments([moved], "src/new.ts")).toHaveLength(1);
    expect(rowComments([moved], "src/old.ts")).toHaveLength(0);
    expect([...countsByPath([moved], []).keys()]).toEqual(["src/new.ts"]);
    expect(buildGroups([moved], [])[0]).toMatchObject({ name: "new.ts", folder: "src" });
    expect(currentTarget(moved)).toMatchObject({ path: "src/new.ts" });
  });
});

it("a comment is labelled with the line its text moved to", () => {
  const at = { target: { lines: { start: 2, end: 2 } } };
  expect(currentTarget(makeThread({ ...at, anchor: { state: "anchored", lines: { start: 3, end: 3 } } }))).toMatchObject({ lines: { start: 3, end: 3 } });
  expect(currentTarget(makeThread({ ...at, anchor: { state: "outdated" } }))).toMatchObject({ lines: { start: 2, end: 2 } });
});

describe("jumping to a comment", () => {
  it("prefers the re-anchored line, else the last known one, clamped to the file", () => {
    const at = { target: { lines: { start: 40, end: 40 } } };
    expect(commentJumpLine(makeThread({ ...at, anchor: { state: "anchored", lines: { start: 7, end: 7 } } }))).toBe(7);
    expect(commentJumpLine(makeThread({ ...at, anchor: { state: "outdated" } }))).toBe(40);
    expect(commentJumpLine(makeThread({ ...at, anchor: { state: "outdated" } }), 12)).toBe(12);
  });
});
