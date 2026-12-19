import { afterEach, describe, expect, it, vi } from "vitest";
import { scrollIntoViewWithinScroller } from "./messageNav";

afterEach(() => vi.restoreAllMocks());

describe("scrollIntoViewWithinScroller", () => {
  it("puts an overflow:hidden ancestor back where scrollIntoView moved it, but leaves the chat scroller's own move", () => {
    const shell = document.createElement("div");
    const scroller = document.createElement("div");
    const target = document.createElement("div");
    shell.appendChild(scroller);
    scroller.appendChild(target);
    document.body.appendChild(shell);
    vi.spyOn(shell, "scrollHeight", "get").mockReturnValue(900);
    vi.spyOn(shell, "clientHeight", "get").mockReturnValue(800);
    target.scrollIntoView = vi.fn(() => {
      scroller.scrollTop = 120; // the move we want
      shell.scrollTop = 37; // the stray one that shifted the composer
    });

    scrollIntoViewWithinScroller(target, scroller);

    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(scroller.scrollTop).toBe(120);
    expect(shell.scrollTop).toBe(0);
    shell.remove();
  });
});
