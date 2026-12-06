import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { DashboardLayoutDoc } from "@/api/types";
import { ApiError } from "@/api/errors";
import { resetDashboardLayoutStore, useDashboardLayoutStore } from "@/store/dashboardLayoutStore";
import { useDashboardLayout } from "./useDashboardLayout";
import { useDashboardLayoutSync } from "./useDashboardLayoutSync";

type Api = ReturnType<typeof createMockApi>;

function layoutDoc(expandedWorktrees: string[], directAgentsOpen: boolean, revision: number): DashboardLayoutDoc {
  return {
    expandedWorktrees,
    directAgentsOpen,
    revision,
    updatedAt: "2026-01-01T00:00:00.000Z",
    clientId: "other",
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

const handlers = new WeakMap<Api, Map<string, Array<(e: unknown) => void>>>();
function capture(api: Api): void {
  const real = api.on.bind(api);
  const map = new Map<string, Array<(e: unknown) => void>>();
  handlers.set(api, map);
  vi.spyOn(api, "on").mockImplementation((type, handler) => {
    const list = map.get(type) ?? [];
    list.push(handler as (e: unknown) => void);
    map.set(type, list);
    return real(type, handler);
  });
}
function emit(api: Api, type: string, ev?: unknown): void {
  for (const h of handlers.get(api)?.get(type) ?? []) h(ev);
}

beforeEach(() => {
  localStorage.clear();
  resetDashboardLayoutStore();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useDashboardLayoutSync", () => {
  it("fetches_on_mount_and_refetches_on_ws_open_without_returning_to_loading", async () => {
    const api = createMockApi();
    capture(api);
    const getSpy = vi.spyOn(api, "getDashboardLayout");
    getSpy.mockResolvedValueOnce(layoutDoc(["wt-1"], true, 1));

    const { result } = renderHook(() => {
      useDashboardLayoutSync(api);
      return useDashboardLayout();
    });
    expect(result.current.hasDoc).toBe(false);
    await flush();
    expect(result.current.hasDoc).toBe(true);
    expect(result.current.isExpanded("wt-1")).toBe(true);
    expect(result.current.status).toBe("ready");

    const d2 = deferred<DashboardLayoutDoc | null>();
    getSpy.mockReturnValueOnce(d2.promise);
    act(() => emit(api, "ws:open"));
    // Status never returns to loading and last doc is kept while refetching.
    expect(result.current.status).toBe("ready");
    expect(result.current.isExpanded("wt-1")).toBe(true);

    d2.resolve(layoutDoc(["wt-2"], false, 2));
    await flush();
    expect(result.current.isExpanded("wt-1")).toBe(false);
    expect(result.current.isExpanded("wt-2")).toBe(true);
    expect(result.current.directAgentsOpen).toBe(false);
  });

  it("unsupported_daemon_sets_unsupported_status", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getDashboardLayout").mockResolvedValue(null);
    const { result } = renderHook(() => {
      useDashboardLayoutSync(api);
      return useDashboardLayout();
    });
    await flush();
    expect(result.current.status).toBe("unsupported");
    expect(result.current.hasDoc).toBe(false);
  });

  it("put_failure_rolls_back_and_sets_lastError", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getDashboardLayout").mockResolvedValue(layoutDoc(["wt-1"], true, 1));
    const put = deferred<DashboardLayoutDoc>();
    vi.spyOn(api, "putDashboardLayout").mockReturnValue(put.promise);

    const { result } = renderHook(() => {
      useDashboardLayoutSync(api);
      return useDashboardLayout();
    });
    await flush();

    act(() => result.current.toggleWorktree("wt-2"));
    expect(result.current.isExpanded("wt-2")).toBe(true);

    await act(async () => {
      put.reject(new ApiError("boom", 500));
      await Promise.resolve();
    });
    await flush();

    expect(result.current.isExpanded("wt-2")).toBe(false);
    expect(result.current.isExpanded("wt-1")).toBe(true);
    expect(useDashboardLayoutStore.getState().lastError).toBe("Could not save the dashboard layout");
  });

  it("buffers_events_during_in_flight_put_and_applies_newer_only", async () => {
    const api = createMockApi();
    capture(api);
    vi.spyOn(api, "getDashboardLayout").mockResolvedValue(layoutDoc([], true, 1));
    const put = deferred<DashboardLayoutDoc>();
    vi.spyOn(api, "putDashboardLayout").mockReturnValue(put.promise);

    const { result } = renderHook(() => {
      useDashboardLayoutSync(api);
      return useDashboardLayout();
    });
    await flush();

    act(() => result.current.toggleWorktree("wt-1"));
    // Stale (rev 2 <= PUT reply 3) and newer (rev 4) events arrive mid-PUT.
    act(() =>
      emit(api, "dashboard-layout:changed", {
        type: "dashboard-layout:changed",
        expandedWorktrees: ["wt-stale"],
        directAgentsOpen: false,
        revision: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        clientId: "other",
      }),
    );
    act(() =>
      emit(api, "dashboard-layout:changed", {
        type: "dashboard-layout:changed",
        expandedWorktrees: ["wt-1", "wt-newer"],
        directAgentsOpen: false,
        revision: 4,
        updatedAt: "2026-01-01T00:00:01.000Z",
        clientId: "other",
      }),
    );

    await act(async () => {
      put.resolve(layoutDoc(["wt-1"], true, 3));
      await Promise.resolve();
    });
    await flush();

    expect(result.current.isExpanded("wt-stale")).toBe(false);
    expect(result.current.isExpanded("wt-newer")).toBe(true);
    expect(result.current.directAgentsOpen).toBe(false);
  });

  it("offline_disables_controls_and_queues_nothing", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getDashboardLayout").mockResolvedValue(layoutDoc([], true, 1));
    const putSpy = vi.spyOn(api, "putDashboardLayout");

    const { result } = renderHook(() => {
      useDashboardLayoutSync(api);
      return useDashboardLayout();
    });
    await flush();
    expect(result.current.disabled).toBe(false);

    act(() => api.mockSetConnectionState("offline"));
    expect(result.current.disabled).toBe(true);

    act(() => result.current.toggleWorktree("wt-1"));
    act(() => result.current.setDirectAgentsOpen(false));
    expect(putSpy).not.toHaveBeenCalled();
  });
});
