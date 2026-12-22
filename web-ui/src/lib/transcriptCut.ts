import type { NormalizedEvent } from "@/api/types";

/** The fields of an event the start chooser reads. */
export type CutRow = Pick<NormalizedEvent, "kind" | "turnId" | "toolId" | "parentToolUseId" | "silent" | "superseded">;

const CONTENT_KINDS: ReadonlySet<NormalizedEvent["kind"]> = new Set([
  "user",
  "text",
  "thinking",
  "tool_use",
  "tool_result",
  "error",
  "session_break",
]);

/**
 * Where a cut window starts, as an index into `rows` within the zone `[f, h]`
 * (inclusive, `f <= h < rows.length`). First match wins: the lowest non-silent
 * `user` row; the lowest top-level text-run start; the lowest top-level
 * `tool_use`; else `f`. The last two never split a tool pair. Superseded rows
 * are ignored. Mirrors the daemon's `choose_cut_start`; both run the shared
 * fixture `transcript_cut_cases.json`.
 */
export function chooseCutIndex(rows: readonly CutRow[], f: number, h: number): number {
  // prevContent[i] = the nearest content row before i.
  const prevContent: (CutRow | undefined)[] = [];
  // useIdx[i] = for a result, the nearest earlier tool_use of its toolId (-1 = not in rows).
  const useIdx: number[] = [];
  const lastUse = new Map<string, number>();
  let last: CutRow | undefined;
  rows.forEach((row, i) => {
    prevContent[i] = last;
    useIdx[i] = Infinity;
    if (row.superseded) return;
    if (row.toolId) {
      if (row.kind === "tool_use") lastUse.set(row.toolId, i);
      else if (row.kind === "tool_result") useIdx[i] = lastUse.get(row.toolId) ?? -1;
    }
    if (CONTENT_KINDS.has(row.kind)) last = row;
  });
  // minUse[c] < c ⇔ some result at or after c has its tool_use before c.
  const minUse: number[] = [];
  let min = Infinity;
  for (let i = rows.length - 1; i >= 0; i--) {
    min = Math.min(min, useIdx[i]!);
    minUse[i] = min;
  }

  let textStart = -1;
  let toolStart = -1;
  for (let c = f; c <= h; c++) {
    const row = rows[c]!;
    if (row.superseded) continue;
    if (row.kind === "user" && !row.silent) return c;
    if (row.parentToolUseId || minUse[c]! < c) continue;
    if (row.kind === "text" && textStart < 0) {
      const prev = prevContent[c];
      if (prev && !(prev.kind === "text" && (prev.turnId ?? null) === (row.turnId ?? null))) textStart = c;
    } else if (row.kind === "tool_use" && toolStart < 0) {
      toolStart = c;
    }
  }
  if (textStart >= 0) return textStart;
  return toolStart >= 0 ? toolStart : f;
}
