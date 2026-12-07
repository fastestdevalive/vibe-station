import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** CSS only: no NEW focus-driven layout rule on the composer (the baseline hint swap is a component concern). */

const chatCss = readFileSync(resolve(__dirname, "../../styles/chat.css"), "utf8");
const composerCss = readFileSync(resolve(__dirname, "composer.css"), "utf8");

/** Every `{...}` rule (media wrappers flattened) as [selector, body]. */
function rules(src: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) out.push([m[1]!.replace(/\/\*[\s\S]*?\*\//g, "").trim(), m[2]!]);
  return out;
}

const LAYOUT_PROPS =
  /(^|;|\s)(display|width|min-width|max-width|height|min-height|max-height|padding[\w-]*|margin[\w-]*|border-width|border-(top|right|bottom|left)-width|border|flex[\w-]*|gap|visibility|position|inset|top|left|right|bottom|transform|font-size|line-height|order)\s*:/;

describe("composer chrome does not depend on focus or keyboard", () => {
  for (const [name, src] of [["chat.css", chatCss], ["composer.css", composerCss]] as const) {
    it(`${name}: no focus-driven composer/dock/footer rule changes size, display or layout`, () => {
      const bad = rules(src).filter(
        ([sel, body]) =>
          /\.chat-(composer|dock|pane__footer)[^,]*(:focus-within|:focus\b|:has\([^)]*:focus)|(:focus-within|:has\([^)]*:focus)[^,]*\.chat-(composer|dock)/.test(
            sel,
          ) && LAYOUT_PROPS.test(body),
      );
      expect(bad.map(([s]) => s)).toEqual([]);
    });
  }

  it("the shell has NO focus-driven change at all (caret is the only cue)", () => {
    const focus = rules(chatCss).filter(([s]) => s.includes(".chat-composer__shell:focus"));
    expect(focus).toEqual([]);
  });

  it("no composer/footer CSS keys off a keyboard attribute or visualViewport state", () => {
    for (const [sel] of [...rules(chatCss), ...rules(composerCss)]) {
      if (/\.chat-(composer|pane__footer|dock)/.test(sel)) expect(sel).not.toMatch(/keyboard|kbd-open|\[data-kb/i);
    }
  });
});
