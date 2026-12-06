import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");

describe("dock limit / polish rules (loop 5)", () => {
  it("open list is capped by --dock-list-max", () => {
    expect(read("dock.css")).toMatch(/max-height:\s*var\(--dock-list-max,\s*280px\)/);
  });
  it("the plan list never scrolls on its own (the dock row list is the only scroller)", () => {
    const rule = /\.plan-list \{([^}]*)\}/.exec(read("../plan/plan.css"))?.[1] ?? "";
    expect(rule).not.toMatch(/overflow|max-height/);
  });
  it("ChatDock never uses height queries or viewport units", () => {
    const src = read("ChatDock.tsx");
    expect(src).not.toMatch(/innerHeight|\bvh\b|matchMedia/);
    expect(src).toMatch(/--dock-list-max/);
  });
  it("desktop Dismiss is 24x24, phone stays 44", () => {
    const plan = read("../plan/plan.css");
    expect(plan).toMatch(/\.plan-tray__dismiss \{[^}]*width: 24px;[^}]*height: 24px;/);
    expect(plan).toMatch(/max-width: 768px\) \{\s*\.plan-tray__dismiss \{[^}]*width: 44px;[^}]*height: 44px;/);
  });
  it("Terminal header controls: 24 desktop, 36 phone in a 44 header", () => {
    const chat = read("../../../styles/chat.css");
    expect(chat).toMatch(/\.agent-pane-header__controls > button \{[^}]*width: 24px;[^}]*height: 24px;/);
    expect(chat).toMatch(/\.agent-pane-header \{\s*min-height: 44px;/);
    expect(chat).toMatch(/\.agent-pane-header__controls > button \{\s*width: 36px;\s*height: 36px;/);
  });
  it("phone banner left padding is a literal 12px", () => {
    expect(read("../../accounts/accounts.css")).toMatch(/\.account-banner \{[^}]*padding: var\(--space-2\) 6px var\(--space-2\) 12px;/);
  });
});
