import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { REPORT_POLL_MS, useReportTarget } from "./useReportTarget";

describe("useReportTarget", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reloads on a new stamp with no watched change (a script rewrote an artifact), once per change", async () => {
    const api = createMockApi();
    let stamp = "a";
    const real = api.getBrowserTarget.bind(api);
    vi.spyOn(api, "getBrowserTarget").mockImplementation(async (id) => ({ ...(await real(id)), contentStamp: stamp }));
    const { result } = renderHook(() =>
      useReportTarget({
        api,
        targetKey: "k",
        scopeKind: "worktree",
        scopeId: "wt-1",
        path: "/tmp/report.html",
        pathKind: "artifact",
        changeSignal: "",
      }),
    );
    const poll = () => act(() => vi.advanceTimersByTimeAsync(REPORT_POLL_MS));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const first = result.current.load.gen;
    await poll();
    expect(result.current.load.gen).toBe(first);

    stamp = "b";
    await poll();
    expect(result.current.load.gen).toBe(first + 1);

    // Still loading: a slow page is not reloaded again.
    stamp = "a";
    await poll();
    expect(result.current.load.gen).toBe(first + 1);
    act(() => result.current.recordStamp());
    await poll();
    expect(result.current.load.gen).toBe(first + 1);
  });
});
