/** Pure helpers between the contract's comment targets and what is in the frame. */
import type { CommentPathKind, CommentTarget, RegionTarget, TextTarget } from "@/api/types";
import type { FrameRect, PageElement, PageLocator } from "../injected/pageProtocol";
import type { PageSelection } from "./pageMessages";

/** A page's comment key: its address without query and fragment. Empty when there is no web address. */
export function pageKeyOf(url: string | null | undefined): string {
  try {
    const u = new URL(url ?? "");
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.origin}${u.pathname}` : "";
  } catch {
    return "";
  }
}

export interface Size {
  width: number;
  height: number;
}

const unit = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 10_000) / 10_000;

export function regionTarget(input: {
  key: string;
  pathKind?: CommentPathKind;
  /** What was marked, in frame pixels. */
  rect: FrameRect;
  point?: boolean;
  viewport: Size;
  /** Pixels of the saved picture; the viewport's when there is none. */
  picture?: Size | null;
  element?: PageElement;
}): RegionTarget {
  const { rect, viewport, element } = input;
  const w = viewport.width || 1;
  const h = viewport.height || 1;
  const size = input.picture ?? viewport;
  return {
    kind: "page",
    key: input.key,
    ...(input.pathKind ? { pathKind: input.pathKind } : {}),
    region: {
      x: unit(rect.x / w),
      y: unit(rect.y / h),
      ...(input.point ? {} : { w: unit(rect.width / w), h: unit(rect.height / h) }),
    },
    size: { w: Math.round(size.width), h: Math.round(size.height) },
    ...(element ? { element } : {}),
  };
}

export function textTarget(path: string, pathKind: CommentPathKind, s: PageSelection): TextTarget {
  const { quote, prefix, suffix, occurrence } = s;
  return { kind: "text", surface: "html", path, pathKind, quote, prefix, suffix, occurrence };
}

/** How the page is asked for a target's place; null when only the stored region says where. */
export function locatorOf(target: CommentTarget): PageLocator | null {
  if (target.kind === "text") {
    const { quote, prefix, suffix, occurrence } = target;
    return { quote, prefix, suffix, occurrence };
  }
  if (target.kind === "unknown" || !target.element?.selector) return null;
  return { selector: target.element.selector };
}

/** Rects are cached per marked thing: it is also asked about targets that have no thread yet. */
export function targetKeyOf(target: CommentTarget): string {
  if (target.kind === "text") return JSON.stringify([target.quote, target.prefix, target.suffix, target.occurrence]);
  if (target.kind === "unknown") return "unknown";
  return JSON.stringify([target.element?.selector, target.region]);
}

export function regionRect(target: CommentTarget, viewport: Size): FrameRect | null {
  if (target.kind === "text" || target.kind === "unknown") return null;
  const r = target.region ?? { x: 0, y: 0, w: 1, h: 1 };
  return {
    x: r.x * viewport.width,
    y: r.y * viewport.height,
    width: (r.w ?? 0) * viewport.width,
    height: (r.h ?? 0) * viewport.height,
  };
}

/** Whether a marked thing is out of sight in the frame. One taller than the frame only has to fill half of it. */
export function isHiddenIn(rect: FrameRect, frame: FrameRect): boolean {
  const bottom = rect.y + rect.height;
  const frameBottom = frame.y + frame.height;
  if (rect.height < frame.height) return rect.y < frame.y || bottom > frameBottom;
  return Math.min(bottom, frameBottom) - Math.max(rect.y, frame.y) < frame.height / 2;
}

/** Width and height from a PNG's header. */
export function pngSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 24 || bytes[1] !== 0x50) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
