import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tasks = readFileSync(resolve(__dirname, "../../styles/tasks.css"), "utf8");
const dock = readFileSync(resolve(__dirname, "../chat/dock/dock.css"), "utf8");

const body = (css: string, sel: string) => {
  const esc = sel.replace(/[.[\]()*+?^$|\\]/g, "\\$&");
  const m = css.match(new RegExp(`(?:^|\\n|\\})\\s*${esc}\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`selector not found: ${sel}`);
  return m[1] ?? "";
};
const decl = (b: string, prop: string) => b.match(new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+);`))?.[1]?.trim();

describe("task tray is a dock card (board 2f)", () => {
  it("the shell has exactly the dock row's chrome", () => {
    const row = body(dock, ".chat-dock-row");
    const shell = body(tasks, ".task-tray__shell");
    for (const prop of ["border", "border-radius", "background"]) {
      expect(decl(shell, prop), prop).toBe(decl(row, prop));
    }
    expect(decl(shell, "margin")).toBe("0");
    expect(decl(shell, "padding")).toBe("0");
  });

  it("the dot sits on the column edge, flush with the tray bottom, and uses the card fill", () => {
    expect(decl(body(tasks, ".task-tray__dot"), "right")).toBe("0");
    expect(decl(body(tasks, ".task-tray__dot"), "bottom")).toBe("0");
    expect(decl(body(tasks, ".task-tray__dot"), "background")).toBe("var(--bg-card)");
    expect(decl(body(tasks, '.task-tray[data-mode="dot"] .task-tray__shell'), "background")).toBe("var(--bg-card)");
  });

  it("the dot diameter is head + the shell's two borders", () => {
    expect(decl(body(tasks, ".task-tray"), "--task-tray-shell-gap")).toBe("var(--border-width)");
    expect(decl(body(tasks, ".task-tray"), "--task-tray-dot-d")).toBe("calc(var(--task-tray-chip-h) + 2 * var(--task-tray-shell-gap))");
  });

  it("no per-element hover background on the head's children, only head / chip / rows paint", () => {
    const rules = [...tasks.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: (m[1] ?? "").trim(), body: m[2] ?? "" }));
    for (const { sel, body: b } of rules) {
      if (!/background\s*:\s*var\(--bg-(hover|active)\)/.test(b)) continue;
      for (const one of sel.split(",").map((x) => x.trim())) {
        if (!/task-tray/.test(one) || /task-tray__dot/.test(one)) continue;
        expect(one, one).toMatch(/^\.task-tray__(chip|head|row):(hover|active)$/);
      }
    }
  });

  it("the chip, head and rows restate a transparent background for every state", () => {
    const m = tasks.match(/\.task-tray__chip:hover,[^{]*\{\s*background:\s*transparent;/);
    expect(m?.[0] ?? "").toMatch(/__head:focus/);
    expect(m?.[0] ?? "").toMatch(/__row:active/);
  });

  it("the open tray's list is capped by the dock's own limit (the tray inherits --dock-limit)", () => {
    const list = body(tasks, ".task-tray__list");
    expect(list).toMatch(/var\(--dock-limit, 240px\) - var\(--task-tray-chip-h\) - 2 \* var\(--border-width\)/);
  });

  it("the dot's hit area never bleeds past the dock's bottom/right edge (it would add a dock scrollbar)", () => {
    const before = body(tasks, ".task-tray__dot::before");
    expect(decl(before, "inset")).toBe("-4px 0 0 -4px");
  });

  it("dot mode un-clips the dock only when the dot is its sole content", () => {
    const sole = ".chat-pane__footer > .chat-dock:has(.task-tray[data-mode=\"dot\"]):not(:has(.chat-dock__rows > *, .chat-dock__after > :not(.task-tray)))";
    expect(decl(body(tasks, sole), "overflow")).toBe("visible");
  });

  it("with other dock cards the tray keeps a dot-high lane in every mode (dot never covers a card, dot -> strip never collapses)", () => {
    const lane = ".chat-dock:has(.chat-dock__rows > *, .chat-dock__after > :not(.task-tray)) .task-tray";
    expect(decl(body(tasks, lane), "min-height")).toBe("var(--task-tray-dot-d)");
    expect(tasks).not.toMatch(/\.task-tray \{\s*position: static/);
  });

  it("the queued tray needs no dot clearance (it would shift its chevron off the shared column)", () => {
    expect(tasks).not.toMatch(/\.chat-queued-tray \{\s*padding-right/);
  });

  it("the head, chip and rows have no hover fade, like dock heads", () => {
    expect(decl(body(tasks, ".task-tray__chip,\n.task-tray__head,\n.task-tray__row"), "transition")).toBe("none");
  });

  it("the dot has its own hover reset (the global button:hover outranks a bare class)", () => {
    expect(decl(body(tasks, ".task-tray__dot:hover"), "background")).toBe("var(--bg-card)");
  });
});
