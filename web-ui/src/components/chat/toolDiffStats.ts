import type { ToolDiff } from "@/api/types";
import { summarizeDiffLines } from "@/preview/diffParser";
import { diffLinesToHunks } from "@/preview/diffFromTexts";
import { omittedDiffBytes } from "./toolFormat";

export interface ToolDiffStats {
  additions: number;
  deletions: number;
  /** Every hunk has empty/missing `oldText` — new or untracked file. */
  untracked: boolean;
}

/** Aggregate `+N`/`-N` line counts across structured tool diffs. */
export function summarizeToolDiffs(diffs: ToolDiff[]): ToolDiffStats | null {
  let additions = 0;
  let deletions = 0;
  let counted = false;
  let hasAnyOldText = false;

  for (const diff of diffs) {
    if (omittedDiffBytes(diff) !== null) continue;

    const oldText = diff.oldText ?? "";
    if (oldText.length > 0) hasAnyOldText = true;

    const hunks = diffLinesToHunks(oldText, diff.newText, diff.oldStart ?? 1, diff.newStart ?? 1);
    const stats = summarizeDiffLines(hunks);
    additions += stats.additions;
    deletions += stats.deletions;
    counted = true;
  }

  if (!counted || (additions === 0 && deletions === 0)) return null;

  return { additions, deletions, untracked: !hasAnyOldText };
}