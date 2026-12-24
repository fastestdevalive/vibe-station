import { expect, it, vi } from "vitest";

it("reads an unfinished comment stored before `path` became `key`", async () => {
  localStorage.setItem("vst-comment-unfinished", JSON.stringify([{ id: "u", scopeId: "wt-1", path: "src/a.ts", target: { kind: "unknown" }, text: "x" }]));
  vi.resetModules();
  const { useUnfinishedStore } = await import("./unfinished");
  expect(useUnfinishedStore.getState().items[0]).toMatchObject({ key: "src/a.ts" });
  localStorage.clear();
});
