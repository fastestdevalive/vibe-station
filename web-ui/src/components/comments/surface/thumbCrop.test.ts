import { describe, expect, it } from "vitest";
import type { RegionTarget } from "@/api/types";
import { thumbCrop } from "./thumbCrop";

const picture = { w: 1000, h: 800 };
const at = (region: RegionTarget["region"], size = picture): RegionTarget => ({ kind: "page", key: "k", region, size });

describe("thumbCrop", () => {
  it("shows the area around the spot, and stays on the picture", () => {
    expect(thumbCrop(at({ x: 0.5, y: 0.5 }), picture)).toEqual({ x: 450, y: 350, side: 100 });
    expect(thumbCrop(at({ x: 1, y: 1 }), picture)).toEqual({ x: 900, y: 700, side: 100 });
    expect(thumbCrop(at({ x: 0, y: 0.5, w: 1, h: 0.05 }), picture)).toEqual({ x: 275, y: 195, side: 450 });
  });

  it("scales with a picture saved at another resolution, and leaves an already cropped one alone", () => {
    expect(thumbCrop(at({ x: 0.5, y: 0.5 }), { w: 2000, h: 1600 })).toEqual({ x: 900, y: 700, side: 200 });
    expect(thumbCrop(at({ x: 0.5, y: 0.5 }), { w: 300, h: 60 })).toBeNull();
    expect(thumbCrop(at(undefined), picture)).toBeNull();
  });
});
