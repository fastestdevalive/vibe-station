import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MapTopBar } from "./MapTopBar";
import type { MapAgent } from "./model/types";

const FULL = 480;
const agent = (id: string) => ({ id, name: id, session: { id }, status: "needs_approval", needsYou: true }) as unknown as MapAgent;
let barWidth = 600;
let resized: (() => void) | null = null;

function mount() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        resized = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  // The bar's buttons need FULL pixels with their labels, and less without them.
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => barWidth);
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
    return Math.max(barWidth, this.hasAttribute("data-compact") ? 200 : FULL);
  });
  render(
    <MapTopBar
      canWholeProject
      wholeProject={false}
      onToggleWholeProject={() => {}}
      needYou={[{ kind: "direct", id: "direct:p1:", title: "Direct agents", agents: [agent("a"), agent("b"), agent("c")] }]}
      onPickAgent={() => {}}
      onPickWorktree={() => {}}
      onOpenFind={() => {}}
      showMergedToggle
      showMerged={false}
      finishedCount={2}
      onToggleMerged={() => {}}
      isMobile={false}
      paneOpen
    />,
  );
  return document.querySelector<HTMLElement>(".map-topbar")!;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  barWidth = 600;
});

describe("the map's top bar", () => {
  it("has no place title: Whole project is the first thing in it", () => {
    const bar = mount();
    expect(bar.querySelector(".map-topbar__title")).toBeNull();
    expect(bar.firstElementChild).toBe(screen.getByRole("button", { name: "Whole project" }));
  });

  it("drops to icons and counts when its own width runs out, and gets the words back with room", () => {
    const bar = mount();
    expect(bar).not.toHaveAttribute("data-compact");

    barWidth = 360; // the agent pane opened; the window did not change
    act(() => resized!());
    expect(bar).toHaveAttribute("data-compact");
    for (const b of screen.getAllByRole("button")) {
      expect(b.getAttribute("aria-label")).toBeTruthy();
      expect(b.getAttribute("title")).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: /3 need you/ })).toHaveTextContent("3");
    expect(screen.getByRole("button", { name: /merged and done/ })).toHaveTextContent("2");

    barWidth = 600;
    act(() => resized!());
    expect(bar).not.toHaveAttribute("data-compact");
  });

  it("hides only the words in the compact bar, and never squeezes a button", () => {
    const css = readFileSync(resolve(__dirname, "../../styles/map.css"), "utf8");
    expect(css).toMatch(/\.map-topbar\[data-compact\] \.map-topbar__label \{\s*display: none;/);
    expect(css).toMatch(/\.map-topbar\[data-compact\] \.map-topbar__compact-icon \{\s*display: inline;/);
    expect(css).toMatch(/\.map-topbar > \* \{\s*flex: none;/);
  });
});
