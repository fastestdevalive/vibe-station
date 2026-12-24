import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import type { Space } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useSpacesStore } from "@/store/spacesStore";
import type { BaseRef } from "@/lib/baseLayout";
import { useBaseGuard } from "./useBaseBridge";

const base: BaseRef = { kind: "space", id: "sp-1", dir: "" };

function renderGuard() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={["/spaces/sp-1"]}>{children}</MemoryRouter>
  );
  return renderHook(
    () => {
      useBaseGuard(base);
      return useLocation().pathname;
    },
    { wrapper },
  );
}

describe("useBaseGuard on a cold link", () => {
  beforeEach(() => {
    useServerStore.setState({ loaded: true });
    useSpacesStore.setState({ spaces: [], loaded: false });
  });

  it("waits for the spaces list, then leaves a missing space", () => {
    const { result } = renderGuard();
    expect(result.current).toBe("/spaces/sp-1");

    act(() => useSpacesStore.getState().setSpaces([]));
    expect(result.current).toBe("/");
  });

  it("stays on a space that exists", () => {
    const { result } = renderGuard();

    act(() => useSpacesStore.getState().setSpaces([{ id: "sp-1", rev: 1, members: [] } as unknown as Space]));
    expect(result.current).toBe("/spaces/sp-1");
  });
});
