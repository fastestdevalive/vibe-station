import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { useServerStore } from "@/hooks/useServerStore";
import { addTab, terminalTab, type BaseRef } from "@/lib/baseLayout";
import { _bindBaseLayoutApi, _resetBaseLayouts, _watchBase, useBaseLayoutStore } from "@/store/baseLayoutStore";
import { useServerSync } from "./useServerSync";

const REF: BaseRef = { kind: "worktree", id: "wt-1", dir: "" };

afterEach(() => {
  _bindBaseLayoutApi(null);
  _resetBaseLayouts();
});

describe("useServerSync — queued layout edits across a reconnect", () => {
  // "while down": a session read succeeds before the socket is back, which must release nothing.
  it.each([
    ["sends them only once the reconnect's session list has arrived", false],
    ["is not released by a session read that succeeds while the socket is still down", true],
  ])("%s", async (_name, readWhileDown) => {
    useServerStore.setState({ projects: [], worktrees: [], sessions: [], loaded: false });
    const api = createMockApi();
    const put = vi.spyOn(api, "putBaseLayout");
    // Spied before mount: the repository may capture the method. `gate` delays reads once set.
    const list = api.listSessions.bind(api);
    let gate: Promise<void> | null = null;
    vi.spyOn(api, "listSessions").mockImplementation(async (...args) => {
      await gate;
      return list(...args);
    });
    renderHook(() => useServerSync(api));
    await waitFor(() => expect(useServerStore.getState().loaded).toBe(true));
    _bindBaseLayoutApi(api);
    _watchBase(REF);
    await waitFor(() => expect(useBaseLayoutStore.getState().entries["worktree:wt-1:"]?.status).toBe("ready"));

    const sessions = useServerStore.getState().sessions;
    const shell = sessions.find((s) => s.worktreeId === "wt-1" && s.type === "terminal")!;
    act(() => api.mockSetConnectionState("offline"));
    if (readWhileDown) {
      const reads = vi.mocked(api.listSessions).mock.calls.length;
      // A retry timer firing while down runs this same refetch.
      await act(async () => api.__test.emit({ type: "ws:open" } as never));
      await waitFor(() => expect(vi.mocked(api.listSessions).mock.calls.length).toBeGreaterThan(reads));
      await act(() => new Promise((r) => setTimeout(r, 50)));
    }
    let deliver!: () => void;
    gate = new Promise<void>((resolve) => (deliver = resolve));
    act(() => useBaseLayoutStore.getState().applyOp(REF, addTab(terminalTab(shell.id))));
    act(() => {
      api.mockSetConnectionState("online");
      api.__test.emit({ type: "ws:open" } as never);
    });
    await act(() => new Promise((r) => setTimeout(r, 600))); // past the save pause
    expect(put).not.toHaveBeenCalled();

    await act(async () => deliver());
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  });
});
