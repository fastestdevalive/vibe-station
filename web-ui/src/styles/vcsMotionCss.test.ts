import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(resolve(__dirname, rel), "utf8");
const tokens = read("tokens.css");
const workspace = read("workspace.css");

/** Text of the first top-level block of `file` whose header matches `header` (brace-balanced). */
function block(file: string, header: string): string {
  const start = file.indexOf(header);
  expect(start, header).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = file.indexOf("{", start); i < file.length; i++) {
    if (file[i] === "{") depth++;
    else if (file[i] === "}" && --depth === 0) return file.slice(start, i + 1);
  }
  throw new Error(`unbalanced block ${header}`);
}

describe("sidebar motion tokens", () => {
  it("the easing and duration family are defined once on :root", () => {
    const root = block(tokens, ":root {");
    for (const t of ["--ease-out", "--dur-press", "--dur-step", "--dur-push", "--dur-push-in", "--dur-back-out", "--dur-back-in", "--dur-reduced", "--shadow-dock", "--shadow-dock-stacked"]) {
      expect(root, t).toContain(`${t}:`);
    }
    expect(tokens).not.toMatch(/--transition-(press|step|push|push-in):/);
  });

  it("the light dock shadow lives under [data-appearance=light] (covers every light theme)", () => {
    const light = block(tokens, '[data-appearance="light"] {');
    expect(light).toContain("--shadow-dock:");
    expect(light).toContain("--shadow-dock-stacked:");
  });
});

describe("sidebar stage CSS", () => {
  const rules = workspace
    .split("}")
    .filter((r) => r.includes(".vcs-sidebar"))
    .join("}");

  it("has the reduced-motion and phone opacity-only blocks for the level", () => {
    expect(workspace).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.vcs-sidebar__stage > \.vcs-sidebar__level/);
    expect(workspace).toMatch(/@media \(max-width: 768px\) \{\s*\.vcs-sidebar__stage > \.vcs-sidebar__level/);
  });

  it("the levels paint nothing (the dock overlay owns the surface) and no bare hex is added", () => {
    expect(block(workspace, ".vcs-sidebar__level {")).toContain("background: transparent");
    expect(block(workspace, ".vcs-sidebar {")).toContain("background: transparent");
    expect(rules).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("visibility uses per-property delays: the incoming level never waits, the outgoing one waits for its fade", () => {
    expect(block(workspace, '.vcs-sidebar__stage[data-level="commit"] > .vcs-sidebar__level--list {')).toContain(
      "transition-delay: 0s, 0s, var(--dur-push)",
    );
    expect(block(workspace, '.vcs-sidebar__stage[data-level="commit"] > .vcs-sidebar__level--commit {')).toContain(
      "transition-delay: 20ms, 20ms, 0s",
    );
    expect(block(workspace, '.vcs-sidebar__stage[data-level="list"] > .vcs-sidebar__level--commit {')).toContain(
      "transition-delay: 0s, 0s, var(--dur-back-out)",
    );
  });

  it("uses data-dir-free, hold-free selectors (no banned transition-hold names)", () => {
    expect(rules).not.toMatch(/data-(tools|list)-transition/);
  });
});
