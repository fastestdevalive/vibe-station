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
  it("subagent Detach buttons restate a transparent background on hover/focus/active", () => {
    const sub = readFileSync(resolve(__dirname, "../subagent.css"), "utf8");
    const m = sub.match(/\.chat-subagent-row__cell \.chat-subagent-row__delink:hover,[^{]*\{\s*background:\s*transparent;/);
    expect(m?.[0] ?? "").toMatch(/delink:focus/);
    expect(m?.[0] ?? "").toMatch(/delink:active/);
  });
  it("the legacy footer chip hover in chat.css never reaches a dock chip or list row", () => {
    const chat = readFileSync(resolve(__dirname, "../../../styles/chat.css"), "utf8");
    const rules = [...chat.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: (m[1] ?? "").trim(), body: m[2] ?? "" }));
    const hit = rules.filter(
      ({ sel, body }) => /chat-subagent-row__item[^,]*:(hover|active)/.test(sel) && /background\s*:/.test(body),
    );
    expect(hit.length).toBeGreaterThan(0);
    for (const { sel } of hit) expect(sel, sel).toMatch(/:not\(\[data-variant\]\)/);
    const sub = readFileSync(resolve(__dirname, "../subagent.css"), "utf8");
    // and the dock rules give hover --bg-hover, pressed --bg-active
    expect(sub).toMatch(/chat-subagent-row__item:not\(\.chat-subagent-row__item--disabled\):hover[^{]*\{\s*background:\s*var\(--bg-hover\)/);
    expect(sub).toMatch(/:active[^{]*\{\s*background:\s*var\(--bg-active\)/);
  });
});
