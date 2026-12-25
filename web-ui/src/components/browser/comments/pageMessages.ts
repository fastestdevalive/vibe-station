/** Validation of the bridge's comment messages. The page is untrusted: shapes are checked and sizes capped. */
import { MAX_QUOTE_BYTES, truncateUtf8 } from "@/components/comments/surface";
import type { FrameRect, PageHit, QuoteRef } from "../injected/pageProtocol";

const MAX_COORD = 100_000;
const MAX_CONTEXT = 128;

export interface PageSelection extends QuoteRef {
  rect: FrameRect;
}

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const coord = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;

export function parseRect(raw: unknown): FrameRect | null {
  const r = record(raw);
  if (!r || !coord(r.x) || !coord(r.y) || !coord(r.width) || !coord(r.height) || r.width < 0 || r.height < 0) return null;
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

export function parseHit(raw: unknown): PageHit | null {
  const hit = record(record(raw)?.hit);
  const element = record(hit?.element);
  const rect = parseRect(hit?.rect);
  const selector = text(element?.selector, 1024);
  if (!element || !rect || !selector) return null;
  const role = text(element.role, 40);
  const id = text(element.id, 128);
  const snippet = text(element.snippet, 512);
  return {
    rect,
    element: {
      name: text(element.name, 120) || "Element",
      selector,
      ...(role ? { role } : {}),
      ...(id ? { id } : {}),
      ...(snippet ? { snippet } : {}),
    },
  };
}

/** One rect (or null) per asked item; anything else counts as not found. */
export function parseRects(raw: unknown, count: number): (FrameRect | null)[] {
  const rects = record(raw)?.rects;
  return Array.from({ length: count }, (_, i) => (Array.isArray(rects) ? parseRect(rects[i]) : null));
}

/** A `vst:selection` push; null when nothing (visible) is selected. */
export function parseSelection(m: Record<string, unknown>): PageSelection | null {
  const rect = parseRect(m.rect);
  const quote = truncateUtf8(text(m.quote, MAX_QUOTE_BYTES), MAX_QUOTE_BYTES);
  if (!rect || !quote || m.visible !== true) return null;
  const occurrence = typeof m.occurrence === "number" && Number.isInteger(m.occurrence) && m.occurrence >= 0 ? m.occurrence : 0;
  return { rect, quote, prefix: text(m.prefix, MAX_CONTEXT), suffix: text(m.suffix, MAX_CONTEXT), occurrence };
}
