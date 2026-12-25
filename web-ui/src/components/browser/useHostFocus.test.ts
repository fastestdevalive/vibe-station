import { renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { useHostFocus } from "./useHostFocus";

describe("useHostFocus", () => {
  // Dev builds run every effect twice on mount: the claim is released and made again.
  it("a page opened while hidden stays the agent's page under StrictMode", () => {
    const client = createMockApi();
    const focus = vi.spyOn(client, "browserPaneFocus");
    const containerRef = { current: null };
    renderHook(
      () =>
        useHostFocus({
          client,
          scopeKind: "worktree",
          scopeId: "wt-1",
          containerRef,
          targetId: "t-strict",
          visible: false,
          openSeq: 1,
          openWhileHidden: true,
        }),
      { wrapper: StrictMode },
    );
    expect(focus.mock.lastCall?.slice(0, 4)).toEqual(["t-strict", "worktree", "wt-1", true]);
  });
});
