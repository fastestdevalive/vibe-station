import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPlan } from "../../../api/types";
import { dismissStorageKey } from "./planModel";
import { PLAN_STALE_MS } from "./planModel";
import { prunePlanUi, usePlanView } from "./usePlanUi";

const plan = (status: "pending" | "completed" = "pending", text = "a"): SessionPlan => ({
  entries: [{ content: text, status }],
  eventId: "p1",
  ts: "t",
});

beforeEach(() => localStorage.clear());

describe("usePlanView", () => {
  it("is null for non-json channels and missing plans", () => {
    expect(renderHook(() => usePlanView({ sessionId: "s", channel: "tmux", live: true, plan: plan() })).result.current).toBeNull();
    expect(renderHook(() => usePlanView({ sessionId: "s", channel: "json", live: true })).result.current).toBeNull();
  });

  it("dismisses, persists per session and restores", () => {
    const { result } = renderHook(() => usePlanView({ sessionId: "s", channel: "json", live: false, plan: plan() }));
    expect(result.current?.dismissed).toBe(false);
    act(() => result.current!.dismiss());
    expect(result.current?.dismissed).toBe(true);
    expect(localStorage.getItem(dismissStorageKey("s"))).toBeTruthy();
    act(() => result.current!.restore());
    expect(result.current?.dismissed).toBe(false);
    // Restoring keeps a (row) mark so the plan still leaves at the end of the next turn without an update.
    expect(JSON.parse(localStorage.getItem(dismissStorageKey("s"))!).mode).toBe("row");
  });

  it("a changed plan reappears; two hook instances stay in sync", () => {
    let p = plan();
    const a = renderHook(() => usePlanView({ sessionId: "s", channel: "json", live: false, plan: p }));
    const b = renderHook(() => usePlanView({ sessionId: "s", channel: "json", live: false, plan: p }));
    act(() => a.result.current!.dismiss());
    expect(b.result.current?.dismissed).toBe(true);
    p = plan("completed");
    a.rerender();
    expect(a.result.current?.dismissed).toBe(false);
  });

  it("survives a throwing localStorage", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { result } = renderHook(() => usePlanView({ sessionId: "s", channel: "json", live: false, plan: plan() }));
    expect(result.current?.dismissed).toBe(false);
    expect(() => act(() => result.current!.dismiss())).not.toThrow();
    get.mockRestore();
    set.mockRestore();
  });
});

describe("usePlanView lifecycle (turns since the plan)", () => {
  const ev = (id: string, kind: string, turnId?: string) =>
    ({ id, kind, ...(turnId ? { turnId } : {}) }) as { id: string; kind: "user" | "plan" | "text"; turnId?: string };
  const open = (p = plan("pending")) => p;
  const base = [ev("p1", "plan", "t0")];

  it("row, then chip, then gone as user turns end without a plan update", () => {
    const p = open();
    const { result, rerender } = renderHook(
      ({ events }) => usePlanView({ sessionId: "s", channel: "json", live: false, plan: p, events }),
      { initialProps: { events: base as never } },
    );
    expect(result.current).not.toBeNull();
    expect(result.current?.dismissed).toBe(false);
    rerender({ events: [...base, ev("u1", "user", "t1")] as never });
    expect(result.current?.dismissed).toBe(true); // chip
    rerender({ events: [...base, ev("u1", "user", "t1"), ev("u2", "user", "t2")] as never });
    expect(result.current).toBeNull(); // gone
  });

  it("a running user turn without an update shows the plan as 'earlier'", () => {
    const p = open();
    const events = [...base, ev("u1", "user", "t1")] as never;
    const { result } = renderHook(() =>
      usePlanView({ sessionId: "s", channel: "json", live: true, plan: p, events, activeTurnId: "t1" }),
    );
    expect(result.current?.phase).toBe("earlier");
    expect(result.current?.dismissed).toBe(false);
  });

  it("Dismiss makes a chip that is gone after the next ended turn; a new plan resets everything", () => {
    let p = open();
    const { result, rerender } = renderHook(
      ({ events }) => usePlanView({ sessionId: "s", channel: "json", live: false, plan: p, events }),
      { initialProps: { events: base as never } },
    );
    act(() => result.current!.dismiss());
    expect(result.current?.dismissed).toBe(true);
    rerender({ events: [...base, ev("u1", "user", "t1")] as never });
    expect(result.current).toBeNull();
    // A plan update (new eventId, new content) starts over at the top.
    p = { ...plan("pending", "b"), eventId: "p2" };
    rerender({ events: [ev("p2", "plan", "t1")] as never });
    expect(result.current?.dismissed).toBe(false);
  });
});

describe("prunePlanUi", () => {
  it("removes keys of sessions that no longer exist, keeps others and unrelated keys", () => {
    localStorage.setItem("vst.plan.dismissed.keep", "x");
    localStorage.setItem("vst.plan.dismissed.gone", "x");
    localStorage.setItem("vst.plan.open.gone", "1");
    localStorage.setItem("other", "y");
    prunePlanUi(["keep"]);
    expect(localStorage.getItem("vst.plan.dismissed.keep")).toBe("x");
    expect(localStorage.getItem("vst.plan.dismissed.gone")).toBeNull();
    expect(localStorage.getItem("vst.plan.open.gone")).toBeNull();
    expect(localStorage.getItem("other")).toBe("y");
  });
});

describe("usePlanView clock and hold", () => {
  const done = (ts: string): SessionPlan => ({ entries: [{ content: "a", status: "completed" }], eventId: "p1", ts });

  it("arms ONE timeout to the exact expiry (no interval) and the finished plan leaves then", () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      const si = vi.spyOn(globalThis, "setInterval");
      const p = done(new Date(t0).toISOString());
      const { result } = renderHook(() => usePlanView({ sessionId: "s", channel: "json", live: false, plan: p }));
      expect(result.current).not.toBeNull();
      expect(si).not.toHaveBeenCalled();
      act(() => void vi.advanceTimersByTime(PLAN_STALE_MS - 1000));
      expect(result.current).not.toBeNull();
      act(() => void vi.advanceTimersByTime(2000));
      expect(result.current).toBeNull();
      si.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sets no timer at all for a plan with no clock limit", () => {
    vi.useFakeTimers();
    try {
      renderHook(() => usePlanView({ sessionId: "s", channel: "json", live: false, plan: plan("pending") }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hold keeps a row/chip on screen while a turn would decay it, then releases", () => {
    const ev = (id: string, kind: string, turnId?: string) => ({ id, kind, ...(turnId ? { turnId } : {}) });
    const base = [ev("p1", "plan", "t0")];
    const p = plan("pending");
    const { result, rerender } = renderHook(
      ({ events }) => usePlanView({ sessionId: "s", channel: "json", live: false, plan: p, events: events as never }),
      { initialProps: { events: base } },
    );
    act(() => result.current!.hold(true));
    rerender({ events: [...base, ev("u1", "user", "t1")] });
    expect(result.current?.dismissed).toBe(false); // would be a chip, held as the row
    rerender({ events: [...base, ev("u1", "user", "t1"), ev("u2", "user", "t2")] });
    expect(result.current).not.toBeNull(); // would be gone
    act(() => result.current!.hold(false));
    expect(result.current).toBeNull();
  });
});
