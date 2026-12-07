import { ObjectUrlLru } from "@/components/background/objectUrlLru";

/**
 * Chat image cache: a bounded object-URL LRU (shared implementation) plus the natural size and a
 * fetch time per key, so a virtualised row that remounts paints at its final size without a refetch.
 * Every entry expires after `CHAT_IMAGE_TTL_MS`: a program that rewrites a file at the same path
 * shows the new bytes on the next mount. SVGs are stored as `data:` strings, never object URLs.
 */
export const CHAT_IMAGE_TTL_MS = 30_000;
const CAPACITY = 48;

export interface CachedChatImage {
  url: string;
  /** Names the stored URL itself (not just the cache key): pass it to `pinChatImage`. */
  pinKey: string;
  w?: number;
  h?: number;
}

const blobs = new ObjectUrlLru(CAPACITY);
/** `lruKey` is versioned per put so a refresh never reuses a stale object URL. */
/** Natural sizes outlive the TTL (a remount of a virtualised row reserves its final box even when the bytes refetch). */
const sizes = new Map<string, { w: number; h: number }>();
const SIZE_CAP = 500;
const meta = new Map<string, { at: number; lruKey: string; w?: number; h?: number; data?: string }>();
let version = 0;

let now = () => Date.now();
/** Test hook. */
export function setChatImageClock(fn: () => number): void {
  now = fn;
}

export function getCachedChatImage(key: string): CachedChatImage | null {
  const m = meta.get(key);
  if (!m) return null;
  if (now() - m.at > CHAT_IMAGE_TTL_MS) {
    meta.delete(key);
    return null;
  }
  const url = m.data ?? blobs.get(m.lruKey);
  if (!url) {
    meta.delete(key);
    return null;
  }
  const size = sizes.get(key);
  return { url, pinKey: m.lruKey, ...(size ? { w: size.w, h: size.h } : {}) };
}

/** Store a raster blob (object URL) or an SVG `data:` URL. Returns the URL to render and its pin key. */
export function putCachedChatImage(key: string, source: Blob | string): { url: string; pinKey: string } {
  const lruKey = `${key}@${++version}`;
  const url = typeof source === "string" ? source : blobs.put(lruKey, source);
  meta.delete(key); // re-insert: Map order is store order, oldest first
  meta.set(key, { at: now(), lruKey, ...(typeof source === "string" ? { data: source } : {}) });
  prune();
  return { url, pinKey: lruKey };
}

/**
 * Bound `meta` on every store. The LRU only bounds object URLs; an SVG `data:` string lives in `meta`
 * itself, so expired entries are dropped and at most `CAPACITY` strings are kept (oldest store first).
 * A mounted image holds its own copy of the string, so dropping one here never blanks it.
 */
function prune(): void {
  const t = now();
  let data = 0;
  for (const [k, m] of meta) {
    if (t - m.at > CHAT_IMAGE_TTL_MS) meta.delete(k);
    else if (m.data !== undefined) data += 1;
  }
  if (data <= CAPACITY) return;
  for (const [k, m] of meta) {
    if (m.data === undefined) continue;
    meta.delete(k);
    if (--data <= CAPACITY) return;
  }
}

/** Last known natural size of a key, fresh or expired. */
export function getChatImageSize(key: string): { w: number; h: number } | null {
  return sizes.get(key) ?? null;
}

export function setCachedChatImageSize(key: string, w: number, h: number): void {
  sizes.delete(key);
  sizes.set(key, { w, h });
  if (sizes.size > SIZE_CAP) sizes.delete(sizes.keys().next().value as string);
  const m = meta.get(key);
  if (m) meta.set(key, { ...m, w, h });
}

/**
 * Keep one stored object URL alive while an `<img>` / zoom overlay shows it. Takes the `pinKey` that
 * came with that URL, never the cache key: the key may have been stored again since (a refresh after
 * the TTL, a retry), and pinning "the key's current entry" would leave the URL on screen revocable.
 */
export function pinChatImage(pinKey: string): () => void {
  return blobs.pin(pinKey);
}

/** Test hook. */
export function resetChatImageCache(): void {
  blobs.clear();
  meta.clear();
  sizes.clear();
  now = () => Date.now();
}
