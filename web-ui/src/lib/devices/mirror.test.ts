import { describe, expect, it } from "vitest";
import type { Device, UiElement } from "@/api/types";
import { findPressed, pressedElement, skipReason } from "@/lib/devices/mirror";

const el = (id: string | undefined, y: number, over: Partial<UiElement> = {}): UiElement => ({
  ...(id ? { id } : {}),
  name: id ?? "text",
  role: "view",
  rect: { x: 0, y, w: 1, h: 0.1 },
  depth: 1,
  ...over,
});

describe("mirrored taps", () => {
  const root = el("root", 0, { rect: { x: 0, y: 0, w: 1, h: 1 }, depth: 0 });
  // As the daemon sends a list: repeats of an id are numbered among what is on screen.
  const row = (id: string, y: number, name: string) => el(id, y, { name, clickable: true });
  const source = [root, row("row", 0.2, "Network"), row("row#2", 0.3, "Display")];

  it("finds the same id and name wherever it scrolled to, else nothing", () => {
    const pressed = pressedElement(source, { x: 0.5, y: 0.325 })!;
    expect(pressed.key).toEqual({ id: "row", name: "Display", alone: false });
    const scrolled = [root, row("row", 0.5, "Display"), row("row#2", 0.7, "Sound")];
    expect(findPressed(scrolled, pressed)!.y).toBeCloseTo(0.525);
    expect(findPressed([root, row("row", 0.3, "Sound")], pressed)).toBeNull();
    expect(findPressed([root, row("row", 0.3, "Display"), row("row#2", 0.5, "Display")], pressed)).toBeNull();
    // Something floats over it there.
    const covered = [...scrolled, el(undefined, 0.5, { name: "Add", clickable: true, depth: 0 })];
    expect(findPressed(covered, pressed)).toBeNull();
  });

  it("presses what is drawn on top, and nothing stands in for a control", () => {
    const fab = el("fab", 0.25, { clickable: true, depth: 0 });
    expect(pressedElement([...source, fab], { x: 0.5, y: 0.28 })!.key!.id).toBe("fab");
    const star = el(undefined, 0.2, { name: "Star", clickable: true, depth: 2 });
    expect(pressedElement([...source.slice(0, 2), star], { x: 0.5, y: 0.25 })!.key).toBeNull();
    // Plain text belongs to the row around it.
    const text = el(undefined, 0.2, { depth: 2 });
    expect(pressedElement([...source.slice(0, 2), text], { x: 0.5, y: 0.25 })!.key!.id).toBe("row");
    // Only a full-screen container there: a tap on nothing.
    expect(pressedElement(source, { x: 0.5, y: 0.9 })).toBeNull();
  });

  it("leaves out devices that cannot take part", () => {
    const device = { id: "a", name: "A", kind: "emulator", platform: "android", status: "live" } as Device;
    expect(skipReason(device, undefined)).toBe("");
    expect(skipReason(device, false)).toBe("no element info");
    expect(skipReason({ ...device, holder: { by: "agent", sessionId: "s" } }, true)).toBe("agent driving");
    expect(skipReason({ ...device, status: "stopped" }, true)).toBe("not running");
  });
});
