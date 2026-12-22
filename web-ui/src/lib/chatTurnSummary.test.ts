import { describe, it, expect } from "vitest";
import type { NormalizedEvent } from "@/api/types";
import { groupEvents } from "@/components/chat/MessageList";
import { buildTurnSummaries, createTurnSummaryCache, isAgentActivity, turnEndsByItemKey } from "./chatTurnSummary";

let n = 0;
const ev = (kind: NormalizedEvent["kind"], turnId: string, ts: string, text = ""): NormalizedEvent =>
  ({ id: `e${n++}`, ts, kind, turnId, text }) as NormalizedEvent;
const T = (s: string) => `2026-12-18T10:${s}Z`;

describe("buildTurnSummaries", () => {
  it("finishes at the result event, joins assistant markdown, computes duration", () => {
    const events = [
      ev("user", "t1", T("00:00"), "go"),
      ev("text", "t1", T("00:10"), "# One"),
      ev("tool_use", "t1", T("00:20")),
      ev("text", "t1", T("00:30"), "Two"),
      ev("result", "t1", T("03:12")),
      ev("usage", "t1", T("03:20")),
    ];
    const s = buildTurnSummaries(events, groupEvents(events)).get("t1")!;
    expect(s.endTs).toBe(T("03:12"));
    expect(s.durationMs).toBe(192_000);
    expect(s.copyText).toContain("# One");
    expect(s.copyText).toContain("Two");
  });
  it("skips the active turn and user-only turns; falls back to last agent event", () => {
    const events = [
      ev("user", "t1", T("00:00"), "a"),
      ev("user", "t2", T("01:00"), "b"),
      ev("text", "t2", T("01:30"), "x"),
      ev("user", "t3", T("02:00"), "c"),
      ev("text", "t3", T("02:05"), "y"),
    ];
    const m = buildTurnSummaries(events, groupEvents(events), "t3");
    expect(m.has("t1")).toBe(false);
    expect(m.has("t3")).toBe(false);
    expect(m.get("t2")!.endTs).toBe(T("01:30"));
  });
  it("omits duration when the user event is not loaded or start==end", () => {
    const e1 = [ev("text", "p", T("00:10"), "x")];
    expect(buildTurnSummaries(e1, groupEvents(e1)).get("p")!.durationMs).toBeUndefined();
    const e2 = [ev("user", "q", T("00:10"), "a"), ev("text", "q", T("00:10"), "x")];
    expect(buildTurnSummaries(e2, groupEvents(e2)).get("q")!.durationMs).toBeUndefined();
  });
  it("attaches to the last item of each turn", () => {
    const events = [ev("user", "t1", T("00:00"), "a"), ev("text", "t1", T("00:05"), "x"), ev("tool_use", "t1", T("00:06"))];
    const items = groupEvents(events);
    const ends = turnEndsByItemKey(items, buildTurnSummaries(events, items), (i) => i.id);
    expect([...ends.keys()]).toEqual([items[items.length - 1]!.id]);
  });
});

