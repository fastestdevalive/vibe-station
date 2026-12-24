import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { Session, TerminalReadiness } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useModesStore } from "@/store/modesStore";
import { useAgentRows } from "./useAgentRows";

vi.mock("@/store/modesStore", async (load) => ({
  ...(await load<typeof import("@/store/modesStore")>()),
  ensureLoaded: vi.fn(),
  retainSubscription: () => () => undefined,
}));

afterEach(() => vi.useRealTimers());

describe("useAgentRows", () => {
  it("offers a Terminal agent again once it stops working and its prompt is back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const session = { id: "s1", worktreeId: "wt-1", projectId: "p1", modeId: "m1", type: "agent", isMain: true, channel: "tmux", state: "working", createdAt: "2026-01-01T00:00:00Z" } as Session;
    useServerStore.setState({ sessions: [session] });
    useWorkspaceStore.setState({ sessionStates: { s1: "working" } });
    useModesStore.setState({ loaded: true, modes: new Map([["m1", { id: "m1", cli: "claude" }]]) as never });
    let now: TerminalReadiness = "unknown";
    const terminalReadiness = vi.fn(async () => now);
    const api = { terminalReadiness, getSupportedClis: async () => [{ id: "claude", supportsTerminalComments: true }] } as unknown as ApiInstance;
    const { result } = renderHook(() => useAgentRows(api, { scopeKind: "worktree", scopeId: "wt-1" }, true));
    await waitFor(() => expect(result.current[0]?.target).toBe("terminal"));

    // It stops, but the prompt is not drawn yet when the state change is read.
    act(() => useWorkspaceStore.setState({ sessionStates: { s1: "waiting_for_human" } }));
    await waitFor(() => expect(terminalReadiness).toHaveBeenCalledTimes(2));
    expect(result.current[0]?.target).toBe("none");

    now = "ready";
    await act(() => vi.advanceTimersByTimeAsync(5000));
    await waitFor(() => expect(result.current[0]).toMatchObject({ target: "terminal", canSend: true }));
  });
});
