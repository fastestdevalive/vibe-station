import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { NormalizedEvent } from "@/api/types";
import { useRetryLastMessage } from "./useRetryLastMessage";
import { ev } from "./useChat.testApi";

function mount() {
  let resolve!: (text: string | null) => void;
  let reject!: (e: unknown) => void;
  const live: NormalizedEvent[] = [ev("e1", { kind: "error", logSeq: 5 })];
  const send = vi.fn(async () => {});
  const onError = vi.fn();
  const hook = renderHook(
    ({ pending }: { pending: { turnId: string; message: string }[] }) =>
      useRetryLastMessage({
        sessionId: "s1",
        pending,
        getLiveEvents: () => live,
        findLastUserMessage: () =>
          new Promise<string | null>((res, rej) => {
            resolve = res;
            reject = rej;
          }),
        send,
        onError,
      }),
    { initialProps: { pending: [] as { turnId: string; message: string }[] } },
  );
  let running!: Promise<void>;
  const start = () => act(() => void (running = hook.result.current.retry()));
  const settle = (finish: () => void) =>
    act(async () => {
      finish();
      await running;
    });
  return { ...hook, live, send, onError, start, settle, found: (t: string) => settle(() => resolve(t)), fail: () => settle(() => reject(new Error("offline"))) };
}

describe("useRetryLastMessage", () => {
  it("is busy while searching, then sends what it found", async () => {
    const t = mount();
    t.start();
    expect(t.result.current.retrying).toBe(true);
    await t.found("old prompt");
    expect(t.send).toHaveBeenCalledWith("old prompt", []);
    expect(t.result.current.retrying).toBe(false);
  });

  it("drops the result when a newer user row or pending send appeared meanwhile", async () => {
    const row = mount();
    row.start();
    row.live.push(ev("e2", { kind: "user", logSeq: 6 }));
    await row.found("old prompt");
    expect(row.send).not.toHaveBeenCalled();

    const pend = mount();
    pend.start();
    pend.rerender({ pending: [{ turnId: "t2", message: "new" }] });
    await pend.found("old prompt");
    expect(pend.send).not.toHaveBeenCalled();
  });

  it("reports a failed search", async () => {
    const t = mount();
    t.start();
    await t.fail();
    expect(t.onError).toHaveBeenCalledWith(expect.any(String));
    expect(t.result.current.retrying).toBe(false);
  });
});
