import type { TabDescriptor } from "@/lib/baseLayout";

/** `pin: false` reuses the preview tab; `quiet` adds the tab without activating it or moving focus. */
export interface OpenContentOpts {
  pin: boolean;
  quiet?: boolean;
  /** An agent asked for it: no focus moves, and it stays behind what the user types into (`opensBehind`). */
  agent?: boolean;
  /** Open in a new split to the right of the focused one. */
  split?: boolean;
}

/** Implemented by `BaseWorkspace` and registered while a base is on screen. */
export interface ContentOpener {
  openContent: (tab: TabDescriptor, opts: OpenContentOpts) => void;
  focusedContentTab: () => TabDescriptor | null;
}

let opener: ContentOpener | null = null;
let openerBaseKey: string | null = null;
let beforeOpenGuard: ((opts: OpenContentOpts) => void) | null = null;
const openerListeners = new Set<() => void>();

/** Register a guard invoked before `openContent` (used by `openFromMap` to exit Map without an import cycle). */
export function registerOpenContentGuard(guard: (opts: OpenContentOpts) => void): void {
  beforeOpenGuard = guard;
}

/** Register the on-screen base's opener; returns the unregister. */
export function registerContentOpener(next: ContentOpener, baseKey?: string): () => void {
  opener = next;
  openerBaseKey = baseKey ?? null;
  for (const cb of openerListeners) cb();
  return () => {
    if (opener === next) {
      opener = null;
      openerBaseKey = null;
      for (const cb of openerListeners) cb();
    }
  };
}

/** Base key of the currently registered content opener, or null. */
export function getContentOpenerBaseKey(): string | null {
  return openerBaseKey;
}

/** Subscribe to content opener registration changes. */
export function subscribeContentOpener(cb: () => void): () => void {
  openerListeners.add(cb);
  return () => {
    openerListeners.delete(cb);
  };
}

/** Splits are on screen to open into (not on phones). */
export function hasContentOpener(): boolean {
  return opener !== null;
}

/** For the tools pane: open a file/diff/commit/artifact tab. */
export function openContent(tab: TabDescriptor, opts: OpenContentOpts): void {
  beforeOpenGuard?.(opts);
  opener?.openContent(tab, opts);
}

/** For the tools pane: the focused file/diff/commit/artifact tab, or null. */
export function focusedContentTab(): TabDescriptor | null {
  return opener?.focusedContentTab() ?? null;
}
