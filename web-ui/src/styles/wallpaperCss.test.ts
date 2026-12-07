import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const wallpaperCss = readFileSync(resolve(__dirname, "wallpaper.css"), "utf8");
const worktreeCardCss = readFileSync(resolve(__dirname, "../components/dashboard/worktreeCard.css"), "utf8");
const dashboardCss = readFileSync(resolve(__dirname, "../components/dashboard/dashboard.css"), "utf8");

describe("Phase 5 CSS contracts", () => {
  it("wallpaper.css defines .wcard, .wcard--project, .dsec, and loose-text rules with tokens only", () => {
    expect(wallpaperCss).toContain(':root[data-wallpaper="on"] .wcard');
    expect(wallpaperCss).toContain(':root[data-wallpaper="on"] .wcard--project .wcard__head');
    expect(wallpaperCss).toContain(':root[data-wallpaper="on"] .dsec');
    expect(wallpaperCss).toContain("-webkit-backdrop-filter: blur(var(--wp-blur-chrome))");
    expect(wallpaperCss).toContain("var(--wp-card-alpha)");
    expect(wallpaperCss).toContain("var(--wp-text-halo)");
    expect(wallpaperCss).not.toMatch(/#[0-9a-fA-F]{3,6}/);
  });

  it("list-mode section labels and the elsewhere link take the secondary colour under a wallpaper", () => {
    const re = /:root\[data-wallpaper="on"\] \.dashboard-section__label,[^{]*\{[^}]*color: var\(--fg-secondary\);[^}]*\}/;
    expect(wallpaperCss).toMatch(re);
    expect(wallpaperCss).toMatch(/\.wbody__elsewhere,[^{]*\{[^}]*color: var\(--fg-secondary\)/);
    expect(wallpaperCss).toMatch(/\.wbody__elsewhere:hover \{\s*color: var\(--fg-primary\)/);
  });

  it("worktreeCard.css and dashboard.css use tokens only (no bare hex literals)", () => {
    expect(worktreeCardCss).toContain(".wcard__pr");
    expect(worktreeCardCss).toContain("flex: none");
    expect(worktreeCardCss).not.toMatch(/#[0-9a-fA-F]{3,6}/);
    expect(dashboardCss).not.toMatch(/#[0-9a-fA-F]{3,6}/);
  });
});
