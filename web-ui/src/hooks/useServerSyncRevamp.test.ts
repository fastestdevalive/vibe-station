import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Vibe } from "@/api/types";
import { _resetBaseLayouts } from "@/store/baseLayoutStore";
import { useVibesStore } from "@/store/vibesStore";
import { useServerSyncRevamp } from "./useServerSyncRevamp";

afterEach(() => {
  _resetBaseLayouts();
  useVibesStore.setState({ vibes: [], loaded: false, external: {} });
});

describe("useServerSyncRevamp", () => {
  it("refetches after a reconnect during a slow read, and drops the older read", async () => {
    const api = createMockApi();
    const reads: ((vibes: Vibe[]) => void)[] = [];
    const list = vi
      .spyOn(api, "listVibes")
      .mockImplementation(() => new Promise<Vibe[]>((resolve) => reads.push(resolve)));
    const vibe = (id: string) => ({ id }) as Vibe;

    renderHook(() => useServerSyncRevamp(api));
    await act(async () => api.__test.emit({ type: "ws:open" } as never));
    expect(list).toHaveBeenCalledTimes(1); // mount and first open share one read

    await act(async () => {
      api.mockSetConnectionState("offline");
      api.mockSetConnectionState("online");
      api.__test.emit({ type: "ws:open" } as never);
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    await act(async () => reads[1]!([vibe("new")]));
    await act(async () => reads[0]!([vibe("old")]));
    expect(useVibesStore.getState().vibes.map((v) => v.id)).toEqual(["new"]);
  });

  it("retries a failed read and keeps what events brought while it was in flight", async () => {
    vi.useFakeTimers();
    const api = createMockApi();
    const vibe = (id: string) => ({ id }) as Vibe;
    let resolve: (vibes: Vibe[]) => void = () => {};
    vi.spyOn(api, "listVibes")
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockImplementation(() => new Promise<Vibe[]>((r) => (resolve = r)));

    const hook = renderHook(() => useServerSyncRevamp(api));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    await act(async () => {
      api.__test.emit({ type: "vibe:upserted", vibe: vibe("made-meanwhile") } as never);
      api.__test.emit({ type: "vibe:deleted", vibeId: "gone-meanwhile" } as never);
      resolve([vibe("a"), vibe("gone-meanwhile")]);
    });
    expect(useVibesStore.getState().vibes.map((v) => v.id)).toEqual(["a", "made-meanwhile"]);
    hook.unmount();
    vi.useRealTimers();
  });
});
