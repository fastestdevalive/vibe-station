import { describe, expect, it } from "vitest";
import type { PlanEntry, SessionPlan } from "../../../api/types";
import {
  PLAN_STALE_MS,
  changedIndices,
  countPlanTurns,
  dismissKey,
  markFor,
  planDecay,
  type PlanMark,
  type PlanTurns,
  leadingDoneFold,
  normaliseEntries,
  phaseOf,
  rowText,
  summarise,
} from "./planModel";

const e = (content: string, status: PlanEntry["status"], priority?: PlanEntry["priority"]): PlanEntry =>
  priority ? { content, status, priority } : { content, status };
const plan = (entries: PlanEntry[]): SessionPlan => ({ entries, eventId: "p1", ts: "2026-01-01T00:00:00Z" });

describe("summarise", () => {
  it("counts done, picks the first running entry as current", () => {
    const s = summarise([e("a", "completed"), e("b", "in_progress"), e("c", "pending")]);
    expect(s).toMatchObject({ total: 3, done: 1, runningCount: 1, allDone: false });
    expect(s.current?.content).toBe("b");
  });
  it("falls back to the first pending when nothing runs", () => {
    expect(summarise([e("a", "completed"), e("b", "pending")]).current?.content).toBe("b");
  });
  it("treats cancelled as settled for allDone but not as done", () => {
    const s = summarise([e("a", "completed"), e("b", "cancelled")]);
    expect(s.allDone).toBe(true);
    expect(s.done).toBe(1);
  });
  it("flags multi priority only for more than one distinct value", () => {
    expect(summarise([e("a", "pending", "high"), e("b", "pending", "high")]).hasMultiPriority).toBe(false);
    expect(summarise([e("a", "pending", "high"), e("b", "pending", "low")]).hasMultiPriority).toBe(true);
  });
  it("empty plan is not allDone", () => {
    expect(summarise([]).allDone).toBe(false);
  });
});

describe("phaseOf", () => {
  it("empty for missing or empty plans", () => {
    expect(phaseOf(undefined, true)).toBe("empty");
    expect(phaseOf(plan([]), true)).toBe("empty");
  });
  it("running while live with an in_progress entry", () => {
    expect(phaseOf(plan([e("a", "in_progress")]), true)).toBe("running");
  });
  it("waiting while live with none running", () => {
    expect(phaseOf(plan([e("a", "pending")]), true)).toBe("waiting");
  });
  it("a leftover in_progress while not live is stopped", () => {
    expect(phaseOf(plan([e("a", "in_progress")]), false)).toBe("stopped");
  });
  it("not live and unfinished is stopped; all settled is done in any liveness", () => {
    expect(phaseOf(plan([e("a", "pending")]), false)).toBe("stopped");
    expect(phaseOf(plan([e("a", "completed")]), true)).toBe("done");
    expect(phaseOf(plan([e("a", "completed")]), false)).toBe("done");
  });
});

describe("dismissKey", () => {
  it("depends on trimmed content + status, not priority", () => {
    const a = dismissKey([e(" a ", "pending", "high")]);
    expect(a).toBe(dismissKey([e("a", "pending", "low")]));
    expect(a).not.toBe(dismissKey([e("a", "completed")]));
    expect(a).not.toBe(dismissKey([e("b", "pending")]));
  });
});

describe("rowText", () => {
  it("covers each phase", () => {
    const run = [e("a", "in_progress"), e("b", "in_progress"), e("c", "in_progress"), e("d", "pending")];
    expect(rowText("running", summarise(run), run)).toBe("a and 2 more");
    const one = [e("a", "completed"), e("b", "in_progress")];
    expect(rowText("running", summarise(one), one)).toBe("b");
    const next = [e("a", "completed"), e("b", "pending")];
    expect(rowText("waiting", summarise(next), next)).toBe("Next b");
    expect(rowText("stopped", summarise(next), next)).toBe("Stopped at: b");
    expect(rowText("done", summarise(next), next)).toBe("Done");
  });
});

describe("leadingDoneFold / changedIndices / normaliseEntries", () => {
  it("folds a leading completed run longer than 3 only", () => {
    const four = [e("1", "completed"), e("2", "completed"), e("3", "completed"), e("4", "completed"), e("5", "pending")];
    expect(leadingDoneFold(four)).toBe(4);
    expect(leadingDoneFold(four.slice(1))).toBe(0);
    expect(leadingDoneFold(four.slice(0, 4))).toBe(0); // nothing left to show
  });
  it("marks a change only when the text at that index is unchanged", () => {
    const prev = [e("a", "pending"), e("b", "in_progress")];
    const next = [e("a", "completed"), e("c", "completed")];
    expect([...changedIndices(prev, next)]).toEqual([0]);
    expect(changedIndices(undefined, next).size).toBe(0);
  });
  it("copies entries", () => {
    const src = [e("a", "pending")];
    const out = normaliseEntries(src);
    expect(out).toEqual(src);
    expect(out[0]).not.toBe(src[0]);
    expect(normaliseEntries(undefined)).toEqual([]);
  });
});

const T = (started: number, ended = started, running = false): PlanTurns => ({ started, ended, running });
const NOW = Date.parse("2026-12-03T12:00:00Z");
const decay = (phase: Parameters<typeof planDecay>[0]["phase"], turns: PlanTurns, mark: PlanMark | null = null, planAt = NOW) =>
  planDecay({ phase, turns, mark, planAt, now: NOW });

