import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { chooseCutIndex, type CutRow } from "./transcriptCut";

interface Case {
  name: string;
  rows: (CutRow & { logSeq: number })[];
  f: number;
  h: number;
  expected: number;
}

const { cases } = JSON.parse(
  readFileSync(resolve(__dirname, "../../../rust/vst-store/tests/fixtures/transcript_cut_cases.json"), "utf8"),
) as { cases: Case[] };

describe("chooseCutIndex (shared fixture)", () => {
  it.each(cases)("$name", ({ rows, f, h, expected }) => {
    const index = (seq: number) => rows.findIndex((r) => r.logSeq === seq);
    expect(rows[chooseCutIndex(rows, index(f), index(h))]!.logSeq).toBe(expected);
  });
});
