/**
 * Pure model for an edit block (Decision 14): groups a tool's diffs into
 * (tool, path) units and classifies each one for the header/tag/body rules.
 * No React, no I/O.
 */
import type { ToolDiff } from "@/api/types";
import { countLines, diffLinesToHunks } from "@/preview/diffFromTexts";
import {
  extractFilePath,
  extractToolDiffs,
  isWriteToolName,
  looksBinary,
  omittedDiffBytes,
  splitPath,
  type ToolCallEntry,
} from "../toolFormat";

/** A block longer than this many rows shows only `SHOWN_LINES` until expanded. */
export const LONG_LINES = 24;
export const SHOWN_LINES = 14;
/** A group with more files than this shows "Show N more files". */
export const MAX_GROUP_FILES = 6;

export type EditKind = "edit" | "new" | "delete" | "rename" | "binary" | "failed";

export interface EditClass {
  kind: EditKind;
  name: string;
  dir: string;
  /** Rename only: the old base name (header reads `old -> new`). */
  oldName?: string;
  /** Omitted when any hunk is trimmed/omitted (the counts would be fiction). */
  added?: number;
  removed?: number;
  /** Rendered diff rows across the block. */
  lineCount: number;
  collapsedByDefault: boolean;
  /** Failed with nothing to show: "The file was not changed". */
  showFailedNote: boolean;
}

/** Consecutive diffs of one tool with the same path form ONE block. */
export function groupDiffsByPath(diffs: ToolDiff[]): ToolDiff[][] {
  const out: ToolDiff[][] = [];
  for (const d of diffs) {
    const last = out[out.length - 1];
    if (last && last[0]!.path === d.path) last.push(d);
    else out.push([d]);
  }
  return out;
}

/** Row count of one diff (0 for an omitted placeholder). */
export function diffRowCount(diff: ToolDiff): number {
  if (omittedDiffBytes(diff) !== null) return 0;
  return diffLinesToHunks(diff.oldText ?? "", diff.newText, diff.oldStart ?? 1, diff.newStart ?? 1).reduce(
    (n, h) => n + h.lines.length,
    0,
  );
}

/**
 * Omitted line count between two consecutive hunks of the SAME file: the server
 * trimmed a whole-file edit diff into hunks and dropped everything between
 * them. Both axes must agree, otherwise no gap is shown (never a made-up number).
 */
export function hiddenLinesBetween(prev: ToolDiff, next: ToolDiff): number {
  if (prev.path !== next.path) return 0;
  if (prev.oldText === undefined || omittedDiffBytes(prev) !== null) return 0;
  if (prev.oldStart == null || prev.newStart == null || next.oldStart == null || next.newStart == null) return 0;
  const hiddenOld = next.oldStart - (prev.oldStart + countLines(prev.oldText ?? ""));
  const hiddenNew = next.newStart - (prev.newStart + countLines(prev.newText));
  return hiddenOld === hiddenNew && hiddenNew > 0 ? hiddenNew : 0;
}

/**
 * What the muted separator between two consecutive diffs of one file says:
 * `0` = no row (different files, touching hunks, or an omitted placeholder),
 * a positive number = that many unchanged lines, `"unknown"` = a cut whose size
 * is not certain (missing or disagreeing line numbers): the row reads only "⋯".
 * Always computed from the ORIGINAL starts, never the `placeDiffs` ones.
 */
export function gapBetween(prev: ToolDiff, next: ToolDiff): number | "unknown" {
  if (prev.path !== next.path) return 0;
  if (omittedDiffBytes(prev) !== null || omittedDiffBytes(next) !== null) return 0;
  if (prev.oldStart == null || prev.newStart == null || next.oldStart == null || next.newStart == null) return "unknown";
  const hiddenOld = next.oldStart - (prev.oldStart + countLines(prev.oldText ?? ""));
  const hiddenNew = next.newStart - (prev.newStart + countLines(prev.newText));
  if (hiddenOld !== hiddenNew || hiddenNew < 0) return "unknown";
  return hiddenNew;
}

/** The separator's wording: "38 unchanged lines", "1 unchanged line", or "⋯". */
export function gapText(gap: number | "unknown"): string {
  return gap === "unknown" ? "⋯" : `${gap} unchanged line${gap === 1 ? "" : "s"}`;
}

/**
 * D1: a diff with no explicit hunk start takes the tool's reported
 * `locations[i].line` (the ACP start line) instead of defaulting to 1. The
 * location at the diff's own index wins when its path matches, else the first
 * location with the same path. Diffs that already carry a start are untouched.
 * Used for RENDERING only: counts and hidden-line gaps keep the raw diffs, so a
 * location line is never mistaken for a server trim.
 */