describe("createTurnSummaryCache", () => {
  const events = [
    ev("user", "t1", T("00:00"), "a"),
    ev("text", "t1", T("00:05"), "x"),
    ev("result", "t1", T("00:06")),
    ev("user", "t2", T("01:00"), "b"),
    ev("text", "t2", T("01:01"), "y"),
  ];
  it("matches buildTurnSummaries and reuses the result while only the active turn streams", () => {
    const cache = createTurnSummaryCache();
    const first = cache(events, groupEvents(events), "t2");
    expect(first).toEqual(buildTurnSummaries(events, groupEvents(events), "t2"));
    const more = [...events, ev("text", "t2", T("01:02"), "z")];
    expect(cache(more, groupEvents(more), "t2")).toBe(first);
  });
  it("rebuilds when the turn finishes", () => {
    const cache = createTurnSummaryCache();
    const first = cache(events, groupEvents(events), "t2");
    const done = [...events, ev("result", "t2", T("01:05"))];
    const next = cache(done, groupEvents(done), undefined);
    expect(next).not.toBe(first);
    expect(next.get("t2")!.endTs).toBe(T("01:05"));
  });
});
describe("createTurnSummaryCache middle-event replacement", () => {
  it("rebuilds when an event in the finished prefix is replaced (same first/last/length)", () => {
    const evs = [
      ev("user", "t1", T("00:00"), "a"),
      ev("text", "t1", T("00:05"), "x"),
      ev("result", "t1", T("00:06")),
      ev("user", "t2", T("01:00"), "b"),
      ev("text", "t2", T("01:01"), "y"),
    ];
    const cache = createTurnSummaryCache();
    const first = cache(evs, groupEvents(evs), "t2");
    const swapped = [...evs];
    swapped[1] = ev("text", "t1", T("00:09"), "x2");
    const next = cache(swapped, groupEvents(swapped), "t2");
    expect(next).not.toBe(first);
    expect(next.get("t1")!.copyText).toBe("x2");
  });
});
describe("isAgentActivity", () => {
  it("excludes bookkeeping kinds", () => {
    for (const k of ["session_init", "commands_update", "task_signal", "plan", "user"] as const) expect(isAgentActivity({ kind: k })).toBe(false);
    for (const k of ["text", "tool_use", "result", "error"] as const) expect(isAgentActivity({ kind: k })).toBe(true);
  });
});

describe("a window cut inside a turn", () => {
  const events = [
    ev("text", "t1", T("00:05"), "tail of one"),
    ev("result", "t1", T("00:06")),
    ev("user", "t2", T("01:00"), "b"),
    ev("text", "t2", T("01:30"), "half"),
  ];
  const grouped = groupEvents(events);

  it("gives a detached window's unfinished last turn no summary, also through the cache", () => {
    const get = createTurnSummaryCache();
    expect(get(events, grouped).has("t2")).toBe(true);
    expect([...get(events, grouped, undefined, { detached: true }).keys()]).toEqual(["t1"]);
    const done = [...events, ev("result", "t2", T("01:40"))];
    expect(get(done, groupEvents(done), undefined, { detached: true }).has("t2")).toBe(true);
    // A window ending in the active turn keeps the finished turn before it.
    const active = [...events, ev("user", "t3", T("02:00"), "c")];
    expect(get(active, groupEvents(active), "t3", { detached: true }).has("t2")).toBe(true);
  });

  it("marks the leading turn partial only while its user row is not loaded", () => {
    const get = createTurnSummaryCache();
    expect(get(events, grouped).get("t1")!.partial).toBeUndefined();
    const cut = get(events, grouped, undefined, { hasMore: true });
    expect(cut.get("t1")!.partial).toBe(true);
    expect(cut.get("t2")!.partial).toBeUndefined();
    const silent = [{ ...ev("user", "t1", T("00:00"), "s"), silent: true }, ...events];
    expect(get(silent, groupEvents(silent), undefined, { hasMore: true }).get("t1")!.partial).toBeUndefined();
  });

  it("ignores a steer's user row at either window edge", () => {
    const head = [ev("user", "t2", T("00:00"), "steer"), ev("text", "t1", T("00:05"), "tail of one")];
    expect(buildTurnSummaries(head, groupEvents(head), undefined, { hasMore: true }).get("t1")!.partial).toBe(true);
    const end = [ev("user", "t1", T("00:00"), "a"), ev("text", "t1", T("00:05"), "half"), ev("user", "t2", T("00:06"), "steer")];
    expect(buildTurnSummaries(end, groupEvents(end), undefined, { detached: true }).has("t1")).toBe(false);
  });

  it("does not serve a cut summary once the window ends in the active turn", () => {
    const get = createTurnSummaryCache();
    expect(get(events, grouped, "t3", { detached: true }).has("t2")).toBe(false);
    const more = [...events, ev("user", "t3", T("02:00"), "c"), ev("text", "t3", T("02:01"), "d")];
    expect(get(more, groupEvents(more), "t3", { detached: true }).has("t2")).toBe(true);
  });
});
