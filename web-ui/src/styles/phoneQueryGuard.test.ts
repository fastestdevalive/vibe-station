import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MOBILE_QUERY } from "../hooks/useIsMobile";

const SRC = resolve(__dirname, "..");

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? cssFiles(p) : p.endsWith(".css") ? [p] : [];
  });
}

/** Every `@media <query> {` prelude in a stylesheet (comments stripped). */
function queries(css: string): string[] {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...src.matchAll(/@media\s+([^{;]+)\{/g)].map((m) => m[1]!.trim());
}

interface Vp { w: number; h: number; coarse: boolean }

/** Evaluate one media feature `(name: value)` / `(any-name)`; unknown features are false. */
function feature(f: string, vp: Vp): boolean {
  const m = /^\(\s*([\w-]+)\s*(?::\s*([^)]+?))?\s*\)$/.exec(f.trim());
  if (!m) return false;
  const [, name, v = ""] = m;
  const px = parseFloat(v);
  switch (name) {
    case "max-width": return vp.w <= px;
    case "min-width": return vp.w >= px;
    case "max-height": return vp.h <= px;
    case "min-height": return vp.h >= px;
    case "pointer":
    case "any-pointer": return v === (vp.coarse ? "coarse" : "fine");
    case "hover":
    case "any-hover": return v === (vp.coarse ? "none" : "hover");
    case "orientation": return v === (vp.w >= vp.h ? "landscape" : "portrait");
    case "prefers-reduced-motion":
    case "prefers-color-scheme":
    case "prefers-contrast": return false;
    default: return false;
  }
}

/** `a and b, c` (media-query list of `and` chains). */
function matches(q: string, vp: Vp): boolean {
  return q.split(",").some((alt) => {
    const a = alt.trim();
    if (/^not\b|\bor\b/.test(a)) return false;
    const feats = a.match(/\([^)]*\)/g) ?? [];
    return feats.length > 0 && feats.every((f) => feature(f, vp));
  });
}

const PHONES: Vp[] = [
  { w: 390, h: 300, coarse: true },
  { w: 390, h: 420, coarse: true },
  { w: 390, h: 844, coarse: true },
  { w: 360, h: 240, coarse: true },
];

describe("phone CSS query parity (the soft keyboard must never switch layouts)", () => {
  it("MOBILE_QUERY is the width-only literal", () => {
    expect(MOBILE_QUERY).toBe("(max-width: 768px)");
  });

  const all = cssFiles(SRC).flatMap((f) => queries(readFileSync(f, "utf8")).map((q) => ({ q, rel: relative(SRC, f).split("\\").join("/") })));

  it("finds the phone queries it is meant to guard", () => {
    expect(all.filter((x) => x.q === "(max-width: 768px)").length).toBeGreaterThan(20);
  });

  for (const vp of PHONES) {
    it(`${vp.w}x${vp.h} coarse: no query matches differently from the width alone`, () => {
      const bad = all
        .filter(({ q }) => {
          // Pure width queries (max-width only, no height/pointer) are the baseline; compare height/pointer ones.
          if (!/max-height|min-height|pointer|hover|orientation/.test(q)) return false;
          // A query is allowed only if keyboard-shrinking the height cannot flip it: it must match no more than at
          // the tall viewport of the same width (390x844), unless gated by a min-width >= 600px.
          const tall = matches(q, { ...vp, h: 844 });
          return matches(q, vp) !== tall && !/min-width:\s*(6\d\d|[7-9]\d\d|\d{4,})px/.test(q);
        })
        .map((x) => `${x.rel}: ${x.q}`);
      expect(bad).toEqual([]);
    });
  }

  it("no rule uses max-height / min-height for layout without a min-width >= 600px", () => {
    const bad = all
      .filter(({ q }) => /(max|min)-height/.test(q) && !/min-width:\s*(6\d\d|[7-9]\d\d|\d{4,})px/.test(q))
      .map((x) => `${x.rel}: ${x.q}`);
    expect(bad).toEqual([]);
  });

  it("no phone-width rule list adds a pointer / height clause (the old landscape widening)", () => {
    const bad = all.filter(({ q }) => /max-width:\s*(768|640)px\)\s*,[^{]*max-height/.test(q)).map((x) => `${x.rel}: ${x.q}`);
    expect(bad).toEqual([]);
  });
});
