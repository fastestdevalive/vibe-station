import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useVoicePlayback } from "./useVoicePlayback";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("aborts playback on scope change and ignores the old response", async () => {
  let resolve!: (response: unknown) => void;
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => new Promise((r) => { resolve = r; }));
  vi.stubGlobal("fetch", fetchMock);
  const create = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: vi.fn() });
  const { result, rerender } = renderHook(({ scope }) => useVoicePlayback(scope), { initialProps: { scope: "one" } });
  act(() => { void result.current.play("Ready"); });
  const signal = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal;
  expect(signal.aborted).toBe(false);
  rerender({ scope: "two" });
  expect(signal.aborted).toBe(true);
  await act(async () => { resolve({ ok: true, blob: async () => new Blob() }); });
  expect(create).not.toHaveBeenCalled();
  expect(result.current.error).toBeNull();
});
