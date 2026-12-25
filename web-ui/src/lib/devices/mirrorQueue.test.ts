import { describe, expect, it } from "vitest";
import type { DeviceAction } from "@/api/types";
import { createMirrorQueue } from "./mirrorQueue";

describe("mirror queue", () => {
  it("keeps each device's actions in order and adds up only the scrolls still waiting", async () => {
    const done: string[] = [];
    let release = () => {};
    const busy = new Promise<void>((resolve) => (release = resolve));
    const queue = createMirrorQueue(async (id, a) => {
      if (done.length === 0) await busy;
      done.push(`${id} ${a.type}${a.type === "scroll" ? ` ${a.dy}` : ""}`);
    }, () => {});
    const scroll = (dy: number): DeviceAction => ({ type: "scroll", x: 0, y: 0, dx: 0, dy });
    queue.send("a", { type: "press", button: "home" });
    queue.send("a", scroll(1));
    queue.send("a", scroll(2));
    queue.send("a", { type: "key", code: "Enter" });
    queue.send("a", scroll(4));
    release();
    await new Promise((resolve) => setTimeout(resolve));
    expect(done).toEqual(["a press", "a scroll 3", "a key", "a scroll 4"]);
  });
});
