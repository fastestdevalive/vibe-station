/**
 * "Do it on all": which devices an action is repeated on, and which element of theirs a tap means. A tap is matched by
 * the element's id and name, never by screen position; anything less than one clear match is skipped. Element trees are never logged.
 */
import type { Device, DevicePoint, UiElement } from "@/api/types";

/** Why a device is left out, in the words of its header; "" = it takes part. */
export function skipReason(d: Device, hasElements: boolean | undefined, frozen = false): string {
  if (d.status !== "live") return "not running";
  if (frozen) return "frozen";
  if (d.viewOnly) return "view only";
  if (d.holder?.by === "agent") return "agent driving";
  return hasElements === false ? "no element info" : "";
}

/** A container this big is not what was pressed. */
const CONTAINER = 0.5;

const holds = (e: UiElement, p: DevicePoint) =>
  p.x >= e.rect.x && p.x <= e.rect.x + e.rect.w && p.y >= e.rect.y && p.y <= e.rect.y + e.rect.h;
const big = (e: UiElement) => e.rect.w * e.rect.h > CONTAINER;
/** The daemon numbers repeats among what is on screen (`row#2`), which changes with scrolling. */
export const baseId = (id: string) => id.replace(/#\d+$/, "");

/** An element's name, or that of the first named one inside it. */
export function nameOf(elements: UiElement[], i: number): string {
  for (let j = i; j < elements.length && (j === i || elements[j]!.depth > elements[i]!.depth); j++) {
    if (elements[j]!.name) return elements[j]!.name;
  }
  return "";
}

const withId = (elements: UiElement[], id: string) =>
  elements.flatMap((e, i) => (e.id && baseId(e.id) === id ? [i] : []));

export interface Pressed {
  /** What to call it when another device has no such thing. */
  label: string;
  /** null = it has no id, so it cannot be found elsewhere. `alone` = no other element had that id. */
  key: { id: string; name: string; alone: boolean } | null;
  /** Where in the element with the id it was pressed, 0-1 of it. */
  at: DevicePoint;
}

/**
 * The element a press at `p` lands on: the one drawn on top there (the list is in painting order); -1 = nothing, or
 * only a container too big to mean anything. Comments pick with the same rule.
 */
export function elementAt(elements: UiElement[], p: DevicePoint): number {
  let i = elements.length - 1;
  while (i >= 0 && !holds(elements[i]!, p)) i--;
  return i >= 0 && !big(elements[i]!) ? i : -1;
}

/**
 * What a tap at `p` pressed: the element drawn on top there (the list is in painting order), identified by itself or by
 * the nearest thing that contains it and has an id. Nothing stands in for a control that takes the press itself.
 * null = a tap on nothing.
 */
export function pressedElement(elements: UiElement[], p: DevicePoint): Pressed | null {
  let i = elementAt(elements, p);
  const top = elements[i];
  if (!top) return null;
  const label = nameOf(elements, i) || top.id || top.role;
  for (let e: UiElement | undefined = top; e && !big(e); ) {
    if (e.id) {
      const id = baseId(e.id);
      const key = { id, name: nameOf(elements, i), alone: withId(elements, id).length === 1 };
      const at = { x: (p.x - e.rect.x) / e.rect.w, y: (p.y - e.rect.y) / e.rect.h };
      return { label, key, at };
    }
    if (e.clickable) break;
    // Its parent: the nearest earlier element that is less deep.
    const depth: number = e.depth;
    do i--;
    while (i >= 0 && elements[i]!.depth >= depth);
    e = elements[i];
  }
  return { label, key: null, at: { x: 0.5, y: 0.5 } };
}

/**
 * Where to tap for the same element on another device; null = it is not clearly on that screen, or something else is
 * on top of it there.
 */
export function findPressed(elements: UiElement[], { key, at }: Pressed): DevicePoint | null {
  if (!key) return null;
  const same = withId(elements, key.id);
  // Without a name, only an id that is unique on both screens says which one.
  if (!key.name && !(key.alone && same.length === 1)) return null;
  const hits = same.filter((i) => nameOf(elements, i) === key.name);
  if (hits.length !== 1) return null;
  const { rect } = elements[hits[0]!]!;
  const point = { x: rect.x + at.x * rect.w, y: rect.y + at.y * rect.h };
  const there = pressedElement(elements, point)?.key;
  return there && there.id === key.id && there.name === key.name ? point : null;
}
