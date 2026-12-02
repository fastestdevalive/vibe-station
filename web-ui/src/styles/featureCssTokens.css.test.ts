import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** chat-ui-polish: every var(--x) used by the feature CSS is defined (a token, or a custom property set in some CSS/TSX). */
const ROOT = resolve(__dirname, "..");
const FILES = [
  "components/chat-options/chat-options.css",
  "components/chat/subagent.css",
  "components/chat/dock/dock.css",
  "components/chat/outline/outline.css",
];

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(css|tsx?)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}

describe("feature CSS custom properties", () => {
  const defined = new Set<string>();
  for (const f of walk(ROOT)) {
    for (const m of readFileSync(f, "utf8").matchAll(/(--[a-zA-Z0-9_-]+)["']?\s*[:=,]/g)) defined.add(m[1]!);
  }
  for (const file of FILES) {
    it(`${file} references only defined custom properties`, () => {
      const css = readFileSync(resolve(ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const missing = [...new Set([...css.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g)].map((m) => m[1]!))].filter(
        (n) => !defined.has(n),
      );
      expect(missing).toEqual([]);
    });
  }
});

describe("phone transcript top reserve", () => {
  it("the message list starts below the Chat options + Find pair on phones", () => {
    const css = readFileSync(resolve(ROOT, "styles/chat.css"), "utf8");
    expect(css).toMatch(/@media \(max-width: 640px\) \{[^@]*?\.chat-pane__body \.chat-message-list \{\s*padding-top: calc\(var\(--space-2\) \+ 40px \+ var\(--space-2\)\)/);
  });
});
