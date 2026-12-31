/**
 * Where an in-app browser page opens (board table "What opens where"). The rules are pure (`planBrowserOpen`,
 * `planBlankTab`, `opensBehind`); the on-screen base registers the opener that carries them out
 * (`useBrowserOpener`). With none registered (phone, no splits) the caller uses the tools pane's Browser panel.
 */
import { isAreaGroup, type ComposedLayout } from "@/lib/baseViews";
import {
  browserPlacement,
  firstContentGroupId,
  groupOrder,
  isBrowserTab,
  visibleTabs,
  type CheckoutRef,
} from "@/lib/baseLayout";

/** `link`: a tapped link. `new-tab`: a page opening a window on a user gesture. `agent`: `vst browser open`. */
export type BrowserOpenIntent = "link" | "new-tab" | "agent";

export type BrowserOpenPlan =
  | { action: "show"; tabId: string; navigate: boolean }
  | { action: "add"; preview: boolean; groupId: string; split: boolean };

export interface PlanContext {
  layout: ComposedLayout;
  focusedGroupId: string;
  checkout: CheckoutRef;
  /** Full address a tab is on, from this window's history. */
  urlOf: (tabId: string) => string | undefined;
}

export const sameAddress = (a: string | undefined, b: string): boolean => {
  try {
    return !!a && new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
};

/** The page tabs of a layout, the focused split's first. */
function pageTabs(layout: ComposedLayout, focused: string) {
  const groups = [focused, ...groupOrder(layout).filter((g) => g !== focused)];
  return groups.flatMap((g) => visibleTabs(layout, g).filter(isBrowserTab));
}

export function planBrowserOpen(ctx: PlanContext, url: string, intent: BrowserOpenIntent): BrowserOpenPlan {
  if (intent !== "new-tab") {
    const pages = pageTabs(ctx.layout, ctx.focusedGroupId);
    // A tab's checkout decides its proxy and cookies (and which checkout's agent commands reach it).
    const own = pages.filter((t) => t.checkout.kind === ctx.checkout.kind && t.checkout.id === ctx.checkout.id);
    // A restored tab this window has not shown yet has no history: its saved address stands in.
    const there = own.find((t) => sameAddress(ctx.urlOf(t.id) ?? t.url, url));
    if (there) return { action: "show", tabId: there.id, navigate: false };
    const preview = own.find((t) => t.preview);
    if (preview) return { action: "show", tabId: preview.id, navigate: true };
  }
  return { action: "add", preview: intent !== "new-tab", ...browserPlacement(ctx.layout, ctx.focusedGroupId) };
}

/** The globe: the focused split's blank page tab, else a new one there. From an agent's view: where pages go. */
export function planBlankTab(ctx: PlanContext): { action: "show"; tabId: string } | { action: "add"; groupId: string } {
  const { layout } = ctx;
  const at = ctx.focusedGroupId;
  const groupId = isAreaGroup(layout, at)
    ? browserPlacement(layout, at).groupId
    : layout.groups[at]?.role === "terminal"
      ? firstContentGroupId(layout)
      : at;
  const blank = visibleTabs(layout, groupId)
    .filter(isBrowserTab)
    .find((t) => !t.url && !ctx.urlOf(t.id));
  return blank ? { action: "show", tabId: blank.id } : { action: "add", groupId };
}

/** An agent never hides what the user types into: its page stays behind a focused chat, terminal or composer. */
export function opensBehind(inFocusedGroup: boolean, activeKind: string | undefined): boolean {
  return inFocusedGroup && ["agent", "terminal", "vibe-draft", "new-tab"].includes(activeKind ?? "");
}

export interface BrowserOpener {
  /** False when it cannot show the page (no layout yet). */
  open: (url: string, contextId: string, intent: BrowserOpenIntent) => boolean;
  openBlank: (contextId: string) => void;
}

let opener: BrowserOpener | null = null;

/** Register the on-screen base's opener; returns the unregister. */
export function registerBrowserOpener(next: BrowserOpener): () => void {
  opener = next;
  return () => {
    if (opener === next) opener = null;
  };
}

export const openBrowserInSplits = (url: string, contextId: string, intent: BrowserOpenIntent): boolean =>
  opener?.open(url, contextId, intent) ?? false;

export const openBlankBrowserTab = (contextId: string): void => opener?.openBlank(contextId);
