import { describe, expect, it } from "vitest";
import { chipHueGroup, chipKindForTarget, fileChipKind, isExternalChip, lineRangeText, splitLabelRange } from "./chipKind";

describe("fileChipKind", () => {
  it("plain files, folders (trailing slash only), video", () => {
    expect(fileChipKind("src/a.ts")).toBe("file");
    expect(fileChipKind("src/layout/")).toBe("folder");
    expect(fileChipKind("src/layout")).toBe("file");
    expect(fileChipKind("out/demo.mp4")).toBe("video");
  });
  it("artifact only when cheaply known", () => {
    expect(fileChipKind("/tmp/x/report.md", { cwd: "/repo" })).toBe("artifact");
    expect(fileChipKind("/repo/src/a.ts", { cwd: "/repo" })).toBe("file");
    expect(fileChipKind("/tmp/x/report.md")).toBe("file");
    expect(fileChipKind("a.md", { inRepo: false })).toBe("artifact");
    expect(fileChipKind("/tmp/a.md", { cwd: "/repo", inRepo: true })).toBe("file");
  });
});

describe("chipKindForTarget", () => {
  it("maps every target kind", () => {
    expect(chipKindForTarget({ kind: "commit", sha: "abc1234" })).toBe("commit");
    expect(chipKindForTarget({ kind: "worktree", id: "w" })).toBe("worktree");
    expect(chipKindForTarget({ kind: "session", id: "s" })).toBe("session");
    expect(chipKindForTarget({ kind: "forge-ref", number: 3 })).toBe("pr");
    expect(chipKindForTarget({ kind: "external", url: "https://a.dev/" })).toBe("web");
    expect(chipKindForTarget({ kind: "local-dev-url", url: "http://localhost:3000" })).toBe("web");
    expect(chipKindForTarget({ kind: "system-scheme", url: "mailto:a@b.co" })).toBe("email");
    expect(chipKindForTarget({ kind: "system-scheme", url: "tel:+1555" })).toBe("phone");
  });
  it("anchors and blocked links are not chips", () => {
    expect(chipKindForTarget({ kind: "anchor", id: "x" })).toBeNull();
    expect(chipKindForTarget({ kind: "blocked", reason: "x" })).toBeNull();
  });
});

describe("helpers", () => {
  it("hue groups", () => {
    expect(chipHueGroup("session")).toBeNull();
    expect(chipHueGroup("worktree")).toBe("git");
    expect(chipHueGroup("video")).toBe("media");
    expect(chipHueGroup("email")).toBe("ext");
  });
  it("external marker only for PR and web", () => {
    expect(isExternalChip("pr")).toBe(true);
    expect(isExternalChip("web")).toBe(true);
    expect(isExternalChip("email")).toBe(false);
  });
  it("line range text", () => {
    expect(lineRangeText({})).toBe("");
    expect(lineRangeText({ line: 31 })).toBe(":31");
    expect(lineRangeText({ line: 31, endLine: 48 })).toBe(":31-48");
  });
  it("splits a trailing range off a label without losing text", () => {
    expect(splitLabelRange("projectIcon.ts:31-48")).toEqual({ name: "projectIcon.ts", range: ":31-48" });
    expect(splitLabelRange("a.ts")).toEqual({ name: "a.ts", range: "" });
  });
});
