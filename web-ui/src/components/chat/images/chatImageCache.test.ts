import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_IMAGE_TTL_MS,
  getChatImageSize,
  getCachedChatImage,
  pinChatImage,
  putCachedChatImage,
  resetChatImageCache,
  setCachedChatImageSize,
  setChatImageClock,
} from "./chatImageCache";

let n = 0;
beforeEach(() => {
  n = 0;
  URL.createObjectURL = vi.fn(() => `blob:t/${++n}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => resetChatImageCache());

describe("chatImageCache", () => {
  it("returns the stored url and size", () => {
    const { url, pinKey } = putCachedChatImage("k", new Blob(["x"]));
    setCachedChatImageSize("k", 10, 20);
    expect(getCachedChatImage("k")).toEqual({ url, pinKey, w: 10, h: 20 });
  });

  it("expires after the TTL and a refresh gets a new object url", () => {
    let t = 0;
    setChatImageClock(() => t);
    const first = putCachedChatImage("k", new Blob(["a"])).url;
    setCachedChatImageSize("k", 4, 3);
    t = CHAT_IMAGE_TTL_MS + 1;
    expect(getCachedChatImage("k")).toBeNull();
    expect(getChatImageSize("k")).toEqual({ w: 4, h: 3 });
    expect(putCachedChatImage("k", new Blob(["b"])).url).not.toBe(first);
  });

  it("stores svg data urls as-is (no object url)", () => {
    expect(putCachedChatImage("s", "data:image/svg+xml;base64,AAA").url).toBe("data:image/svg+xml;base64,AAA");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("does not revoke a pinned url on eviction, revokes unpinned ones", () => {
    const { url: first, pinKey } = putCachedChatImage("pinned", new Blob(["x"]));
    const unpin = pinChatImage(pinKey);
    for (let i = 0; i < 60; i++) putCachedChatImage(`k${i}`, new Blob(["x"]));
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(first);
    expect(getCachedChatImage("pinned")?.url).toBe(first);
    unpin();
    for (let i = 0; i < 60; i++) putCachedChatImage(`z${i}`, new Blob(["x"]));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(first);
  });

  it("bounds stored svg data urls: the oldest are dropped past the capacity, expired ones on the next store", () => {
    let t = 0;
    setChatImageClock(() => t);
    for (let i = 0; i < 60; i++) putCachedChatImage(`s${i}`, `data:image/svg+xml;base64,${i}`);
    const kept = Array.from({ length: 60 }, (_, i) => getCachedChatImage(`s${i}`) !== null);
    expect(kept.filter(Boolean).length).toBe(48);
    expect(kept.slice(0, 12).every((k) => !k)).toBe(true);
    expect(getCachedChatImage("s59")?.url).toBe("data:image/svg+xml;base64,59");
    // A raster entry is not counted against (or dropped by) the svg bound.
    const raster = putCachedChatImage("r", new Blob(["x"]));
    for (let i = 60; i < 120; i++) putCachedChatImage(`s${i}`, `data:image/svg+xml;base64,${i}`);
    expect(getCachedChatImage("r")?.url).toBe(raster.url);
    // Expired strings leave on the next store, without being read.
    t = CHAT_IMAGE_TTL_MS + 1;
    putCachedChatImage("fresh", "data:image/svg+xml;base64,F");
    t = 0; // even with the clock back, the expired entries are gone
    expect(getCachedChatImage("s119")).toBeNull();
    expect(getCachedChatImage("fresh")).not.toBeNull();
  });

  it("a pin holds the url it was taken for, even after the key is stored again", () => {
    const shown = putCachedChatImage("k", new Blob(["a"]));
    const next = putCachedChatImage("k", new Blob(["b"])); // same key, new version, before the pin effect ran
    expect(next.pinKey).not.toBe(shown.pinKey);
    const unpin = pinChatImage(shown.pinKey);
    for (let i = 0; i < 60; i++) putCachedChatImage(`k${i}`, new Blob(["x"]));
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(shown.url);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(next.url);
    unpin();
    putCachedChatImage("last", new Blob(["x"]));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(shown.url);
  });
});
