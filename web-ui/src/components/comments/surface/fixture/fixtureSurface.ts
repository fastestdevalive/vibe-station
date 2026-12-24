import { makeRect, type Box } from "../rects";
import type { CommentSurface, PlacedThread, SurfaceHit, SurfacePick } from "../types";

/** A made-up page: named boxes in its own coordinates, scrollable, with async answers like an iframe's. */
export const FIXTURE_KEY = "localhost:5199/settings";
export const FIXTURE_SIZE = { w: 420, h: 640 };

export interface FixtureElement extends Box {
  id: string;
  role: string;
  name: string;
}

export const FIXTURE_ELEMENTS: FixtureElement[] = [
  { id: "title", role: "Heading", name: "Settings", x: 24, y: 24, w: 140, h: 30 },
  { id: "export", role: "Button", name: "Export data", x: 292, y: 24, w: 104, h: 32 },
  { id: "tz", role: "Field", name: "Time zone", x: 24, y: 110, w: 300, h: 34 },
  { id: "report", role: "Field", name: "Weekly report", x: 24, y: 176, w: 300, h: 34 },
  { id: "members", role: "Link", name: "Manage members", x: 24, y: 232, w: 130, h: 20 },
  { id: "save", role: "Button", name: "Save settings", x: 24, y: 560, w: 118, h: 34 },
];

/** The one container on the page: Alt+Up from a member outlines it, Alt+Down goes back in. */
export const FIXTURE_GROUP: FixtureElement & { members: readonly string[] } = {
  id: "form",
  role: "Group",
  name: "Notifications",
  x: 16,
  y: 100,
  w: 320,
  h: 164,
  members: ["tz", "report", "members"],
};

export interface FixtureSurface extends CommentSurface {
  /** The element showing the page; rects are measured from it. */
  attach(el: HTMLElement | null): void;
  scroll(): number;
  scrollBy(dy: number): void;
  /** Elements that are on the page now (removing one gives "Not on this page now"). */
  elements(): readonly FixtureElement[];
  remove(id: string): void;
  frozen(): boolean;
}

export function createFixtureSurface(): FixtureSurface {
  let host: HTMLElement | null = null;
  let scrollY = 0;
  let frozen = false;
  let elements = [...FIXTURE_ELEMENTS];
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((f) => f());
  const origin = () => host?.getBoundingClientRect() ?? { x: 0, y: 0 };
  const toClient = (b: Box) => makeRect(origin().x + b.x, origin().y + b.y - scrollY, b.w, b.h);
  const toPage = (x: number, y: number) => ({ x: x - origin().x, y: y - origin().y + scrollY });

  /** A thread's place in page coordinates. */
  function boxOf(thread: PlacedThread): Box | null {
    const t = thread.target;
    if (t.kind !== "page") return null;
    if (t.element) return [...elements, FIXTURE_GROUP].find((e) => e.id === t.element!.id) ?? null;
    const r = t.region;
    if (!r) return { x: 0, y: 0, ...FIXTURE_SIZE };
    const { w, h } = FIXTURE_SIZE;
    return { x: r.x * w, y: r.y * h, w: (r.w ?? 0) * w, h: (r.h ?? 0) * h };
  }

  return {
    kind: "page",
    key: FIXTURE_KEY,
    async hitTest(x, y): Promise<SurfaceHit | null> {
      const p = toPage(x, y);
      const el = elements.find((e) => p.x >= e.x && p.x <= e.x + e.w && p.y >= e.y && p.y <= e.y + e.h);
      return el ? { rect: toClient(el), name: el.name, data: el.id } : null;
    },
    rectOf(thread) {
      const b = boxOf(thread);
      return b ? toClient(b) : null;
    },
    async targetFor({ rect, point, hit }: SurfacePick) {
      const el = hit && [...elements, FIXTURE_GROUP].find((e) => e.id === hit.data);
      const p = toPage(rect.x, rect.y);
      const at = { x: p.x / FIXTURE_SIZE.w, y: p.y / FIXTURE_SIZE.h };
      return {
        kind: "page" as const,
        key: FIXTURE_KEY,
        size: FIXTURE_SIZE,
        region: point ? at : { ...at, w: rect.width / FIXTURE_SIZE.w, h: rect.height / FIXTURE_SIZE.h },
        ...(el ? { element: { id: el.id, role: el.role, name: el.name } } : {}),
      };
    },
    step(from, dir) {
      const members = elements.filter((e) => FIXTURE_GROUP.members.includes(e.id));
      const inGroup = from.data === FIXTURE_GROUP.id;
      let e: FixtureElement | undefined;
      if (dir === "parent") e = members.some((m) => m.id === from.data) ? FIXTURE_GROUP : undefined;
      else if (dir === "child") e = inGroup ? members[0] : undefined;
      else {
        const at = elements.findIndex((x) => x.id === (inGroup ? members[0]?.id : from.data));
        e = elements[at < 0 ? (dir === "next" ? 0 : elements.length - 1) : at + (dir === "next" ? 1 : -1)];
      }
      return e ? { rect: toClient(e), name: e.name, data: e.id } : null;
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => void listeners.delete(onChange);
    },
    reveal(thread) {
      const b = boxOf(thread);
      if (b) this.scrollBy(Math.min(0, b.y - scrollY - 40));
    },
    async freeze() {
      frozen = true;
    },
    unfreeze() {
      frozen = false;
    },
    attach(el) {
      host = el;
      changed();
    },
    scroll: () => scrollY,
    scrollBy(dy) {
      scrollY = Math.max(0, Math.min(FIXTURE_SIZE.h - (host?.clientHeight || FIXTURE_SIZE.h), scrollY + dy));
      changed();
    },
    elements: () => elements,
    remove(id) {
      elements = elements.filter((e) => e.id !== id);
      changed();
    },
    frozen: () => frozen,
  };
}
