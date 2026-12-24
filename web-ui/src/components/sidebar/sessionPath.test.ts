import { describe, expect, it } from "vitest";
import type { Session } from "@/api/types";
import { checkoutPlace, isOnPath, sessionPath } from "./useSidebarData";

const s = (over: Partial<Session>) => ({ id: "s1", projectId: "p1", worktreeId: null, ...over }) as Session;

describe("sessionPath", () => {
  it("keeps the folder of a folder agent, and still matches the route on screen", () => {
    const href = sessionPath(s({ dir: "a/b" }));
    expect(href).toBe("/project/p1/s1?dir=a%2Fb");
    expect(isOnPath("/project/p1/s1", href)).toBe(true);
    expect(sessionPath(s({ worktreeId: "w1", dir: "x" }))).toBe("/worktree/w1/s1?dir=x");
  });
});

describe("checkoutPlace", () => {
  it("names the folder for folder agents, with or without a worktree", () => {
    expect(checkoutPlace("services/api", "northstar-api", "")).toBe("northstar-api · /services/api");
    expect(checkoutPlace("services/api", "northstar-api", "fix-login")).toBe("northstar-api / fix-login · /services/api");
  });
});
