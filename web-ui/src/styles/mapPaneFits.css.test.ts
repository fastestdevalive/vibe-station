import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "map.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rule = (selector: string) => {
  const found = css.split("}").find((block) => block.split("{")[0]!.trim() === selector);
  expect(found, selector).toBeDefined();
  return found!.split("{")[1]!;
};

describe("the agent pane beside the tools pane on a narrow window", () => {
  it("is never wider than the map layer, which ends where the tools pane starts", () => {
    expect(rule(".map-layer")).toContain("right: min(var(--map-tools-w, 0px), 100%);");
    // Its 360 minimum gives way when the layer is narrower, so its close button is not left under the tools pane.
    expect(rule(".map-pane")).toContain("min-width: min(360px, 100%);");
    expect(rule(".map-pane-space")).toContain("min-width: min(360px, 100%);");
    // The map column gives up all its width first.
    expect(rule(".map-main-col")).toContain("min-width: max(0px, min(240px, calc(100% - 360px)));");
  });
});
