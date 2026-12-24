import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { useNewVibeChatRequest } from "./useNewVibeChatRequest";

describe("useNewVibeChatRequest", () => {
  it("opens once when the view is ready, then clears the request", () => {
    const open = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={[{ pathname: "/vibes/v-1", state: { newVibeChat: 1 } }]}>{children}</MemoryRouter>
    );
    const { result, rerender } = renderHook(
      ({ ready }) => {
        useNewVibeChatRequest(ready, open);
        return useLocation();
      },
      { wrapper, initialProps: { ready: false } },
    );
    expect(open).not.toHaveBeenCalled();

    rerender({ ready: true });
    rerender({ ready: true });

    expect(open).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBeNull();
    expect(result.current.pathname).toBe("/vibes/v-1");
  });
});
