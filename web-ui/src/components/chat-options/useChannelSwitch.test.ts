import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { useSupportedClis } from "@/hooks/useSupportedClis";
import { useModesStore } from "@/store/modesStore";
import { useChannelSwitch } from "./useChannelSwitch";

vi.mock("@/hooks/useSupportedClis", () => ({
  useSupportedClis: vi.fn(),
}));

const CLIS = [
  {
    id: "claude",
    supportsJson: true,
    importsNativeHistory: true,
    supportsTerminalComments: true,
  },
  {
    id: "pi",
    supportsJson: false,
    importsNativeHistory: false,
    supportsTerminalComments: false,
  },
] as unknown as NonNullable<ReturnType<typeof useSupportedClis>["clis"]>;

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    worktreeId: "w1",
    projectId: "p1",
    modeId: null,
    cli: "claude",
    channel: "tmux",
    type: "agent",
    isMain: false,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "s1",
    createdAt: new Date(0).toISOString(),
    ...overrides,
  };
}

const api = {
  getModes: vi.fn().mockResolvedValue([]),
  on: vi.fn().mockReturnValue(() => {}),
} as unknown as ApiInstance;

describe("useChannelSwitch", () => {
  beforeEach(() => {
    vi.mocked(useSupportedClis).mockReturnValue({ clis: CLIS, loading: false, error: null } as unknown as ReturnType<typeof useSupportedClis>);
    useModesStore.setState({ modes: new Map(), loaded: true });
  });

  it("does not require picking a mode when switching a 'No mode' terminal agent with a known cli", () => {
    const { result } = renderHook(() =>
      useChannelSwitch({
        api,
        session: makeSession({ modeId: null, cli: "claude" }),
        state: "idle",
        online: true,
        viewingEarlier: false,
      }),
    );

    expect(result.current?.disabledReason).toBeNull();
    expect(result.current?.toggleProps.needsMode).toBe(false);
    expect(result.current?.toggleProps.importsHistory).toBe(true);
  });

  it("requires picking a mode when neither modeId nor cli is known", () => {
    const { result } = renderHook(() =>
      useChannelSwitch({
        api,
        session: makeSession({ modeId: null, cli: undefined }),
        state: "idle",
        online: true,
        viewingEarlier: false,
      }),
    );

    expect(result.current?.disabledReason).toBeNull();
    expect(result.current?.toggleProps.needsMode).toBe(true);
  });

  it("disables Rich Chat switch when 'No mode' terminal agent's cli does not support json", () => {
    const { result } = renderHook(() =>
      useChannelSwitch({
        api,
        session: makeSession({ modeId: null, cli: "pi" }),
        state: "idle",
        online: true,
        viewingEarlier: false,
      }),
    );

    expect(result.current?.disabledReason).toBe("This agent has no Rich Chat.");
  });
});
