import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "../../styles/update.css"), "utf8");
const escape = (sel: string) => sel.replace(/[.>]/g, (c) => `\\${c}`).replace(/\s+/g, "\\s*");
const rule = (sel: string) => {
  const m = css.match(new RegExp(`(?:^|\\n)${escape(sel)}\\s*\\{([^}]*)\\}`));
  return m?.[1] ?? "";
};

// R1F-02: the manual view's five buttons overflowed a 390px card and broke their labels at 1280px.
describe("update.css footer and command buttons", () => {
  it("the footer wraps as a row", () => {
    expect(rule(".update-dialog__footer")).toContain("flex-wrap: wrap");
  });

  it("footer buttons never break their labels", () => {
    const btn = rule(".update-dialog__footer > .btn");
    expect(btn).toContain("white-space: nowrap");
    expect(btn).toContain("flex: 0 0 auto");
  });

  it("the Copy command button stays one line beside a shrinkable command", () => {
    expect(rule(".update-dialog__cmd-box > .btn")).toContain("white-space: nowrap");
    expect(rule(".update-dialog__cmd-text")).toContain("min-width: 0");
  });

  // R2F-04: the Copy command button was the only mono button, and shrank on "Copied".
  it("only the command text is mono, not the Copy command button", () => {
    expect(rule(".update-dialog__cmd-text")).toContain("font-family: var(--font-mono)");
    expect(rule(".update-dialog__cmd-box")).not.toContain("font-family");
  });

  it("Copied keeps the Copy command width", () => {
    const after = rule(".update-dialog__copy-btn::after");
    expect(after).toContain('content: "Copy command"');
    expect(after).toContain("visibility: hidden");
    expect(rule(".update-dialog__cmd-box > .update-dialog__copy-btn")).toContain("display: inline-grid");
  });
});
