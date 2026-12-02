import type { NormalizedEvent, PlanEntry } from "@/api/types";

/** The entries of a `plan` row; `undefined` for any other row. */
export function planFromEvent(ev: NormalizedEvent): PlanEntry[] | undefined {
  return ev.kind === "plan" ? ev.planEntries : undefined;
}

/** Texts of the `completed` entries, index-aligned (never an identity key). */
export function planEntriesDone(entries: readonly PlanEntry[]): string[] {
  return entries.filter((e) => e.status === "completed").map((e) => e.content);
}
