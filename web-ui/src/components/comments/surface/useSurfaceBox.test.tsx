import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createFixtureSurface } from "./fixture/fixtureSurface";
import { makeRect } from "./rects";
import { useSurfaceBox } from "./useSurfaceBox";

const pick = { rect: makeRect(30, 120, 0, 0), point: true };

/** A surface whose `freeze` lands only when told to. */
function slowSurface() {
  let land = () => {};
  const surface = createFixtureSurface();
  const freeze = vi.fn(() => new Promise<void>((resolve) => (land = resolve)));
  const unfreeze = vi.fn();
  Object.assign(surface, { freeze, unfreeze });
  return { surface, freeze, unfreeze, land: () => act(async () => land()) };
}

describe("useSurfaceBox owns the freeze", () => {
  it("freezes once across a pick and a re-pick, keeping the typed text", async () => {
    const { surface, freeze, unfreeze, land } = slowSurface();
    const { result } = renderHook(() => useSurfaceBox(surface));
    act(() => void result.current.freeze());
    act(() => result.current.startNew(pick));
    act(() => result.current.setText("half a thought"));
    await land();
    const id = (result.current.box as { id: number }).id;
    act(() => result.current.startNew({ ...pick, rect: makeRect(200, 400, 0, 0) }));
    expect(result.current.box).toMatchObject({ id, text: "half a thought" });
    expect(freeze).toHaveBeenCalledTimes(1);
    expect(unfreeze).not.toHaveBeenCalled();
  });

  it("thaws only after a freeze still on its way has landed", async () => {
    const { surface, unfreeze, land } = slowSurface();
    const { result } = renderHook(() => useSurfaceBox(surface));
    act(() => result.current.startNew(pick));
    act(() => result.current.close());
    expect(unfreeze).not.toHaveBeenCalled();
    await land();
    expect(unfreeze).toHaveBeenCalledTimes(1);
  });

  it("thaws a pick that opens nothing", async () => {
    const { surface, unfreeze, land } = slowSurface();
    const { result } = renderHook(() => useSurfaceBox(surface));
    act(() => void result.current.freeze());
    await land();
    act(() => result.current.release());
    expect(unfreeze).toHaveBeenCalledTimes(1);
  });

  it("hands typed text over when the surface moves to another page", async () => {
    const onAbandon = vi.fn();
    const first = createFixtureSurface();
    const { result, rerender } = renderHook((surface) => useSurfaceBox(surface, { onAbandon }), { initialProps: first });
    await act(async () => result.current.startNew(pick));
    act(() => result.current.setText("keep me"));
    rerender({ ...createFixtureSurface(), key: "elsewhere" });
    expect(onAbandon).toHaveBeenCalledWith(expect.objectContaining({ text: "keep me" }));
    expect(result.current.box).toBeNull();
  });
});
