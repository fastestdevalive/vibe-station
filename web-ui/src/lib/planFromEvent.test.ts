import { describe, expect, it } from "vitest";
import type { NormalizedEvent, PlanEntry } from "@/api/types";
import { planEntriesDone, planFromEvent } from "./planFromEvent";

const base = { id: "e1", sessionId: "s1", ts: "", provider: "claude" } as const;

describe("planFromEvent", () => {
  it("returns planEntries for a plan row only", () => {
    const entries: PlanEntry[] = [{ content: "a", status: "pending" }];
    expect(planFromEvent({ ...base, kind: "plan", planEntries: entries } as NormalizedEvent)).toBe(entries);
    expect(planFromEvent({ ...base, kind: "status", text: "compact", planEntries: entries } as NormalizedEvent)).toBeUndefined();
  });
  it("planEntriesDone lists completed texts in order, duplicates kept", () => {
    const entries: PlanEntry[] = [
      { content: "x", status: "completed" },
      { content: "y", status: "in_progress" },
      { content: "x", status: "completed" },
      { content: "z", status: "cancelled" },
    ];
    expect(planEntriesDone(entries)).toEqual(["x", "x"]);
    expect(planEntriesDone([])).toEqual([]);
  });
});
