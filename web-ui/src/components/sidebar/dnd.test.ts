import { describe, expect, it } from "vitest";
import { adjustOverIndex } from "./dnd";

describe("adjustOverIndex", () => {
  it("pulls overIndex back by 1 when dragging down onto the before zone", () => {
    expect(adjustOverIndex(0, 1, "before")).toBe(0);
    expect(adjustOverIndex(0, 2, "before")).toBe(1);
    expect(adjustOverIndex(0, 2, "after")).toBe(2);
  });

  it("pushes overIndex forward by 1 when dragging up onto the after zone", () => {
    expect(adjustOverIndex(2, 1, "after")).toBe(2);
    expect(adjustOverIndex(2, 0, "after")).toBe(1);
    expect(adjustOverIndex(2, 0, "before")).toBe(0);
  });

  it("leaves invalid or null-zone indices unchanged", () => {
    expect(adjustOverIndex(-1, 1, "before")).toBe(1);
    expect(adjustOverIndex(1, -1, "after")).toBe(-1);
    expect(adjustOverIndex(0, 2, null)).toBe(2);
  });
});
