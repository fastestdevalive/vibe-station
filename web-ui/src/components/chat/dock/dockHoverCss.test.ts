import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "dock.css"), "utf8")
  + readFileSync(resolve(__dirname, "../plan/plan.css"), "utf8");

describe("dock row hover", () => {
  it("only the head paints a hover/focus/active background; descendants reset to transparent", () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: (m[1] ?? "").trim(), body: m[2] ?? "" }));
    for (const { sel, body } of rules) {
      if (!/background\s*:\s*var\(--bg-(hover|active)\)/.test(body)) continue;
      for (const one of sel.split(",").map((x) => x.trim())) {
        if (!/chat-dock-row/.test(one) || /plan-restore/.test(one)) continue;
        expect(one, one).toMatch(/chat-dock-row__head/);
        expect(one, one).not.toMatch(/__button:(hover|focus|active)\s*$/);
      }
    }
  });
  it("button and dismiss restate a transparent background on hover/focus/active", () => {
    const m = css.match(/\.chat-dock-row__button,[^{]*\{\s*background:\s*transparent;/);
    expect(m?.[0] ?? "").toMatch(/__button:hover/);
    expect(m?.[0] ?? "").toMatch(/__button:focus/);
    expect(m?.[0] ?? "").toMatch(/__button:active/);
    expect(m?.[0] ?? "").toMatch(/plan-tray__dismiss:hover/);
  });
});