export function placeDiffs(
  diffs: ToolDiff[],
  locations: { path: string; line?: number }[] | undefined,
): ToolDiff[] {
  if (!locations || locations.length === 0) return diffs;
  return diffs.map((d, i) => {
    if (d.oldStart != null || d.newStart != null) return d;
    const at = locations[i];
    const loc = at && at.path === d.path && at.line != null ? at : locations.find((l) => l.path === d.path && l.line != null);
    const line = loc?.line;
    if (line == null || !Number.isFinite(line) || line < 1) return d;
    return { ...d, oldStart: line, newStart: line };
  });
}

/** D2: new-file line of the first changed row of `diffs` (real line, never a blind 1). */
export function firstChangedLine(diffs: ToolDiff[]): number {
  for (const d of diffs) {
    if (omittedDiffBytes(d) !== null) continue;
    for (const h of diffLinesToHunks(d.oldText ?? "", d.newText, d.oldStart ?? 1, d.newStart ?? 1)) {
      for (const l of h.lines) {
        if (l.type === "context") continue;
        return l.newLineNumber ?? Math.max(1, (l.oldLineNumber ?? 1) + (d.newStart ?? 1) - (d.oldStart ?? 1));
      }
    }
  }
  return diffs[0]?.newStart ?? 1;
}

/** Path a file-editing tool targets, even before any diff has arrived. */
export function editTargetPath(tool: ToolCallEntry, diffs?: ToolDiff[]): string | undefined {
  return (diffs ?? extractToolDiffs(tool))?.[0]?.path ?? tool.locations?.[0]?.path ?? extractFilePath(tool.toolInput);
}

/** A tool that mutates a file AND whose target path is already known. */
export function isFileEditTool(tool: ToolCallEntry): boolean {
  // The name check is load-bearing: a shell tool whose adapter omits `toolKind`
  // can still carry structured diffs (ToolRunSummary.test pins this), and must
  // stay in the collapsed non-edit summary rather than become an edit block.
  const name = tool.toolName.toLowerCase();
  if (name === "bash" || name === "terminal" || tool.toolKind === "execute") return false;
  if (tool.toolKind === "read" || tool.toolKind === "search" || tool.toolKind === "fetch" || tool.toolKind === "think") return false;
  const diffs = extractToolDiffs(tool);
  const mutation =
    (diffs !== undefined && diffs.length > 0) ||
    tool.toolKind === "edit" ||
    tool.toolKind === "delete" ||
    tool.toolKind === "move" ||
    isWriteToolName(tool.toolName);
  return mutation && !!editTargetPath(tool, diffs);
}

export function classifyEdit(diffs: ToolDiff[], tool: ToolCallEntry): EditClass {
  const path = diffs[0]?.path ?? editTargetPath(tool, diffs) ?? "";
  const { dir, name } = splitPath(path);
  const failed = tool.status === "failed" || !!tool.result?.isError;
  const omitted = diffs.some((d) => omittedDiffBytes(d) !== null);
  const trimmed = diffs.some((d) => d.oldStart != null || d.newStart != null);
  const binary = diffs.some((d) => looksBinary(d.oldText) || looksBinary(d.newText));
  const isWrite = isWriteToolName(tool.toolName);
  const first = diffs[0];
  const isNew = !!first && (first.oldText === undefined || (first.oldText === "" && isWrite));
  const oldPath = tool.locations?.[0]?.path;
  const isRename = tool.toolKind === "move" && !!oldPath && oldPath !== path;
  const isDelete = tool.toolKind === "delete";

  let kind: EditKind = "edit";
  if (failed) kind = "failed";
  else if (binary) kind = "binary";
  else if (isDelete) kind = "delete";
  else if (isRename) kind = "rename";
  else if (isNew) kind = "new";

  let lineCount = 0;
  let added = 0;
  let removed = 0;
  if (!binary) {
    for (const d of diffs) {
      if (omittedDiffBytes(d) !== null) continue;
      for (const h of diffLinesToHunks(d.oldText ?? "", d.newText, d.oldStart ?? 1, d.newStart ?? 1)) {
        lineCount += h.lines.length;
        for (const l of h.lines) {
          if (l.type === "added") added += 1;
          else if (l.type === "removed") removed += 1;
        }
      }
    }
  }
  const countsKnown = kind !== "failed" && !binary && !omitted && !trimmed && diffs.length > 0;

  return {
    kind,
    name,
    dir,
    ...(kind === "rename" && oldPath ? { oldName: splitPath(oldPath).name } : {}),
    ...(countsKnown ? { added, removed } : {}),
    lineCount,
    collapsedByDefault: kind === "delete" || kind === "binary",
    showFailedNote: kind === "failed" && diffs.length === 0,
  };
}
