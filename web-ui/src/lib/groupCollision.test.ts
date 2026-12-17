import { describe, expect, it } from "vitest";
import type { CollisionDetection } from "@dnd-kit/core";
import { closestCenterWithinGroup } from "./groupCollision";

function hits(pointerY: number | null, rows = 3): string[] {
  const rects = new Map(
    Array.from({ length: rows }, (_, i) => {
      const top = 100 + i * 30;
      return [`r${i}`, { top, bottom: top + 30, left: 0, right: 200, width: 200, height: 30 }];
    }),
  );
  const y = pointerY ?? 100;
  const args = {
    active: { id: "r0" },
    collisionRect: { top: y - 15, bottom: y + 15, left: 0, right: 200, width: 200, height: 30 },
    droppableRects: rects,
    droppableContainers: [...rects.keys()].map((id) => ({ id })),
    pointerCoordinates: pointerY === null ? null : { x: 50, y: pointerY },
  } as unknown as Parameters<CollisionDetection>[0];
  return closestCenterWithinGroup(args).map((c) => String(c.id));
}

describe("closestCenterWithinGroup", () => {
  it.each([
    [115, "r0"],
    [145, "r1"],
    [175, "r2"],
  ])("targets the nearest row for a pointer at y=%i", (y, id) => {
    expect(hits(y)[0]).toBe(id);
  });

  it.each([95, 195])("still targets a row just past the group's edge (y=%i)", (y) => {
    expect(hits(y)).not.toHaveLength(0);
  });

  it.each([0, 93, 197, 600])("has no target once the pointer is in another group (y=%i)", (y) => {
    expect(hits(y)).toEqual([]);
  });

  it("has no target when the group has no measured rows", () => {
    expect(hits(100, 0)).toEqual([]);
  });

  it("leaves keyboard drags (no pointer) to closestCenter", () => {
    expect(hits(null)).not.toHaveLength(0);
  });
});
