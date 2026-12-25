import { createTwoFilesPatch } from "diff";
import type { Attachment, FileChoice, ReturnedMessage, RevertFile } from "@/api/types";
import { fromWire } from "@/lib/mentions";
import type { ComposerContent } from "../composerHandoff";

export type RevertMode = "revert" | "undo";

export const APPROXIMATE_MEMORY_TEXT = "This agent can't go back exactly. It gets the earlier chat as a file.";

/** A row the list's "all" tick leaves alone: ticking it overwrites someone's edits. */
export const overwrites = (file: RevertFile) => file.verdict === "conflict" || file.verdict === "edited";

export const tickedByDefault = (file: RevertFile) => file.verdict === "clean" || file.verdict === "keeps_others";

export const defaultTicks = (files: RevertFile[]): Set<string> =>
  new Set(files.filter(tickedByDefault).map((f) => f.path));

/** Ticks for a refreshed list: a row with an unchanged verdict keeps its tick, others go back to their default. */
export function carryTicks(before: RevertFile[], ticks: Set<string>, after: RevertFile[]): Set<string> {
  const verdicts = new Map(before.map((f) => [f.path, f.verdict]));
  return new Set(
    after
      .filter((f) => (verdicts.get(f.path) === f.verdict ? ticks.has(f.path) : tickedByDefault(f)))
      .map((f) => f.path),
  );
}

/** The ticked rows as the daemon wants them: with the verdict the user saw. */
export const choices = (files: RevertFile[], ticks: Set<string>): FileChoice[] =>
  files.filter((f) => ticks.has(f.path)).map(({ path, verdict }) => ({ path, verdict }));

export function totals(files: RevertFile[], ticks: Set<string>) {
  const ticked = files.filter((f) => ticks.has(f.path));
  return {
    count: ticked.length,
    additions: ticked.reduce((sum, f) => sum + f.additions, 0),
    deletions: ticked.reduce((sum, f) => sum + f.deletions, 0),
  };
}

/** What a row says it will do. */
export function rowWords(mode: RevertMode, file: RevertFile, ticked: boolean): string {
  if (mode === "undo") {
    if (file.verdict === "edited") {
      return ticked ? "Edited since the revert, will be replaced" : "Edited since the revert, will be kept";
    }
    if (!ticked) return "Left as is";
    return file.change === "created" ? "Restore, brings this file back" : "Restore";
  }
  const deletes = file.change === "created";
  switch (file.verdict) {
    case "keeps_others":
      return ticked ? "Revert, keeps others' edits" : "Left as is";
    case "conflict":
      return ticked ? "Conflict, overwrites others' edits" : "Conflict, left as is. Tick to overwrite";
    case "unknown": {
      const why = "Also changed by a script or someone else";
      if (!ticked) return `${why}, left as is. Tick to revert`;
      return `${why}, ${deletes ? "deletes this file" : "reverts that too"}`;
    }
    default:
      if (!ticked) return "Left as is";
      return deletes ? "Revert, deletes this new file" : "Revert";
  }
}

export const hasContent = (c: ComposerContent) => c.text.trim() !== "" || c.attachments.length > 0;

/**
 * The composer still holds the message Revert put there. A reload loses attachments, so none is
 * fine; any other set than the message's is an edit.
 */
export function holdsMessage(composer: ComposerContent, message: ReturnedMessage): boolean {
  if (composer.text.trim() !== fromWire(message.text, message.mentions).trim()) return false;
  const ids = (list: Attachment[]) => list.map((a) => a.id).sort().join();
  return composer.attachments.length === 0 || ids(composer.attachments) === ids(message.attachments);
}

/** A unified diff of the changed parts only, with three lines around each. Undefined if it takes too long. */
export function diffPatch(path: string, before: string, after: string): string | undefined {
  return createTwoFilesPatch(path, path, before, after, "", "", { context: 3, timeout: 500 });
}
