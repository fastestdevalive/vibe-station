/** The one `CommentSurface` for framed pages: dev pages in the browser and rendered reports. */
import { makeRect, type CommentSurface, type PlacedThread, type SurfaceHit, type SurfacePick } from "@/components/comments/surface";
import type { CommentPathKind } from "@/api/types";
import { MAX_LOCATE_ITEMS, type FrameRect, type PageHit, type PageLocator } from "../injected/pageProtocol";
import { parsePng } from "../frameMessages";
import { parseHit, parseRects, type PageSelection } from "./pageMessages";
import type { PagePort } from "./pagePort";
import { locatorOf, pngSize, regionRect, regionTarget, targetKeyOf, textTarget, type Size } from "./pageSurfaceData";

export interface PageSurfaceOptions {
  /** Page address without query and fragment, or a report's path. */
  key: string;
  /** Set for a report: selections become text targets on this file. */
  pathKind?: CommentPathKind;
  port: PagePort;
  frame: () => HTMLIFrameElement | null;
  openedBy?: string;
}

/** Where a marked box sits inside its element, so it moves with it. Known only in the window that drew it. */
interface Within {
  dx: number;
  dy: number;
  width: number;
  height: number;
}

export const isSelection = (data: unknown): data is PageSelection => !!data && typeof data === "object" && "quote" in data;

export function createPageSurface(options: PageSurfaceOptions) {
  const { key, pathKind, port, frame } = options;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  /** Frame rects of the things asked about; `null` = not on the page. */
  const rects = new Map<string, FrameRect | null>();
  const wanted = new Map<string, PageLocator>();
  const within = new Map<string, Within>();
  let locating = false;
  let stale = false;
  let picture: Size | null = null;

  const origin = () => frame()?.getBoundingClientRect() ?? new DOMRect();
  const toClient = (r: FrameRect) => makeRect(origin().x + r.x, origin().y + r.y, r.width, r.height);
  const toFrame = (r: FrameRect): FrameRect => ({ x: r.x - origin().x, y: r.y - origin().y, width: r.width, height: r.height });
  const viewport = (): Size => ({ width: origin().width, height: origin().height });
  const asHit = (hit: PageHit | null): SurfaceHit | null =>
    hit ? { rect: toClient(hit.rect), name: hit.element.name, data: hit } : null;

  /** Ask the page where everything wanted is; one request at a time. */
  async function locate(): Promise<void> {
    if (locating) {
      stale = true;
      return;
    }
    locating = true;
    // Batched: every pin of one render asks at once.
    await Promise.resolve();
    stale = false;
    const items = [...wanted].slice(-MAX_LOCATE_ITEMS);
    try {
      const reply = await port.request({ op: "locate", items: items.map(([, locator]) => locator) });
      let moved = false;
      parseRects(reply, items.length).forEach((rect, i) => {
        const id = items[i]![0];
        if (rects.has(id) && JSON.stringify(rects.get(id)) === JSON.stringify(rect)) return;
        rects.set(id, rect);
        moved = true;
      });
      if (moved) notify();
    } catch {
      /* asked again on the page's next change */
    }
    locating = false;
    if (stale) void locate();
  }

  const surface = {
    kind: "page",
    key,
    get openedBy() {
      return options.openedBy;
    },
    async hitTest(x: number, y: number) {
      const at = { x: x - origin().x, y: y - origin().y };
      return asHit(parseHit(await port.request({ op: "hit", ...at })));
    },
    async step(from: SurfaceHit, dir: "next" | "prev" | "parent" | "child") {
      const selector = (from.data as PageHit | undefined)?.element.selector ?? null;
      return asHit(parseHit(await port.request({ op: "step", selector, dir })));
    },
    rectOf({ target }: PlacedThread) {
      const id = targetKeyOf(target);
      const locator = locatorOf(target);
      if (!locator) {
        const fixed = regionRect(target, viewport());
        return fixed ? toClient(fixed) : null;
      }
      if (!wanted.has(id)) {
        wanted.set(id, locator);
        if (!rects.has(id)) void locate();
      }
      const found = rects.get(id);
      if (!found) return null;
      const part = within.get(id);
      return toClient(part ? { x: found.x + part.dx, y: found.y + part.dy, width: part.width, height: part.height } : found);
    },
    async targetFor({ rect, point, hit }: SurfacePick) {
      const marked = toFrame(rect);
      if (hit && isSelection(hit.data) && pathKind) {
        const target = textTarget(key, pathKind, hit.data);
        rects.set(targetKeyOf(target), marked);
        return target;
      }
      let element = hit ? (hit.data as PageHit).element : undefined;
      let elementRect = hit ? (hit.data as PageHit).rect : null;
      if (!hit) {
        // A point has no size, and the page answers nothing for a sizeless miss: 1px gets the element (the body on
        // empty background), so the pin scrolls with the content.
        const box = { ...marked, width: marked.width || 1, height: marked.height || 1 };
        const around = parseHit(await port.request({ op: "hit", ...box }).catch(() => null));
        element = around?.element;
        elementRect = around?.rect ?? null;
      }
      const target = regionTarget({ key, pathKind, rect: marked, point, viewport: viewport(), picture, element });
      const id = targetKeyOf(target);
      if (elementRect) {
        rects.set(id, elementRect);
        if (!hit) within.set(id, { dx: marked.x - elementRect.x, dy: marked.y - elementRect.y, width: marked.width, height: marked.height });
      }
      return target;
    },
    subscribe(onChange: () => void) {
      listeners.add(onChange);
      return () => void listeners.delete(onChange);
    },
    reveal({ target }: PlacedThread) {
      const locator = locatorOf(target);
      if (!locator) return;
      const box = within.get(targetKeyOf(target));
      const part = box && { x: box.dx, y: box.dy, width: box.width, height: box.height };
      void port.request({ op: "reveal", target: locator, ...(part ? { part } : {}) }).catch(() => {});
    },
    async capture() {
      picture = null;
      const reply = (await port.request({ op: "crop" })) as { png?: unknown } | null;
      const png = parsePng(reply?.png);
      if (!png) return null;
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      picture = pngSize(bytes);
      return new Blob([bytes], { type: "image/png" });
    },
    scrollBy(dx: number, dy: number, at: { x: number; y: number }) {
      void port.request({ op: "scrollBy", dx, dy, x: at.x - origin().x, y: at.y - origin().y }).catch(() => {});
    },
    /** Follow the page's pushes; returns the unsubscribe. */
    connect() {
      return port.on((event) => {
        if (event.type === "document") {
          rects.clear();
          notify();
        } else if (event.type === "changed") {
          if (wanted.size) void locate();
          // The frame itself may have moved.
          notify();
        }
      });
    },
  } satisfies CommentSurface & Record<string, unknown>;
  return surface;
}

export type PageSurface = ReturnType<typeof createPageSurface>;
