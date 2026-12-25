import { describe, expect, it, vi } from "vitest";
import { claimTarget, replayFocus } from "./targetHosts";

describe("hosts sharing a target", () => {
  it("lets only the most recently focused answer, and says nothing while another host remains", () => {
    const a = claimTarget("t", vi.fn());
    const b = claimTarget("t", vi.fn());
    b.promote();
    expect([a.isFirst(), b.isFirst()]).toEqual([false, true]);
    expect(b.release()).toBe(false);
    expect(a.isFirst()).toBe(true);
    expect(a.release()).toBe(true);
  });

  it("replays focus after a reconnect oldest first, once however many hosts ask", async () => {
    const sent: string[] = [];
    const [x, y, z] = ["x", "y", "z"].map((id) => claimTarget(id, () => sent.push(id)));
    y!.promote();
    x!.promote();
    replayFocus();
    replayFocus();
    await Promise.resolve();
    // `z` was never focused.
    expect(sent).toEqual(["y", "x"]);
    for (const claim of [x, y, z]) claim!.release();
  });
});
