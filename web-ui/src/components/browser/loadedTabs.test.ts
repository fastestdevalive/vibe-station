import { describe, expect, it } from "vitest";
import { nextLoaded, type LoadedTabs } from "./loadedTabs";

describe("nextLoaded", () => {
  it("unloads the least recently shown past five, without reordering the others", () => {
    const existing = new Set(["a", "b", "c", "d", "e", "f"]);
    let state: LoadedTabs = { mounted: [], recent: [] };
    const show = (id: string) => (state = nextLoaded(state, { existing, shown: [id], requested: [], held: [] }));
    for (const id of ["a", "b", "c", "d", "e"]) show(id);
    show("a");
    expect(state.mounted).toEqual(["a", "b", "c", "d", "e"]);
    show("f");
    expect(state.mounted).toEqual(["a", "c", "d", "e", "f"]);
  });

  it("never unloads a tab with an open comment box", () => {
    const existing = new Set(["a", "b", "c", "d", "e", "f"]);
    let state: LoadedTabs = { mounted: [], recent: [] };
    for (const id of ["a", "b", "c", "d", "e", "f"]) {
      state = nextLoaded(state, { existing, shown: [id], requested: [], held: ["a"] });
    }
    expect(state.mounted).toContain("a");
  });
});
