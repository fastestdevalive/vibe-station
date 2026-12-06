import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ScrollRegion } from "./ScrollRegion";

const css = readFileSync(resolve(__dirname, "scrollRegion.css"), "utf8");
const chatCss = readFileSync(resolve(__dirname, "../../styles/chat.css"), "utf8");

function sizes(el: HTMLElement, scrollWidth: number, clientWidth: number) {
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
}

describe("ScrollRegion", () => {
  it("is a focusable named region", () => {
    render(<ScrollRegion label="Tool output"><pre>x</pre></ScrollRegion>);
    const region = screen.getByRole("region", { name: "Tool output" });
    // Nothing overflows (jsdom has no layout): not a tab stop.
    expect(region.getAttribute("tabindex")).toBe("-1");
    sizes(region, 1000, 400);
    fireEvent.scroll(region);
    expect(region.getAttribute("tabindex")).toBe("0");
  });

  it("fades only the edges that have more content", () => {
    const { container } = render(<ScrollRegion label="Diff"><pre>x</pre></ScrollRegion>);
    const box = container.querySelector<HTMLElement>(".scroll-region")!;
    const scroller = screen.getByRole("region", { name: "Diff" });
    sizes(scroller, 1000, 400);
    fireEvent.scroll(scroller);
    expect([box.dataset.fadeStart, box.dataset.fadeEnd]).toEqual(["false", "true"]);
    scroller.scrollLeft = 300;
    fireEvent.scroll(scroller);
    expect([box.dataset.fadeStart, box.dataset.fadeEnd]).toEqual(["true", "true"]);
    scroller.scrollLeft = 600;
    fireEvent.scroll(scroller);
    expect([box.dataset.fadeStart, box.dataset.fadeEnd]).toEqual(["true", "false"]);
  });

  it("no fade when the content fits", () => {
    const { container } = render(<ScrollRegion label="Fits"><pre>x</pre></ScrollRegion>);
    const box = container.querySelector<HTMLElement>(".scroll-region")!;
    const scroller = screen.getByRole("region", { name: "Fits" });
    sizes(scroller, 300, 400);
    fireEvent.scroll(scroller);
    expect([box.dataset.fadeStart, box.dataset.fadeEnd]).toEqual(["false", "false"]);
  });

  it("CSS: scrolls inside, fades at the edges, shows a focus ring, no wrapping for tool output and diffs", () => {
    expect(css).toMatch(/\.scroll-region__scroller \{[^}]*overflow-x: auto/);
    expect(css).toMatch(/\.scroll-region__scroller:focus-visible \{[^}]*outline: 2px solid/);
    expect(css).toMatch(/\.scroll-region__fade--end \{[^}]*linear-gradient\(to right, transparent, var\(--scroll-fade-bg\)\)/);
    expect(css).toMatch(/\.scroll-region--tool > \.scroll-region__scroller > \.chat-tool-entry__pre \{[^}]*white-space: pre;/);
    expect(css).toMatch(/\.scroll-region--diff > \.scroll-region__scroller \.diff-line-text \{[^}]*white-space: pre;/);
    expect(css).toMatch(/\.scroll-region--diff \.diff-line > \.diff-gutter \{[^}]*position: sticky;[^}]*background-color: var\(--bg-card\)/);
    expect(css).toMatch(/\.diff-gutter:nth-child\(1\) \{ left: 0; \}/);
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("CSS: phones reserve room for the find button", () => {
    expect(chatCss).not.toMatch(/@media \(max-width: 640px\) \{\s*\.chat-composer__hint/);
    // The viewport itself must NOT get a min-height (it overflowed the footer when the keyboard shrank the pane).
    expect(chatCss).not.toMatch(/\.chat-pane__viewport \{\s*min-height: calc\(var\(--space-2\) \+ 40px\)/);
    expect(chatCss).toMatch(/\.chat-pane__body \.chat-message-list \{\s*padding-top: calc\(var\(--space-2\) \+ 40px/);
  });
});
