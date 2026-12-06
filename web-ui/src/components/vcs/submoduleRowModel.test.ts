import { describe, expect, it } from "vitest";
import type { SubmoduleInfo } from "@/api/types";
import { describeSubmodule } from "./submoduleRowModel";

const PIN = "a".repeat(40);
const sub = (over: Partial<SubmoduleInfo> = {}): SubmoduleInfo => ({
  path: "vendor/x",
  sha: "b".repeat(40),
  shortSha: "bbbbbbb",
  branch: "main",
  subject: "s",
  status: "clean",
  headBranch: "feat",
  recorded: true,
  dirty: 0,
  base: { kind: "same", pin: PIN },
  ...over,
});

describe("describeSubmodule", () => {
  it("same is muted", () => {
    const m = describeSubmodule(sub(), true, "main", true);
    expect(m.range).toMatchObject({ text: "same as main", tone: "muted", icon: "equal" });
    expect(m.branch).toBe("feat");
    expect(m.sha).toBe("bbbbbbb");
  });

  it("chip kinds: changed, attention, calm", () => {
    const kind = (base: SubmoduleInfo["base"]) => describeSubmodule(sub({ base }), true, "main", true).range?.kind;
    expect(kind({ kind: "ahead", ahead: 1, pin: PIN })).toBe("chg");
    expect(kind({ kind: "differs", ahead: 1, behind: 1, pin: PIN })).toBe("chg");
    expect(kind({ kind: "new" })).toBe("chg");
    expect(kind({ kind: "missing", pin: PIN })).toBe("warn");
    expect(kind({ kind: "same", pin: PIN })).toBe("calm");
    const f = describeSubmodule(sub({ recorded: false, dirty: 1 }), true, "main", true).flags;
    expect(f.map((x) => [x.id, x.kind, x.icon])).toEqual([
      ["unrecorded", "warn", "pin"],
      ["dirty", "warn", "pencil"],
    ]);
    const u = describeSubmodule(sub({ status: "uninitialized", base: null }), true, "main", true).flags;
    expect(u[0]).toMatchObject({ kind: "calm", icon: "dashed" });
  });

  it("ahead reads N since main, even when pushed and recorded (key regression)", () => {
    const m = describeSubmodule(sub({ recorded: true, base: { kind: "ahead", ahead: 3, pin: PIN } }), true, "main", true);
    expect(m.range).toMatchObject({ text: "3 since main", tone: "secondary", icon: "arrow-up" });
    expect(m.flags).toEqual([]);
  });

  it("differs puts the counts in the title", () => {
    const m = describeSubmodule(sub({ base: { kind: "differs", ahead: 2, behind: 5, pin: PIN } }), true, "main", true);
    expect(m.range?.text).toBe("differs from main");
    expect(m.range?.title).toContain("5 behind, 2 ahead");
    expect(m.range?.title).toContain("aaaaaaa");
  });

  it("new and missing", () => {
    expect(describeSubmodule(sub({ base: { kind: "new" } }), true, "main", true).range).toMatchObject({
      text: "new since main",
      icon: "plus",
    });
    expect(describeSubmodule(sub({ base: { kind: "missing", pin: PIN } }), true, "main", true).range).toMatchObject({
      text: "main's pin missing",
      tone: "warning",
      icon: "alert",
    });
  });

  it("uses the passed base label", () => {
    const m = describeSubmodule(sub({ base: { kind: "ahead", ahead: 1, pin: PIN } }), true, "develop", true);
    expect(m.range?.text).toBe("1 since develop");
  });

  it("all history and project scope hide the range but keep flags", () => {
    const s = sub({ recorded: false, recordedSha: "c".repeat(40), dirty: 2, base: { kind: "missing", pin: PIN } });
    for (const m of [describeSubmodule(s, false, "main", true), describeSubmodule(s, true, "main", false)]) {
      expect(m.range).toBeNull();
      expect(m.flags.map((f) => f.id)).toEqual(["unrecorded", "dirty"]);
    }
  });

  it("flag wording and titles", () => {
    const m = describeSubmodule(sub({ recorded: false, recordedSha: "c".repeat(40), dirty: 2 }), true, "main", true);
    expect(m.flags[0]).toMatchObject({ text: "pointer not recorded", tone: "warning" });
    expect(m.flags[0]!.title).toBe("Parent records ccccccc, checkout is bbbbbbb.");
    expect(m.flags[1]).toMatchObject({ text: "2 uncommitted", tone: "warning" });
  });

  it("probeFailed shows a placeholder, never a guess", () => {
    const m = describeSubmodule(sub({ base: null, probeFailed: true }), true, "main", true);
    expect(m.range).toMatchObject({ text: "—", tone: "muted" });
  });

  it("detached when headBranch is null; uninitialized is a muted flag and no range", () => {
    expect(describeSubmodule(sub({ headBranch: null }), true, "main", true).branch).toBe("detached");
    const u = describeSubmodule(sub({ status: "uninitialized", base: null, sha: null, shortSha: null }), true, "main", true);
    expect(u.range).toBeNull();
    expect(u.flags).toEqual([expect.objectContaining({ id: "uninit", text: "not initialized", tone: "muted" })]);
  });

  it("an older daemon (no new fields) gives no range and no flags", () => {
    const m = describeSubmodule(
      { path: "p", sha: "b".repeat(40), shortSha: "bbbbbbb", branch: null, subject: null, status: "modified" },
      true,
      "main",
      true,
    );
    expect(m.range).toBeNull();
    expect(m.flags).toEqual([]);
  });
});
