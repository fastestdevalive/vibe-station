import { describe, expect, it } from "vitest";
import { splitStableBlocks } from "./mdBlocks";

const join = (b: { stable: string[]; tail: string }) => b.stable.join("") + b.tail;

describe("splitStableBlocks", () => {
  it("splits finished top-level blocks; the concatenation is the source", () => {
    const src = "# Title\n\nFirst para.\n\nSecond para\ncontinues.\n\nTail being wri";
    const b = splitStableBlocks(src);
    expect(b.stable).toEqual(["# Title\n\n", "First para.\n\n", "Second para\ncontinues.\n\n"]);
    expect(b.tail).toBe("Tail being wri");
    expect(join(b)).toBe(src);
  });

  it("never splits inside a fence (blank lines in code)", () => {
    const src = "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter\n\nMore";
    const b = splitStableBlocks(src);
    expect(b.stable).toEqual(["Intro\n\n", "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n", "After\n\n"]);
    // A letter-started last line is a new block even before it is complete.
    expect(b.tail).toBe("More");
  });

  it("an open fence keeps everything after it in the tail", () => {
    const b = splitStableBlocks("Intro\n\n```\ncode\n\nmore code\n\nstill code\n");
    expect(b.stable).toEqual(["Intro\n\n"]);
  });

  it("never cuts before a list item, quote, table row or indented line (they can continue the block above)", () => {
    for (const next of ["- b", "* b", "+ b", "2. b", "3) b", "> q", "| x |", "    code", "\tcode"]) {
      const b = splitStableBlocks(`- a\n\n${next}\n\nPara\n\nTail`);
      expect(b.stable[0], next).toBe(`- a\n\n${next}\n\n`);
    }
  });

  it("needs the next line complete (\"1\" may still become \"1. item\")", () => {
    expect(splitStableBlocks("Para\n\n1").stable).toEqual([]);
    expect(splitStableBlocks("Para\n\n-").stable).toEqual([]);
    expect(splitStableBlocks("Para\n\nWor").stable).toEqual(["Para\n\n"]);
    expect(splitStableBlocks("Para\n\n1990 was a year\n").stable).toEqual(["Para\n\n"]);
  });

  it("does not split a source with link reference definitions or footnotes", () => {
    expect(splitStableBlocks("See [x].\n\nMore\n\n[x]: https://a.b\n").stable).toEqual([]);
    expect(splitStableBlocks("Note[^1].\n\nMore\n\n[^1]: foot\n").stable).toEqual([]);
  });

  it("does not split a source with a raw HTML block (blank lines inside it do not end it)", () => {
    expect(splitStableBlocks("Intro\n\n<div>\n\nInside\n\n</div>\n\nAfter").stable).toEqual([]);
  });
});
