import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createMockApi } from "@/api/mock";
import type { ApiInstance } from "@/api";
import { ensureDraftTextSync, readDraftText, setDraftText } from "./engine";
import { useDraftTextSelector } from "./useDraftTextSelector";

describe("useDraftTextSelector", () => {
  it("re-renders when what it selects changes, not on other drafts' keystrokes", () => {
    const api = createMockApi() as unknown as ApiInstance;
    ensureDraftTextSync(api);
    let renders = 0;
    renderHook(() => {
      renders += 1;
      useDraftTextSelector(api, () => readDraftText(api, "vibe:mine"));
    });
    const first = renders;

    act(() => setDraftText(api, "vibe:other", "typing"));
    expect(renders).toBe(first);

    act(() => setDraftText(api, "vibe:mine", "a title"));
    expect(renders).toBe(first + 1);
  });
});
