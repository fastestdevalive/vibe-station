import type { ApiInstance } from "@/api";
import * as chatSnapshotCache from "./chatSnapshotCache";
import * as outlineCache from "./transcriptOutlineCache";

const watched = new WeakSet<ApiInstance>();

/**
 * Revert and Undo can hit a chat that is not on screen (another device). Its cached
 * rows are then wrong, and a delta replay would not fix them, so drop both caches.
 */
export function evictOnHistoryChange(api: ApiInstance): void {
  if (watched.has(api)) return;
  watched.add(api);
  api.on("session:history_changed", (e) => {
    if (e.type !== "session:history_changed") return;
    chatSnapshotCache.evict(e.sessionId);
    outlineCache.evict(e.sessionId);
  });
}
