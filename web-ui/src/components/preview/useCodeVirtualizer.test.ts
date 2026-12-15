import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render } from "@testing-library/react";
import { createElement, useEffect } from "react";
import { DEFAULT_LH, useCodeVirtualizer, type UseCodeVirtualizerResult } from "./useCodeVirtualizer";

const LINES = Array.from({ length: 3_000 }, (_, i) => `const line${i} = ${i};`);

/** Mount the hook over a 500px-tall scroller; `fireResize` runs the measure span's ResizeObserver callback. */
function mountVirtualizer(width: number) {
  const size = { width };
  const scroller = document.createElement("div");
  scroller.getBoundingClientRect = () =>
    ({ top: 0, left: 0, right: size.width, bottom: 500, width: size.width, height: 500, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });
  Object.defineProperty(scroller, "clientWidth", { get: () => size.width, configurable: true });
  Object.defineProperty(scroller, "scrollHeight", { value: 60_000, configurable: true });

  let fireResize = () => {};
  const fireByEl = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private fire: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.fire = () => cb([], this as unknown as ResizeObserver);
        fireResize = this.fire;
      }
      observe(el: Element) {
        fireByEl.set(el, this.fire);
      }
      unobserve() {}
      disconnect() {}
    },
  );

  const latest = { current: null as unknown as UseCodeVirtualizerResult };
  function Harness(_props: { tick: number }) {
    const res = useCodeVirtualizer({ lines: LINES, scrollEl: scroller, enabled: true, highlightLine: null });
    useEffect(() => {
      latest.current = res;
    });
    return createElement("div", null, createElement("span", { ref: res.measureRef }, "0"), createElement("div", { ref: res.sizerRef }));
  }
  const { rerender } = render(createElement(Harness, { tick: 0 }));
  const scrollTo = (top: number) =>
    act(() => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    });
  /** Re-render a few times (the pending-anchor restore runs over several commits); scrollTop must stay put. */
  const expectScrollStays = (top: number) => {
    for (let t = 1; t <= 4; t++) {
      act(() => rerender(createElement(Harness, { tick: t })));
      expect(scroller.scrollTop).toBe(top);
    }
  };
  return {
    scroller,
    size,
    latest,
    scrollTo,
    expectScrollStays,
    fireResize: () => act(() => fireResize()),
    /** Run the ResizeObserver callback registered for `el` (e.g. the line-height measure span). */
    fireFor: (el: Element) => fireByEl.get(el)!(),
  };
}

describe("useCodeVirtualizer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("estimates one line per row even on a narrow (166px) scroller", () => {
    const { latest } = mountVirtualizer(166);
    expect(latest.current.virtualizer.getTotalSize()).toBe(3_000 * DEFAULT_LH);
  });

  it("a scroller width change neither re-applies an anchor nor writes scrollTop", () => {
    const v = mountVirtualizer(800);
    v.scrollTo(1000);
    let writes = 0;
    let top = v.scroller.scrollTop;
    Object.defineProperty(v.scroller, "scrollTop", {
      get: () => top,
      set: (next: number) => {
        writes++;
        top = next;
      },
      configurable: true,
    });
    v.size.width = 400;
    v.fireResize();
    v.expectScrollStays(1000);
    expect(writes).toBe(0);
    expect(v.latest.current.lh).toBe(DEFAULT_LH);
  });

  it("cancelAnchor() stops a queued metrics anchor from overwriting a programmatic scroll", () => {
    let lh = 20;
    vi.spyOn(window, "getComputedStyle").mockImplementation(() => ({ lineHeight: `${lh}px` }) as CSSStyleDeclaration);
    const v = mountVirtualizer(800);
    v.scrollTo(200); // an anchor at row ~10
    // The line-height change queues an anchor restore; cancelling in the same commit must leave the scroll alone.
    act(() => {
      v.scroller.scrollTop = 1000;
      v.latest.current.cancelAnchor();
      lh = 24;
      v.fireFor(v.latest.current.measureRef.current!);
    });
    v.expectScrollStays(1000);
  });
});
