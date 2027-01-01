import { describe, expect, it } from "vitest";
import type { Session } from "@/api/types";
import { leadRefusal } from "./leadRules";

const s = (id: string, over: Partial<Session> = {}): Session =>
  ({ id, name: id, type: "agent", state: "idle", worktreeId: "w", projectId: "p", ...over }) as Session;

describe("who can lead an agent", () => {
  const top = s("top");
  const mid = s("mid", { parentSessionId: "top" });
  const leaf = s("leaf", { parentSessionId: "mid" });
  const other = s("other");
  const all = [top, mid, leaf, other];
  const why = (child: Session, target: Session, sessions = all) => leadRefusal(child, target, sessions)?.reason ?? null;

  it("allows another agent", () => {
    expect(why(leaf, other)).toBeNull();
    expect(why(leaf, top)).toBeNull();
  });

  it("refuses itself, a loop and the lead it already has", () => {
    expect(why(top, top)).toBe("self");
    expect(why(top, leaf)).toBe("loop");
    expect(leadRefusal(top, leaf, all)?.text).toBe("leaf already reports to top through mid, so that would make a loop.");
    expect(why(mid, top)).toBe("lead");
  });

  it("follows a replaced session when looking for a loop", () => {
    const old = s("old", { supersededBy: "top" });
    const kid = s("kid", { parentSessionId: "old" });
    expect(why(top, kid, [...all, old, kid])).toBe("loop");
  });

  it("refuses a terminal, a draft and an archived agent", () => {
    expect(why(leaf, s("t", { type: "terminal" }))).toBe("terminal");
    expect(why(leaf, s("d", { state: "drafting" }))).toBe("draft");
    expect(why(leaf, s("a", { archivedAt: "2026-01-01" }))).toBe("archived");
    expect(why(leaf, s("r", { supersededBy: "other" }))).toBe("archived");
  });
});
