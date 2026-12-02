import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { DashboardGroupingDoc } from "@/api/types";
import { ApiError } from "@/api/errors";
import { getClientId } from "@/components/draftsync/clientId";
import { GROUPING_CACHE_KEY, GROUPING_FETCH_TIMEOUT_MS, useDashboardGrouping } from "./useDashboardGrouping";

type Api = ReturnType<typeof createMockApi>;

function doc(grouping: "agents" | "worktrees", revision: number): DashboardGroupingDoc {
  return { grouping, revision, updatedAt: "2026-01-01T00:00:00.000Z", clientId: "other" };
}

function changed(grouping: "agents" | "worktrees", revision: number, clientId: string | null = "other") {
  return { type: "dashboard-grouping:changed" as const, grouping, revision, updatedAt: "2026-01-01T00:00:00.000Z", clientId };
}

/** The mock has no public emit: capture the hook's `dashboard-grouping:changed` handlers. */
const handlers = new WeakMap<Api, Array<(e: unknown) => void>>();
function capture(api: Api): void {
  const real = api.on.bind(api);
  const list: Array<(e: unknown) => void> = [];
  handlers.set(api, list);
  vi.spyOn(api, "on").mockImplementation((type, handler) => {
    if (type === "dashboard-grouping:changed") list.push(handler as (e: unknown) => void);
    return real(type, handler);
  });
}
function emit(api: Api, ev: ReturnType<typeof changed>): void {
  for (const h of handlers.get(api) ?? []) h(ev);
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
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

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useDashboardGrouping", () => {
  it("cached_guess_then_server_value", async () => {
    localStorage.setItem(GROUPING_CACHE_KEY, "worktrees");
    const api = createMockApi();
    const d = deferred<DashboardGroupingDoc | null>();
    vi.spyOn(api, "getDashboardGrouping").mockReturnValue(d.promise);
    const { result } = renderHook(() => useDashboardGrouping(api));
    expect(result.current.grouping).toBe("worktrees");
    expect(result.current.status).toBe("ready");
    d.resolve(doc("agents", 4));
    await flush();
    expect(result.current.grouping).toBe("agents");
    expect(localStorage.getItem(GROUPING_CACHE_KEY)).toBe("agents");
  });

  it("no_cache_is_loading_until_the_server_answers", async () => {
    const api = createMockApi();
    const d = deferred<DashboardGroupingDoc | null>();
    vi.spyOn(api, "getDashboardGrouping").mockReturnValue(d.promise);
    const { result } = renderHook(() => useDashboardGrouping(api));
    expect(result.current.status).toBe("loading");
    d.resolve(doc("worktrees", 1));
    await flush();
    expect(result.current).toMatchObject({ status: "ready", grouping: "worktrees", disabled: false });
  });

  it("unsupported_daemon", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getDashboardGrouping").mockResolvedValue(null);
    const { result } = renderHook(() => useDashboardGrouping(api));
    await flush();
    expect(result.current.status).toBe("unsupported");
    expect(result.current.grouping).toBe("agents");
  });

  it("fetch_error_without_cache_is_agents_ready_disabled", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getDashboardGrouping").mockRejectedValue(new ApiError("boom", 500));
    const { result } = renderHook(() => useDashboardGrouping(api));
    await flush();
    expect(result.current).toMatchObject({ grouping: "agents", status: "ready", disabled: true });
  });

  it("timeout_without_cache_is_agents_ready_disabled", async () => {
    vi.useFakeTimers();
    const api = createMockApi();
    vi.spyOn(api, "getDashboardGrouping").mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useDashboardGrouping(api));
    expect(result.current.status).toBe("loading");
    await act(async () => {
      vi.advanceTimersByTime(GROUPING_FETCH_TIMEOUT_MS + 1);
    });
    expect(result.current).toMatchObject({ grouping: "agents", status: "ready", disabled: true });
  });

  it("optimistic_put_then_revert_on_500_with_error_callback", async () => {
    const api = createMockApi();
    const onError = vi.fn();
    vi.spyOn(api, "getDashboardGrouping").mockResolvedValue(doc("agents", 1));
    const put = deferred<DashboardGroupingDoc>();
    vi.spyOn(api, "putDashboardGrouping").mockReturnValue(put.promise);
    const { result } = renderHook(() => useDashboardGrouping(api, { onError }));
    await flush();
    act(() => result.current.setGrouping("worktrees"));
    expect(result.current.grouping).toBe("worktrees");
    await act(async () => {
      put.reject(new ApiError("Server exploded", 500));
      await Promise.resolve();
    });
    await flush();
    expect(result.current.grouping).toBe("agents");
    expect(onError).toHaveBeenCalledWith("Server exploded");
  });

  it("successful_put_adopts_reply_and_caches", async () => {
    const api = createMockApi();
    const { result } = renderHook(() => useDashboardGrouping(api));
    await flush();
    act(() => result.current.setGrouping("worktrees"));
    await flush();
    expect(result.current.grouping).toBe("worktrees");
    expect(localStorage.getItem(GROUPING_CACHE_KEY)).toBe("worktrees");
  });

  it("in_flight_events_buffer_and_apply_only_if_newer_than_the_put_reply", async () => {
    const api = createMockApi();
    capture(api);
    vi.spyOn(api, "getDashboardGrouping").mockResolvedValue(doc("agents", 1));
    const put = deferred<DashboardGroupingDoc>();
    vi.spyOn(api, "putDashboardGrouping").mockReturnValue(put.promise);
    const { result } = renderHook(() => useDashboardGrouping(api));
    await flush();
    act(() => result.current.setGrouping("worktrees"));
    // Stale (rev 2 <= PUT reply 3) and newer (rev 4) events arrive mid-PUT.
    act(() => emit(api, changed("agents", 2)));
    act(() => emit(api, changed("agents", 4)));
    expect(result.current.grouping).toBe("worktrees"); // buffered, not applied
    await act(async () => {
      put.resolve(doc("worktrees", 3));
      await Promise.resolve();
    });
    await flush();
    expect(result.current.grouping).toBe("agents"); // rev 4 won, rev 2 dropped
  });

  it("own_echo_and_stale_revisions_are_dropped", async () => {
    const api = createMockApi();
    capture(api);
    vi.spyOn(api, "getDashboardGrouping").mockResolvedValue(doc("agents", 5));
    const { result } = renderHook(() => useDashboardGrouping(api));
    await flush();
    act(() => emit(api, changed("worktrees", 9, getClientId())));
    expect(result.current.grouping).toBe("agents");
    act(() => emit(api, changed("worktrees", 5)));
    expect(result.current.grouping).toBe("agents");
    act(() => emit(api, changed("worktrees", 6)));
    expect(result.current.grouping).toBe("worktrees");
  });

  it("offline_is_disabled", async () => {
    const api = createMockApi();
    vi.spyOn(api, "getDashboardGrouping").mockResolvedValue(doc("agents", 1));
    const { result } = renderHook(() => useDashboardGrouping(api));
    await flush();
    expect(result.current.disabled).toBe(false);
    act(() => api.mockSetConnectionState("offline"));
    expect(result.current.disabled).toBe(true);
  });
});
