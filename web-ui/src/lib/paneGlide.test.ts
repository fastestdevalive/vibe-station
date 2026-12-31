import { describe, expect, it } from "vitest";
import { armGlide, matchPanes, playGlide } from "./paneGlide";

describe("matchPanes", () => {
  it("follows the split, then the tab it shows, and leaves the rest as new", () => {
    const before = [
      { key: "agent:a", group: "g1" },
      { key: "agent:b", group: "g2" },
    ];
    // `a` moved into a new split, `g1` shows another tab, `b` stayed.
    const now = [
      { key: "agent:c", group: "g1" },
      { key: "agent:a", group: "g3" },
      { key: "agent:b", group: "g2" },
    ];
    expect(matchPanes(before, now)).toEqual([before[0], undefined, before[1]]);
    expect(matchPanes(before, [{ key: "agent:a", group: "g9" }])).toEqual([before[0]]);
  });
});

describe("a second change before the first glide ends", () => {
  it("still leaves the content at its own size", () => {
    document.body.innerHTML = `<div class="base-workspace"><div class="base-group" data-group="g"><div class="base-group__body"><div></div></div></div></div>`;
    const box = document.querySelector<HTMLElement>(".base-workspace")!;
    const group = box.firstElementChild as HTMLElement;
    const content = group.querySelector<HTMLElement>(".base-group__body > div")!;
    let width = 1200;
    const rect = () => ({ left: 0, top: 0, width, height: 600 }) as DOMRect;
    group.getBoundingClientRect = rect;
    (group.firstElementChild as HTMLElement).getBoundingClientRect = rect;
    const ends: (() => void)[] = [];
    // Like the real one, `cancel` is heard later than it is called.
    Element.prototype.animate = () =>
      ({ cancel: () => undefined, addEventListener: (_: string, f: () => void) => ends.push(f) }) as unknown as Animation;

    for (const next of [800, 600]) {
      armGlide();
      width = next;
      playGlide(box);
      expect(content.style.width).toBe(`${next}px`);
    }
    ends.forEach((f) => f());
    expect(content.style.width).toBe("");
    expect(box.hasAttribute("data-gliding")).toBe(false);
  });
});
