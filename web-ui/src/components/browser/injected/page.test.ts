import { afterEach, describe, expect, it, vi } from "vitest";
import { handlePageRequest } from "./page";

describe("reveal", () => {
  afterEach(() => vi.restoreAllMocks());

  /** An element three windows tall, at the top of the page. */
  function tall() {
    document.body.innerHTML = '<div id="tall"></div>';
    const el = document.getElementById("tall")!;
    el.getBoundingClientRect = () => new DOMRect(0, 0, 100, window.innerHeight * 3);
    const scrollIntoView = vi.fn();
    el.scrollIntoView = scrollIntoView;
    const scrollBy = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    return { scrollIntoView, scrollBy };
  }

  it("shows the start of an element taller than the window, not its middle", async () => {
    const { scrollIntoView, scrollBy } = tall();
    await handlePageRequest({ op: "reveal", target: { selector: "#tall" } });
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "start" }));
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it("brings a box drawn inside it to the middle of the window", async () => {
    const { scrollBy } = tall();
    await handlePageRequest({ op: "reveal", target: { selector: "#tall" }, part: { x: 0, y: 1000, width: 50, height: 40 } });
    expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ top: 1020 - window.innerHeight / 2 }));
  });
});
