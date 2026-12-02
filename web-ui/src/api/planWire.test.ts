import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { NormalizedEvent, PlanEntry, SessionMeta } from "./types";
import { planEntriesDone, planFromEvent } from "../lib/planFromEvent";

// Rust-written wire fixtures (vst-types/tests/plan_wire.rs); the TS mirror must accept every one.
const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../rust/vst-types/tests/fixtures/wire/plan");

function load(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(FIXTURE_DIR, name), "utf8")) as Record<string, unknown>;
}

const STATUSES = ["pending", "in_progress", "completed", "cancelled", "unknown"];
const PRIORITIES = ["high", "medium", "low"];

/** Shape check for a `PlanEntry`; a status this client does not know is tolerated (the daemon maps it to "unknown"). */
function isPlanEntryShape(v: unknown): v is { content: string; status: string; priority?: string } {
  if (typeof v !== "object" || v === null) return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.content === "string" &&
    typeof e.status === "string" &&
    (e.priority === undefined || (typeof e.priority === "string" && PRIORITIES.includes(e.priority)))
  );
}

describe("plan wire fixtures", () => {
  it("has the fixture files", () => {
    expect(readdirSync(FIXTURE_DIR).filter((f) => f.endsWith(".json")).sort()).toEqual([
      "entry-unknown-status.json",
      "entry.json",
      "plan-event.json",
      "session-meta-no-plan.json",
      "session-meta-with-plan.json",
    ]);
  });

  it("accepts a plan entry (known status and priority)", () => {
    const raw = load("entry.json");
    expect(isPlanEntryShape(raw)).toBe(true);
    const entry = raw as unknown as PlanEntry;
    expect(entry.status).toBe("in_progress");
    expect(entry.priority).toBe("high");
    expect(STATUSES).toContain(entry.status);
  });

  it("tolerates an unrecognised status string", () => {
    const raw = load("entry-unknown-status.json");
    expect(isPlanEntryShape(raw)).toBe(true);
    expect(STATUSES).not.toContain(raw.status);
  });

  it("accepts a plan event row and projects it through planFromEvent", () => {
    const ev = load("plan-event.json") as unknown as NormalizedEvent;
    expect(ev.kind).toBe("plan");
    const entries = planFromEvent(ev);
    expect(entries).toHaveLength(2);
    expect(entries!.every(isPlanEntryShape)).toBe(true);
    expect(planEntriesDone(entries!)).toEqual(["Read the code"]);
  });

  it("accepts SessionMeta with and without a plan", () => {
    const withPlan = load("session-meta-with-plan.json") as unknown as SessionMeta;
    expect(withPlan.plan?.entries.every(isPlanEntryShape)).toBe(true);
    expect(withPlan.plan?.eventId).toBe("ev-plan-1");
    expect(withPlan.plan?.turnId).toBe("t1");
    expect(typeof withPlan.plan?.ts).toBe("string");
    const without = load("session-meta-no-plan.json") as unknown as SessionMeta;
    expect(without.plan).toBeUndefined();
  });
});
