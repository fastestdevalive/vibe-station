import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * chat-ui-polish font audit: the chat font-size control ("Aa -/+") rescales the
 * --font-size-* tokens and --font-size-base / --fs-body-sans on the chat pane
 * (ChatPane.tsx), so feature CSS must size text through those tokens (and
 * --font-mono / --font-sans for families), never hard-coded px/rem.
 */
const ROOT = resolve(__dirname, "..");
const STRICT = [
  "styles/chat.css",
  "components/chat/composer.css",
  "components/chat/diff/diff.css",
  "components/chat/dock/dock.css",
  "components/chat/plan/plan.css",
  "components/chat/subagent.css",
  "components/chat/scrollRegion.css",
  "components/chat-options/chat-options.css",
  "styles/tasks.css",
  "styles/fresh-dialog.css",
  "components/accounts/accounts.css",
];
// Files that predate the feature and size text with non-scaling --fs-* tokens
// or fixed px (unchanged from baseline 0b3579817); not touched by this audit.
const LEGACY_ALLOW: Record<string, string> = {
  "components/chat/find/find.css": "pre-feature find bar: fixed px captions, unchanged",
  "components/chat/outline/outline.css": "pre-feature turn chain: --fs-* tokens and fixed px, unchanged",
};
// "file:px-value" exceptions inside strict files, with the reason.
const PX_ALLOW: Record<string, string> = {
  "styles/chat.css:10px": ".ctx-meter: pre-feature context meter, unchanged from baseline",
  "styles/chat.css:font:400 11px/1 var(--font-mono)": ".ctx-meter label shorthand: pre-feature, unchanged from baseline",
};

// Only tokens the chat pane rescales (ChatPane / chatFontVars): --font-size-* and --fs-body-sans. The other --fs-*
// (ui / meta / micro / title) are fixed app-wide and do NOT follow the size control: list them in FS_ALLOW with a reason.
const FONT_SIZE_OK = /^(var\(--(font-size-(xs|sm|base|lg|xl|2xl|3xl|code)|fs-body-sans)\)|inherit|calc\(var\(--[a-z0-9-]+\) *[-+*/] *[0-9.]+(px)?\)|[0-9.]+(em|%))$/;
// "file:value" non-scaling --fs-* uses that are deliberate.
const FS_ALLOW: Record<string, string> = {
  "components/accounts/accounts.css:var(--fs-input)": "phone input text must stay >=16px (iOS zooms the page on focus below it)",
};
const FAMILY_OK = /^(var\(--font-(mono|sans|ui|prose|family)(, *[^)]*)?\)|inherit)$/;

function decls(css: string, prop: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;}]+)`, "g");
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(re)) out.push((m[1] ?? "").trim());
  return out;
}

describe("feature CSS font tokens", () => {
  for (const file of STRICT) {
    it(`${file} sizes text with tokens only`, () => {
      const css = readFileSync(resolve(ROOT, file), "utf8");
      const bad = decls(css, "font-size").filter(
        (v) => !FONT_SIZE_OK.test(v) && !PX_ALLOW[`${file}:${v}`] && !FS_ALLOW[`${file}:${v}`],
      );
      expect(bad).toEqual([]);
      const badFam = decls(css, "font-family").filter((v) => !FAMILY_OK.test(v));
      expect(badFam).toEqual([]);
      // `font:` shorthand sets size + family at once: only `inherit` (or nothing hard-coded) is allowed.
      const badShort = decls(css, "font").filter((v) => v !== "inherit" && !PX_ALLOW[`${file}:font:${v}`]);
      expect(badShort).toEqual([]);
    });
  }
  it("the shorthand/size matchers reject what they should", () => {
    expect(FONT_SIZE_OK.test("var(--fs-ui)")).toBe(false);
    expect(FONT_SIZE_OK.test("var(--fs-meta)")).toBe(false);
    expect(FONT_SIZE_OK.test("var(--fs-body-sans)")).toBe(true);
    expect(FONT_SIZE_OK.test("13px")).toBe(false);
    expect(decls("a{font: 12px/1 x;}", "font")).toEqual(["12px/1 x"]);
    expect(decls("a{font-size: 12px;}", "font")).toEqual([]);
  });
  it("allowlist entries carry a reason", () => {
    for (const why of [...Object.values(FS_ALLOW), ...Object.values(PX_ALLOW)]) expect(why.length).toBeGreaterThan(10);
  });
  it("legacy allowlist entries exist and carry a reason", () => {
    for (const [file, why] of Object.entries(LEGACY_ALLOW)) {
      expect(why.length).toBeGreaterThan(10);
      expect(() => readFileSync(resolve(ROOT, file), "utf8")).not.toThrow();
    }
  });
});
