import { describe, expect, it } from "vitest";
import type { MapAgent } from "../model/types";
import { seatsOf } from "./seats";

describe("seats on a line", () => {
  it("ends the line at the last folder box's edge, not inside it", () => {
    const list = [
      { id: "a", placeId: "p", dir: "" },
      { id: "b", placeId: "p", dir: "docs" },
    ] as MapAgent[];
    const { boxes, end } = seatsOf(list, 0, 122, false);
    expect(end).toBe(boxes.at(-1)!.x + 1);
  });
});
