/**
 * Comments on a device: which element is under a point, what a pick is stored as, and where a stored target is on
 * the screen now. Regions are 0-1 of the upright picture. Element trees are never logged.
 */
import type { CommentTarget, RegionTarget, TargetElement, UiElement } from "@/api/types";
import { baseId, nameOf } from "./mirror";

/** A box in any space: client pixels, picture pixels or 0-1 of the picture. */
export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Size {
  w: number;
  h: number;
}

const MAX_NAME = 200;
const clamp = (n: number) => Math.min(1, Math.max(0, n));
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** The box kept inside the picture. */
export function clipArea({ x, y, w, h }: Area): Area {
  const left = clamp(x);
  const top = clamp(y);
  return { x: round(left), y: round(top), w: round(clamp(x + w) - left), h: round(clamp(y + h) - top) };
}

/** Client pixels of something on the screen, as 0-1 of it. */
export const toUnit = (r: Area, screen: Area): Area => ({
  x: (r.x - screen.x) / screen.w,
  y: (r.y - screen.y) / screen.h,
  w: r.w / screen.w,
  h: r.h / screen.h,
});

export const fromUnit = (r: Area, screen: Area): Area => ({
  x: screen.x + r.x * screen.w,
  y: screen.y + r.y * screen.h,
  w: r.w * screen.w,
  h: r.h * screen.h,
});

/** Where a picture of this shape is drawn inside `screen` (a saved frame can be turned the other way). */
export function contain(screen: Area, picture: Size | undefined): Area {
  if (!picture?.w || !picture.h || !screen.w || !screen.h) return screen;
  const scale = Math.min(screen.w / picture.w, screen.h / picture.h);
  const w = picture.w * scale;
  const h = picture.h * scale;
  return { x: screen.x + (screen.w - w) / 2, y: screen.y + (screen.h - h) / 2, w, h };
}

export const turned = (a: Size | undefined, b: Area) => !!a && a.w > a.h !== b.w > b.h;

export function elementName(elements: UiElement[], i: number): string {
  const e = elements[i]!;
  return (nameOf(elements, i) || e.id || e.role).slice(0, MAX_NAME);
}

export function targetElement(elements: UiElement[], i: number): TargetElement {
  const e = elements[i]!;
  return {
    name: elementName(elements, i),
    role: e.role,
    ...(e.id ? { id: e.id } : {}),
    ...(e.file ? { file: e.file, ...(e.line != null ? { line: e.line } : {}) } : {}),
  };
}

/** The comment's target from a pick: a whole element, a drawn box or a point. */
export function deviceTarget(
  key: string,
  pick: { area: Area; point?: boolean; index?: number | null },
  elements: UiElement[],
  size: Size | undefined,
): RegionTarget {
  const el = pick.index != null ? elements[pick.index] : undefined;
  const box = clipArea(el ? el.rect : pick.area);
  return {
    kind: "device",
    key,
    region: pick.point ? { x: box.x, y: box.y } : box,
    ...(size ? { size: { w: Math.round(size.w), h: Math.round(size.h) } } : {}),
    ...(el ? { element: targetElement(elements, pick.index!) } : {}),
  };
}

/**
 * The stored element in this tree: the only one with its id (whatever it is called now), else same id and name or,
 * without an id, same role and name. Of several, the one nearest to where it was. -1 = it is not on this screen.
 */
export function findElement(elements: UiElement[], target: RegionTarget): number {
  const want = target.element;
  if (!want) return -1;
  const withId = want.id ? elements.flatMap((e, i) => (e.id && baseId(e.id) === baseId(want.id!) ? [i] : [])) : null;
  if (withId?.length === 1) return withId[0]!;
  const r = target.region;
  let best = -1;
  let near = Infinity;
  elements.forEach((e, i) => {
    const same = withId ? withId.includes(i) : e.role === want.role;
    if (!same || elementName(elements, i) !== want.name) return;
    const away = r ? Math.hypot(e.rect.x - r.x, e.rect.y - r.y) : 0;
    if (away < near) {
      best = i;
      near = away;
    }
  });
  return best;
}

/** Where the target is, 0-1 of the picture; null = not on this screen. */
export function targetArea(target: CommentTarget, elements: UiElement[]): Area | null {
  if (target.kind !== "device") return null;
  const r = target.region;
  if (target.element) {
    const i = findElement(elements, target);
    return i < 0 ? null : elements[i]!.rect;
  }
  return r ? { x: r.x, y: r.y, w: r.w ?? 0, h: r.h ?? 0 } : { x: 0, y: 0, w: 1, h: 1 };
}
