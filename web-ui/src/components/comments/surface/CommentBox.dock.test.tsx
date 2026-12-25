import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommentBox } from "./CommentBox";

vi.mock("@/hooks/useIsMobile", () => ({ useIsMobile: () => false }));

// A frame only as tall as its content (the video player): a docked box makes it taller, a floating one doesn't.
const STAGE = 286;
const BOX = 160;
const observers = new Set<() => void>();
const resize = () => observers.forEach((cb) => cb());

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private cb: () => void) {}
      observe() {
        observers.add(this.cb);
      }
      disconnect() {
        observers.delete(this.cb);
      }
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const floating = !!this.querySelector(".cm-pop--float");
    return new DOMRect(0, 0, 508, floating ? STAGE : STAGE + BOX);
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(BOX);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  observers.clear();
});

it("settles docked instead of flipping when docking changes the frame's height", () => {
  render(
    <CommentBox mode="write" anchor={new DOMRect(250, 140, 0, 0)} number={1} label={{ name: "Frame" }} onSubmit={() => {}} onCancel={() => {}} />,
  );
  const sides: string[] = [];
  for (let i = 0; i < 4; i++) {
    act(() => resize());
    sides.push(screen.getByRole("dialog").dataset.side!);
  }
  expect(sides).toEqual(["docked", "docked", "docked", "docked"]);
});

it("is never laid out docked before it floats, so nothing is measured on a shortened stage", () => {
  const docked: boolean[] = [];
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    docked.push(!this.querySelector(".cm-pop--float"));
    return new DOMRect(0, 0, 900, 800);
  });
  render(
    <CommentBox mode="write" anchor={new DOMRect(250, 140, 80, 20)} number={1} label={{ name: "Row" }} onSubmit={() => {}} onCancel={() => {}} />,
  );
  expect(screen.getByRole("dialog").dataset.side).toBe("below");
  expect(docked).not.toHaveLength(0);
  expect(docked).not.toContain(true);
});
