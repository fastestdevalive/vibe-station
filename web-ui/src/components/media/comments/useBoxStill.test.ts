import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { NewBox } from "@/components/comments/surface";
import { useBoxStill } from "./useBoxStill";
import type { VideoSurface } from "./videoSurface";

const resumed = (id: number): NewBox => ({
  kind: "new",
  id,
  threadId: `t${id}`,
  pick: null,
  target: { kind: "video", key: "a.mp4", timeMs: id * 1000 },
  picture: null,
  noPicture: false,
  error: null,
  text: "",
});

describe("useBoxStill", () => {
  it("keeps the box on screen its own answer when an earlier box's arrives late", async () => {
    const answers = new Map<number, (picture: Blob | null) => void>();
    const surface = {
      frameAt: (timeMs: number) => new Promise<Blob | null>((resolve) => answers.set(timeMs, resolve)),
      subscribe: () => () => undefined,
    } as unknown as VideoSurface;
    const first = resumed(1);
    const second = resumed(2);
    const { result, rerender } = renderHook(({ box }) => useBoxStill(box, surface), { initialProps: { box: first } });
    await act(async () => {});
    rerender({ box: second });
    await act(async () => {});
    const still = new Blob(["second"]);
    await act(async () => answers.get(2000)!(still));

    // The first one answers only now.
    await act(async () => answers.get(1000)!(null));

    expect(result.current).toMatchObject({ picture: still, pending: false, missing: false });
  });
});
