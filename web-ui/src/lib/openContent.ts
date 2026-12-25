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

/** Register the on-screen base's opener; returns the unregister. */
export function registerContentOpener(next: ContentOpener): () => void {
  opener = next;
  return () => {
    if (opener === next) opener = null;
  };
}

/** Splits are on screen to open into (not on phones). */
export function hasContentOpener(): boolean {
  return opener !== null;
}

/** For the tools pane: open a file/diff/commit/artifact tab. */
export function openContent(tab: TabDescriptor, opts: OpenContentOpts): void {
  opener?.openContent(tab, opts);
}

/** For the tools pane: the focused file/diff/commit/artifact tab, or null. */
export function focusedContentTab(): TabDescriptor | null {
  return opener?.focusedContentTab() ?? null;
}
