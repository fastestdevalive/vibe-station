import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const worktreeCardCss = readFileSync(resolve(__dirname, "worktreeCard.css"), "utf8");
const dashboardCss = readFileSync(resolve(__dirname, "dashboard.css"), "utf8");
const agentCardCss = readFileSync(resolve(__dirname, "../layout/AgentCard.css"), "utf8");
const workspaceCss = readFileSync(resolve(__dirname, "../../styles/workspace.css"), "utf8");

function block(css: string, header: string): string {
  const start = css.indexOf(header);
  expect(start, header).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

describe("dashboard CSS contracts", () => {
  it("Collapse buttons never shrink and are 44px on a coarse pointer", () => {
    expect(block(dashboardCss, ".dash-collapse-btn {")).toContain("flex: none");
    const coarse = dashboardCss.slice(dashboardCss.indexOf("@media (pointer: coarse)"));
    const body = coarse.slice(0, coarse.indexOf("\n}\n"));
    expect(body).toContain(".dash-collapse-btn");
    expect(body).toContain("width: 44px");
    expect(body).toContain("height: 44px");
  });

  it("Overview toggle row stays on one line, wrapping only on phones", () => {
    expect(block(workspaceCss, ".project-home__toggle-row {")).toContain("flex-wrap: nowrap");
    const m = workspaceCss.indexOf("@media (max-width: 768px) {\n  .project-home__toggle-row");
    expect(m).toBeGreaterThanOrEqual(0);
    expect(workspaceCss.slice(m, m + 120)).toContain("flex-wrap: wrap");
  });

  it("Very narrow worktree cards wrap the head so the chevron is never clipped", () => {
    expect(block(worktreeCardCss, ".wcard {")).toContain("container: wcard / inline-size");
    const at = worktreeCardCss.indexOf("@container wcard (max-width: 180px)");
    expect(at).toBeGreaterThanOrEqual(0);
    const body = worktreeCardCss.slice(at, worktreeCardCss.indexOf("\n}\n", at));
    expect(body).toContain(".wcard .wcard__l1");
    expect(body).toContain("flex-wrap: wrap");
    expect(block(body, ".wcard__title {")).toContain("flex: 1 1 calc(100% - 20px)");
    expect(body).not.toContain(".wcard__icon");
    expect(block(body, ".wcard__chev {")).toContain("margin-left: auto");
  });

  it("Very narrow agent cards keep the icon on the name's line", () => {
    const at = agentCardCss.indexOf("@container acard (max-width: 220px)");
    expect(at).toBeGreaterThanOrEqual(0);
    const body = agentCardCss.slice(at, agentCardCss.indexOf("\n}\n", at));
    expect(block(body, ".acard__name {")).toContain("flex: 1 1 calc(100% - 20px)");
    expect(body).not.toContain(".acard__agent");
  });
});
