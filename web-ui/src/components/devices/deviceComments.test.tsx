import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useDeviceUiStore } from "@/store/deviceUiStore";
import { useSpacesStore } from "@/store/spacesStore";
import { useDeviceComments } from "./deviceComments";

describe("device comments in a Space", () => {
  it("shows the checkout of an asked-for comment until the user picks another", () => {
    const members = ["wt-1", "wt-2"].map((baseId) => ({ kind: "worktree", baseId }));
    useSpacesStore.setState({ spaces: [{ id: "sp", name: "S", members } as never] });
    const { result } = renderHook(() => useDeviceComments({ kind: "space", id: "sp", dir: "" }, [], () => ({ x: 0, y: 0 })));
    const pick = (n: number) => {
      act(() => result.current.toggle(true));
      const item = useDeviceUiStore.getState().subMenu!.items[n + 1]!;
      act(() => ("onSelect" in item ? item.onSelect?.() : undefined));
    };

    pick(0);
    act(() => useDeviceUiStore.setState({ askedScope: { scopeKind: "worktree", scopeId: "wt-2" } }));
    expect(result.current.scope?.scopeId).toBe("wt-2");
    pick(0);
    expect(result.current.scope?.scopeId).toBe("wt-1");
  });
});
