import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const worktreeCardCss = readFileSync(resolve(__dirname, "worktreeCard.css"), "utf8");
const dashboardCss = readFileSync(resolve(__dirname, "dashboard.css"), "utf8");
const workspaceCss = readFileSync(resolve(__dirname, "../../styles/workspace.css"), "utf8");

function block(css: string, header: string): string {
  const start = css.indexOf(header);
  expect(start, header).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

describe("dashboard CSS contracts", () => {
  it("Direct agents grid: 1 column class, and the phone rule outranks the cols2 rule", () => {
    expect(worktreeCardCss).toContain(".dsec--cols1 .dsec__grid");
    expect(worktreeCardCss).toContain(".dsec .dsec__grid");
    expect(worktreeCardCss.indexOf(".dsec .dsec__grid")).toBeGreaterThan(
      worktreeCardCss.indexOf(".dsec--cols2 .dsec__grid"),
    );
    const coarse = worktreeCardCss.slice(worktreeCardCss.indexOf("@media (pointer: coarse), (max-width: 640px)"));
    expect(coarse.slice(0, coarse.indexOf("\n}\n"))).not.toContain(".dsec__grid");
  });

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

  it("Direct agents header: container query hides caption + sep on narrow sections; needs-you never shrinks", () => {
    expect(block(worktreeCardCss, ".dsec {")).toContain("container: dsec / inline-size");
    const at = worktreeCardCss.indexOf("@container dsec (max-width: 400px)");
    expect(at).toBeGreaterThanOrEqual(0);
    const body = worktreeCardCss.slice(at, worktreeCardCss.indexOf("\n}\n", at));
    expect(body).toContain(".dsec__cap");
    expect(body).toContain(".dsec__sep");
    expect(body).toContain("display: none");
    expect(block(worktreeCardCss, ".dsec__needs {")).toContain("flex: none");
  });

  it("Very narrow worktree cards wrap the head so the chevron is never clipped", () => {
    expect(block(worktreeCardCss, ".wcard {")).toContain("container: wcard / inline-size");
    const at = worktreeCardCss.indexOf("@container wcard (max-width: 180px)");
    expect(at).toBeGreaterThanOrEqual(0);
    const body = worktreeCardCss.slice(at, worktreeCardCss.indexOf("\n}\n", at));
    expect(body).toContain(".wcard:not(.wcard--project)");
    expect(body).toContain("flex-wrap: wrap");
    expect(block(body, ".wcard__title {")).toContain("flex: 1 1 100%");
    expect(block(body, ".wcard__icon {")).toContain("display: none");
    expect(block(body, ".wcard__chev {")).toContain("margin-left: auto");
  });
});