describe("countPlanTurns", () => {
  const ev = (id: string, kind: string, turnId?: string, silent?: boolean) =>
    ({ id, kind, ...(turnId ? { turnId } : {}), ...(silent ? { silent } : {}) }) as Parameters<typeof countPlanTurns>[0][number];
  const rows = [
    ev("u0", "user", "t0"),
    ev("p", "plan", "t0"),
    ev("u1", "user", "t1"),
    ev("a1", "text", "t1"),
    ev("u1b", "user", "t1"), // steered: same turn
    ev("n", "user", "t2", true), // subagent notice turn
    ev("u2", "user", "t3"),
  ];
  it("counts distinct user turns after the plan row; the running one has not ended", () => {
    expect(countPlanTurns(rows, "p", undefined)).toEqual({ started: 2, ended: 2, running: false });
    expect(countPlanTurns(rows, "p", "t3")).toEqual({ started: 2, ended: 1, running: true });
  });
  it("prefers the server count, whatever window is loaded", () => {
    expect(countPlanTurns([], "p", undefined, 3)).toEqual({ started: 3, ended: 3, running: false });
    // detached window of older history: user rows before the plan are ignored
    const old = [ev("u0", "user", "t0"), ev("u1", "user", "t1")];
    expect(countPlanTurns(old, "p", undefined, 0)).toEqual({ started: 0, ended: 0, running: false });
    expect(countPlanTurns(rows, "p", "t3", 2)).toEqual({ started: 2, ended: 1, running: true });
  });
  it("without the server value, a window that lacks the plan row counts nothing (no over-decay)", () => {
    expect(countPlanTurns([ev("u0", "user", "t0"), ev("u1", "user", "t1")], "p", undefined)).toEqual({ started: 0, ended: 0, running: false });
  });
  it("a woken (non-user) turn is not counted; no plan id means nothing to count", () => {
    expect(countPlanTurns([ev("p", "plan", "t0"), ev("x", "text", "w1")], "p", "w1")).toEqual({ started: 0, ended: 0, running: false });
    expect(countPlanTurns(rows, undefined, undefined)).toEqual({ started: 0, ended: 0, running: false });
  });
  it("a plan row outside the window counts nothing without the server value", () => {
    expect(countPlanTurns(rows, "gone", undefined).started).toBe(0);
  });
});

describe("planDecay (row -> chip -> gone)", () => {
  it("an unfinished plan drops one step per ended turn without an update", () => {
    expect(decay("stopped", T(0))).toBe("row");
    expect(decay("earlier", T(1, 0, true))).toBe("row"); // a turn running is not an ended turn
    expect(decay("stopped", T(1))).toBe("chip");
    expect(decay("earlier", T(2, 1, true))).toBe("chip");
    expect(decay("stopped", T(2))).toBe("gone");
  });
  it("a stopped plan has no time limit", () => {
    expect(planDecay({ phase: "stopped", turns: T(0), mark: null, planAt: NOW - 30 * PLAN_STALE_MS, now: NOW })).toBe("row");
  });
  it("a finished plan has no chip: it stays until the next turn starts, or 24 hours", () => {
    expect(decay("done", T(0))).toBe("row");
    expect(decay("done", T(1, 0, true))).toBe("gone");
    expect(planDecay({ phase: "done", turns: T(0), mark: null, planAt: NOW - PLAN_STALE_MS - 1, now: NOW })).toBe("gone");
  });
  it("dismissing a finished plan removes it (no chip)", () => {
    const m = markFor("k", "chip", T(0), NOW);
    expect(decay("done", T(0), m)).toBe("gone");
  });
  it("Dismiss of an unfinished plan leaves a chip that goes at the end of the next turn without an update", () => {
    const m = markFor("k", "chip", T(1), NOW); // dismissed after one ended turn
    expect(decay("stopped", T(1), m)).toBe("chip");
    expect(decay("earlier", T(2, 1, true), m)).toBe("chip");
    expect(decay("stopped", T(2), m)).toBe("gone");
  });
  it("a Dismiss chip leaves after 24 hours", () => {
    const m: PlanMark = { key: "k", base: -1, mode: "chip", at: NOW - PLAN_STALE_MS - 1 };
    expect(decay("stopped", T(0), m)).toBe("gone");
  });
  it("clicking the chip brings the row back until the next turn ends without an update", () => {
    const m = markFor("k", "row", T(1), NOW);
    expect(decay("stopped", T(1), m)).toBe("row");
    expect(decay("earlier", T(2, 1, true), m)).toBe("row");
    expect(decay("stopped", T(2), m)).toBe("gone");
  });
  it("an empty plan is gone", () => {
    expect(decay("empty", T(0))).toBe("gone");
  });
});

describe("phaseOf earlier", () => {
  it("a live unfinished plan with a user turn running without an update is 'earlier'", () => {
    expect(phaseOf(plan([e("a", "in_progress")]), true, true)).toBe("earlier");
    expect(phaseOf(plan([e("a", "completed")]), true, true)).toBe("done");
    expect(phaseOf(plan([e("a", "in_progress")]), false, true)).toBe("stopped");
  });
  it("row text names it as the earlier plan", () => {
    const p = plan([e("a", "in_progress")]);
    expect(rowText("earlier", summarise(p.entries), p.entries)).toBe("Earlier plan a");
  });
});
