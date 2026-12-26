import type { CommentTarget, CommentThread, TargetKind } from "@/api/types";

/**
 * The contract between the overlay kit and whatever is being commented on (docs/COMMENTS.md).
 *
 * COORDINATES: every `DOMRect` and `x, y` here is in client (viewport) pixels of the app's own document, like
 * `getBoundingClientRect()`. A surface drawing into an iframe, a scaled video or a device screen maps to and
 * from them itself.
 */
export interface SurfaceHit {
  rect: DOMRect;
  /** Short name shown while pointing ("Export data"). Never a selector. */
  name: string;
  /** The surface's own, handed back to `targetFor`. */
  data?: unknown;
}

export interface SurfacePick {
  rect: DOMRect;
  /** `rect` has no size: a point. */
  point?: boolean;
  /** Set when an element was clicked (not on a drag box or a point). */
  hit?: SurfaceHit;
}

/** What places a comment: the thread, or just the target of one being written. */
export type PlacedThread = Pick<CommentThread, "target" | "anchor">;
export type StepDirection = "next" | "prev" | "parent" | "child";

export interface CommentSurface {
  kind: TargetKind;
  /** File path, page address or device id: the `key` of this surface's threads. */
  key: string;
  openedBy?: string;
  /** `null` = outline the whole surface. */
  hitTest(x: number, y: number): SurfaceHit | null | Promise<SurfaceHit | null>;
  /** Sync, from cached rects. `null` = "Not on this page now". Also asked about a target with no thread yet. */
  rectOf(thread: PlacedThread): DOMRect | null;
  targetFor(pick: SurfacePick): CommentTarget | Promise<CommentTarget>;
  /** Scrolled, sought, navigated, resized: the kit re-reads `rectOf`. Returns the unsubscribe. */
  subscribe(onChange: () => void): () => void;
  /** Scroll or seek to the thread. */
  reveal(thread: PlacedThread): void;
  /**
   * Keyboard picking: the neighbour of `from` (Tab / Shift+Tab, Alt+Up / Alt+Down). With nothing outlined,
   * `from` is the whole surface (`name` "", no `data`). `null` = there is none.
   */
  step?(from: SurfaceHit, dir: StepDirection): SurfaceHit | null | Promise<SurfaceHit | null>;
  capture?(): Promise<Blob | null>;
  freeze?(): Promise<void>;
  unfreeze?(): void;
}

/** How a session is shown: its name and, optionally, its harness glyph (~12px). */
export interface AgentInfo {
  name: string;
  icon?: React.ReactNode;
}
export type AgentOf = (sessionId: string) => AgentInfo | undefined;

/** What the cards and the box call a target: **Chip** Weekend · `TripFilters.kt:19`. */
export interface TargetLabel {
  name: string;
  detail?: string;
  place?: string;
}
/** Override where the default (`describeTarget`) is not enough, e.g. a device id shown as its name. */
export type DescribeTarget = (target: CommentTarget) => TargetLabel;

/** `commentPictureUrl` with the scope already bound. */
export type PictureUrl = (pictureId: string) => string;

/**
 * What a thread card can do. All by thread id; `putDraft` writes the draft or starts a draft reply. Return its
 * promise: the typed text is cleared only when it resolves.
 */
export interface ThreadActions {
  resolve(threadId: string): void;
  reopen(threadId: string): void;
  putDraft(threadId: string, text: string): Promise<unknown>;
  deleteDraft(threadId: string): void;
}

/** Box text that was never added, kept by the caller in this browser. */
export interface NotFinished {
  id: string;
  label: TargetLabel;
  text: string;
}
