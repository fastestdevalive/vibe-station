import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PinMeasurer } from "./pinMeasurer";
import { popoverPosition } from "./SelectionPopover";

function matchMedia(queries: (q: string) => boolean) {
  window.matchMedia = ((q: string) => ({
    matches: queries(q),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as never;
}

const rect = (top: number, bottom: number, left = 20) => ({ top, bottom, left, right: left + 100, width: 100, height: bottom - top, x: left, y: top, toJSON: () => {} }) as DOMRect;

afterEach(() => matchMedia(() => false));

describe("selection popover on touch (R89)", () => {
  const bounds = rect(0, 800, 0);
  it("keeps clear of the native callout: under the drag handles when there is room", () => {
    const pos = popoverPosition(rect(300, 320), bounds, 390, 844, true);
    expect(pos.top).toBeGreaterThanOrEqual(320 + 40);
  });
  it("goes above the callout when the selection is at the bottom of the screen", () => {
    const pos = popoverPosition(rect(780, 800), bounds, 390, 844, true);
    expect(pos.top).toBeLessThan(780 - 40);
  });
  it("desktop placement is unchanged (just above the selection)", () => {
    expect(popoverPosition(rect(300, 320), bounds, 1200, 800).top).toBe(300 - 32 - 6);
  });
});

describe("comment styles (7.2, 7.3)", () => {
  const css = (f: string) => readFileSync(resolve(__dirname, f), "utf8");
  it("the gutter + stays laid out (focusable / reachable by a screen reader) and only goes invisible", () => {
    const rule = /\.comment-plus \{[^}]*\}/.exec(css("../comments.css").replace(/\/\*[\s\S]*?\*\//g, ""))![0];
    expect(rule).not.toMatch(/display:\s*none/);
    expect(rule).toMatch(/opacity:\s*0/);
    expect(rule).toMatch(/pointer-events:\s*none/);
  });
  it("phones drop the saved card's 108px left margin (R1F-02)", () => {
    expect(css("../comments.css")).toMatch(/@media \(max-width: 768px\)[\s\S]*\.comment-rowstack \{\s*margin-left: 12px;/);
  });
  it("uses tokens only: no bare hex colours in the comment stylesheets", () => {
    expect(css("../comments.css")).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});

describe("comment pins on a coarse pointer (17)", () => {
  /** Two targets whose last characters sit 20px apart; the placements the measurer hands back. */
  function placements() {
    const host = document.createElement("div");
    const text = document.createElement("span");
    host.appendChild(text);
    document.body.appendChild(host);
    host.getBoundingClientRect = () => rect(0, 200);
    text.getBoundingClientRect = () => rect(0, 20);
    Object.defineProperty(host, "clientHeight", { value: 200, configurable: true });
    const ranges = [rect(10, 30), rect(30, 50)]; // (top, bottom): line centres 20 and 40
    let i = 0;
    const proto = Range.prototype as unknown as { getClientRects: () => DOMRectList };
    const original = proto.getClientRects;
    proto.getClientRects = () => [ranges[i++ % 2]!] as unknown as DOMRectList;
    text.textContent = "abcdef";
    const m = new PinMeasurer();
    const out: Array<{ top: number; ids: string[] }[]> = [];
    m.register({ host, textEl: () => text, targets: () => [{ id: "a", pin: 1, endCol: 3 }, { id: "b", pin: 2, endCol: 6 }], apply: (p) => out.push(p) });
    m.flush();
    proto.getClientRects = original;
    host.remove();
    return out[0]!;
  }

  it("merges pins closer than 24px (an 18px pin on a fine pointer merges only below 18px)", () => {
    matchMedia((q) => q === "(pointer: coarse)");
    expect(placements()).toHaveLength(1);
    matchMedia(() => false);
    expect(placements()).toHaveLength(2);
  });

  it("the stylesheet gives touch a 28px gutter, 22px pins and a 30px-wide hit area", () => {
    const css = readFileSync(resolve(__dirname, "../comments.css"), "utf8");
    expect(css).toMatch(/@media \(pointer: coarse\) \{\s*\.preview-body\[data-comment-surface\] \{\s*--comment-gutter-w: 28px;\s*--comment-pin-size: 22px;/);
    expect(css).toMatch(/\.comment-pin-stack > \.comment-pin::before \{[^}]*inset: -4px;/);
  });
});
