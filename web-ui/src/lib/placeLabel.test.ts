import { describe, expect, it } from "vitest";
import type { Project, Session, Worktree } from "@/api/types";
import { listPlace, placeLabel, placeText } from "./placeLabel";
import { mainAgentOf, openingAgentOf } from "./sessionVisibility";

const agent = (id: string, over: Partial<Session> = {}): Session =>
  ({ id, type: "agent", state: "idle", name: id, projectId: "p1", worktreeId: null, ...over }) as Session;

const names = {
  projects: [{ id: "p1", name: "Shop" }] as Project[],
  worktrees: [{ id: "w1", projectId: "p1", branch: "feat/cart", name: "Cart" }] as Worktree[],
};
const text = (s: Session, beside?: Session) => {
  const place = placeLabel(s, names, beside);
  return place && `${place.icon}: ${placeText(place)}`;
};

describe("placeLabel", () => {
  it("names a worktree, a folder in it, a project's folder and a direct agent", () => {
    expect(text(agent("a", { worktreeId: "w1" }))).toBe("worktree: Cart");
    expect(text(agent("a", { worktreeId: "w1", dir: "web" }))).toBe("worktree: Cart / /web");
    expect(text(agent("a", { dir: "web" }))).toBe("folder: /web");
    expect(text(agent("a"))).toBe("project: Shop");
    expect(text(agent("a", { worktreeId: "gone" }))).toBeNull();
  });

  it("says only the folder next to an agent of the same checkout", () => {
    const parent = agent("p", { worktreeId: "w1" });
    expect(text(agent("a", { worktreeId: "w1", dir: "web" }), parent)).toBe("folder: /web");
    expect(text(agent("a", { worktreeId: "w1" }), agent("p"))).toBe("worktree: Cart");
  });
});

describe("listPlace", () => {
  const main = agent("m", { worktreeId: "w1", isMain: true, name: null });
  const place = (s: Session, all: Session[] = []) => {
    const p = listPlace(s, [s, ...all], names);
    return p && placeText(p);
  };

  it("places agents called main, also when renamed to it, and no other name", () => {
    expect(place(main)).toBe("Cart");
    expect(place(agent("a", { name: "Main 2" }))).toBe("Shop");
    expect(place({ ...main, name: "Checkout" })).toBeNull();
    expect(place(agent("a", { name: "Main menu" }))).toBeNull();
  });

  it("places an agent whose parent lives elsewhere, following the parent's reset", () => {
    const kid = agent("k", { parentSessionId: "old" });
    const old = agent("old", { supersededBy: "m" });
    expect(place(kid, [old, main])).toBe("Shop");
    expect(place(kid, [agent("old")])).toBeNull();
  });
});

describe("mainAgentOf", () => {
  it("takes the live main agent, else the first in the root folder", () => {
    const main = agent("m", { isMain: true, sortOrder: 5 });
    const first = agent("a", { sortOrder: 1 });
    const inFolder = agent("f", { dir: "web", sortOrder: 0 });
    expect(mainAgentOf([inFolder, first, main])?.id).toBe("m");
    expect(mainAgentOf([inFolder, { ...main, supersededBy: "x" }, first])?.id).toBe("a");
    expect(mainAgentOf([inFolder, agent("d", { state: "drafting" })])).toBeUndefined();
  });
});
describe("openingAgentOf", () => {
  const main = agent("m", { isMain: true });
  const other = agent("a");

  it("opens on the agent last shown, following its replacement", () => {
    expect(openingAgentOf([main, other], "a")?.id).toBe("a");
    expect(openingAgentOf([main, agent("old", { supersededBy: "a" }), other], "old")?.id).toBe("a");
  });

  it("falls back to the main agent when that one is gone, exited, archived or in a folder", () => {
    for (const last of [agent("a", { state: "exited" }), agent("a", { archivedAt: "2026-01-01" }), agent("a", { dir: "sub" })]) {
      expect(openingAgentOf([main, last], "a")?.id).toBe("m");
    }
    expect(openingAgentOf([main], "a")?.id).toBe("m");
    expect(openingAgentOf([main, other], undefined)?.id).toBe("m");
    const dead = [agent("m", { isMain: true, state: "exited" }), agent("a", { state: "exited" })];
    expect(openingAgentOf(dead, "a")?.id).toBe("a");
  });
});

