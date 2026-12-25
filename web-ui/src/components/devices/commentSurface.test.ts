import { describe, expect, it, vi } from "vitest";
import { makeRect } from "@/components/comments/surface";
import type { Device, UiElement } from "@/api/types";
import { createDeviceSurface } from "./commentSurface";

const el = (name: string, y: number, h: number, extra: Partial<UiElement> = {}): UiElement => ({
  id: "row",
  name,
  role: "button",
  rect: { x: 0.1, y, w: 0.8, h },
  depth: 1,
  ...extra,
});
// A container, two rows of one list and a small control on top of the second.
const tree = (scroll = 0): UiElement[] => [
  { name: "", role: "list", rect: { x: 0, y: 0, w: 1, h: 1 }, depth: 0 },
  el("Kyoto", 0.2 - scroll, 0.1),
  el("Lisbon", 0.3 - scroll, 0.1, { id: "row#2" }),
  el("Star", 0.32 - scroll, 0.05, { id: "star", depth: 2 }),
];

function setup() {
  let elements = tree();
  let failing = false;
  const frozen: boolean[] = [];
  const surface = createDeviceSurface({
    deviceId: "avd:Pixel_9",
    device: () => ({ status: "live", holder: { by: "agent", sessionId: "s-1" } }) as Device,
    // Source files and lines come only when asked for.
    ui: vi.fn(async (opts?: { source?: boolean }) => {
      if (failing) throw new Error("busy");
      const lined = elements.map((e) => (e.name === "Kyoto" ? { ...e, file: "src/TripRow.kt", line: 19 } : e));
      return { elements: opts?.source ? lined : elements, source: "accessibility" };
    }),
    onFrozen: (on) => frozen.push(on),
    // A screen 200 x 400 at (100, 50) in the window.
    screen: () => ({ getBoundingClientRect: () => makeRect(100, 50, 200, 400) }) as Element,
    snapshot: async () => ({ blob: new Blob(["png"]), size: { w: 1000, h: 2000 } }),
  });
  return { surface, frozen, scroll: (by: number) => (elements = tree(by)), fail: () => (failing = true) };
}

/** The client point at a fraction of the screen. */
const at = (x: number, y: number) => [100 + x * 200, 50 + y * 400] as const;

describe("device comment surface", () => {
  it("picks the element on top and stores it with its source line", async () => {
    const { surface } = setup();
    await surface.freeze!();
    const star = await surface.hitTest(...at(0.5, 0.34));
    expect(star?.name).toBe("button · Star");
    const row = (await surface.hitTest(...at(0.5, 0.25)))!;
    expect(await surface.targetFor({ rect: row.rect, hit: row })).toEqual({
      kind: "device",
      key: "avd:Pixel_9",
      region: { x: 0.1, y: 0.2, w: 0.8, h: 0.1 },
      size: { w: 1000, h: 2000 },
      element: { name: "Kyoto", role: "button", id: "row", file: "src/TripRow.kt", line: 19 },
    });
    expect(surface.openedBy).toBe("s-1");
    expect(await surface.capture!()).not.toBeNull();
  });

  it("stores a point or a drawn box, kept on the picture, and refuses a press beside the screen", async () => {
    const { surface } = setup();
    await surface.freeze!();
    const point = await surface.targetFor({ rect: makeRect(...at(0.5, 0.9), 0, 0), point: true });
    expect(point).toMatchObject({ region: { x: 0.5, y: 0.9 } });
    expect(point).not.toHaveProperty("element");
    const box = await surface.targetFor({ rect: makeRect(...at(0.75, 0.5), 200, 40) });
    expect(box).toMatchObject({ region: { x: 0.75, y: 0.5, w: 0.25, h: 0.1 } });
    await expect(async () => surface.hitTest(20, 60)).rejects.toThrow();
  });

  it("keeps the frozen tree while the device moves on, then follows the element live", async () => {
    const { surface, scroll } = setup();
    await surface.freeze!();
    const hit = (await surface.hitTest(...at(0.5, 0.39)))!;
    const target = await surface.targetFor({ rect: hit.rect, hit });
    scroll(0.1);
    await surface.refresh();
    expect(surface.rectOf({ target })!.y).toBeCloseTo(170);
    surface.unfreeze!();
    await surface.refresh();
    // `row#2` is still "Lisbon", now one row higher.
    expect(surface.rectOf({ target })!.y).toBeCloseTo(130);
    scroll(5);
    await surface.refresh();
    expect(surface.rectOf({ target })!.y).toBeLessThan(0);
    expect(surface.rectOf({ target: { ...target, kind: "device", key: "avd:Pixel_9", element: { name: "Oslo", role: "button", id: "row" } } })).toBeNull();
  });

  it("stops input as soon as it freezes, keeps the last tree when a read fails, and refuses a saved frame", async () => {
    const { surface, frozen, fail } = setup();
    const freezing = surface.freeze!();
    expect(frozen).toEqual([true]);
    await freezing;
    surface.unfreeze!();
    fail();
    await surface.refresh();
    const hit = (await surface.hitTest(...at(0.5, 0.25)))!;
    expect(hit.name).toBe("button · Kyoto");
    // Alt+Down with nothing outlined goes to the first element.
    expect((await surface.step!({ rect: hit.rect, name: "" }, "child"))?.name).toBe("button · Kyoto");
    const target = await surface.targetFor({ rect: hit.rect, hit });
    const thread = { number: 1, pictureId: "p", createdAt: new Date().toISOString(), target: { ...target, element: { name: "gone", role: "text" } } };
    await surface.show(thread as never, () => "data:,");
    expect(surface.frame()?.saved?.number).toBe(1);
    await expect(async () => surface.hitTest(...at(0.5, 0.25))).rejects.toThrow();
  });

  it("does not freeze again when a saved frame's read lands after unfreeze (the cell unmounted)", async () => {
    const { surface, frozen } = setup();
    const target = { kind: "device", key: "avd:Pixel_9", region: { x: 0, y: 0, w: 0.1, h: 0.1 }, element: { name: "gone", role: "text" } };
    const showing = surface.show({ number: 1, pictureId: "p", createdAt: new Date().toISOString(), target } as never, () => "data:,");
    surface.unfreeze!();
    await showing;
    expect(surface.frame()).toBeNull();
    expect(frozen).toEqual([]);
  });

  it("knows an element by its id when only that one has it, whatever it is called now", async () => {
    const { surface } = setup();
    const target = { kind: "device" as const, key: "avd:Pixel_9", element: { id: "star", role: "button", name: "Starred" } };
    await surface.refresh();
    expect(surface.rectOf({ target })).not.toBeNull();
  });
});
