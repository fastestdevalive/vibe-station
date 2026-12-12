import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "motion.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the first rule whose selector list contains `sel`. */
function ruleFor(sel: string): string {
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1]!.split(",").map((s) => s.trim()).includes(sel)) return m[2]!;
  }
  throw new Error(`no rule for ${sel}`);
}

// M3: the promotion never blends two composer images, and the page does not cross-fade under it.
describe("motion.css — draft -> live never cross-fades the composer (M3)", () => {
  it("never shows the draft's composer, shortcut bar or page image", () => {
    for (const n of ["vs-composer", "vs-composer-hint", "root"]) {
      const r = ruleFor(`html.vs-promote::view-transition-old(${n})`);
      expect(r, n).toMatch(/animation:\s*none/);
      expect(r, n).toMatch(/opacity:\s*0\b/);
    }
  });

  it("shows only the live chat composer, at full opacity from frame 0, unblended", () => {
    for (const n of ["vs-composer", "vs-composer-hint", "root"]) {
      const r = ruleFor(`html.vs-promote::view-transition-new(${n})`);
      expect(r, n).toMatch(/animation:\s*none/);
      expect(r, n).toMatch(/opacity:\s*1\b/);
      expect(r, n).toMatch(/mix-blend-mode:\s*normal/);
    }
  });

  it("no plus-lighter and no unscoped composer image fade anywhere", () => {
    expect(css).not.toMatch(/plus-lighter/);
    expect(css).not.toMatch(/(^|[\s,])::view-transition-(old|new)\(vs-composer\)/);
  });

  it("only a shortcut bar without a counterpart fades, and only late", () => {
    expect(ruleFor("html.vs-promote::view-transition-old(vs-composer-hint):only-child")).toMatch(/vs-late-out/);
    expect(ruleFor("html.vs-promote::view-transition-new(vs-composer-hint):only-child")).toMatch(/vs-late-in/);
  });

  it("the card shares the move's curve, is clipped and is never faded (it keeps its look until it has collapsed)", () => {
    expect(ruleFor("::view-transition-group(vs-composer-card)")).toMatch(/animation-timing-function:\s*var\(--vs-ease-move\)/);
    expect(ruleFor("::view-transition-group(vs-composer-card)")).toMatch(/animation-duration:\s*var\(--vs-dur-move\)/);
    expect(ruleFor("::view-transition-image-pair(vs-composer-card)")).toMatch(/overflow:\s*hidden/);
    const old = ruleFor("::view-transition-old(vs-composer-card)");
    expect(old).toMatch(/animation:\s*none/);
    expect(old).toMatch(/opacity:\s*1/);
  });

  it("the logo/caption band shares the move's curve and is clipped", () => {
    expect(ruleFor("::view-transition-group(vs-composer-band)")).toMatch(/animation-timing-function:\s*var\(--vs-ease-move\)/);
    expect(ruleFor("::view-transition-image-pair(vs-composer-band)")).toMatch(/overflow:\s*hidden/);
  });

  it("a promoting draft's disabled controls are not dimmed (Start keeps the chat's disabled Send look)", () => {
    const sel = '.draft-composer[data-vs-promoting] .chat-composer__shell :is(:disabled, [aria-disabled="true"]):not(.chat-composer__send)';
    const at = css.indexOf(sel);
    expect(at).toBeGreaterThan(-1);
    expect(css.slice(at, css.indexOf("}", at))).toMatch(/opacity:\s*1\b/);
    expect(ruleFor(".draft-composer[data-vs-promoting] .chat-composer__shell")).toMatch(/pointer-events:\s*none/);
  });

  it("a promoting Start keeps the chat's disabled Send look (shared primary colours at 0.5), icon-only where Send is", () => {
    const r = ruleFor(".draft-composer[data-vs-promoting] .btn.btn--primary.chat-composer__send:disabled");
    expect(r).toMatch(/background:\s*var\(--accent\)/);
    expect(r).toMatch(/color:\s*var\(--bg-primary\)/);
    expect(r).not.toMatch(/opacity/);
    expect(css).toMatch(/@container composer \(max-width: 440px\)\s*\{\s*\.draft-composer\[data-vs-promoting\] \.draft-composer__start-label\s*\{\s*display:\s*none/);
  });

  it("a promoting draft's shortcut bar takes the chat hint's look (muted, no wallpaper halo) before the hand-over", () => {
    const r = ruleFor(".draft-composer[data-vs-promoting] .draft-composer__stage-inner .draft-composer__hint");
    expect(r).toMatch(/color:\s*var\(--fg-muted\)/);
    expect(r).toMatch(/text-shadow:\s*none/);
  });
});
