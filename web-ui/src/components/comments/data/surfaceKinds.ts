import type { CommentThread, TargetKind } from "@/api/types";

/** What names a target: a thread, or anything carrying its `target` and current `key`. */
export type NamedThread = Pick<CommentThread, "target" | "key">;

/** What the rest of the app needs to know about a kind of surface. */
export interface SurfaceKind {
  /** Bring the tab showing the thread's file, page or device on screen. */
  open(thread: CommentThread): void;
  /** A readable name for the thread's key ("Pixel 9" for `avd:Pixel_9`); `undefined` = the usual text. */
  name?(thread: NamedThread): string | undefined;
}

const kinds = new Map<TargetKind, SurfaceKind>();

/** One registration per kind, made when the surface's module loads; the last one wins. Returns the unregister. */
export function registerSurfaceKind(kind: TargetKind, def: SurfaceKind): () => void {
  kinds.set(kind, def);
  return () => {
    if (kinds.get(kind) === def) kinds.delete(kind);
  };
}

export const surfaceKind = (kind: CommentThread["target"]["kind"]): SurfaceKind | undefined => kinds.get(kind as TargetKind);

/** The registered name of a thread's key, if its kind has one. */
export const surfaceName = (thread: NamedThread): string | undefined => surfaceKind(thread.target.kind)?.name?.(thread);
