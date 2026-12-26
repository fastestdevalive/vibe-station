import type { Session } from "@/api/types";
import { isSessionTab, type BaseRef, type CheckoutRef, type TabDescriptor } from "@/lib/baseLayout";

type ToolsContext = { kind: "project" | "worktree"; id: string };

/** What a Space falls back to on a tab without a checkout of its own. */
export interface SpaceContext {
  /** The checkouts of the Space's members. */
  places: CheckoutRef[];
  /** The checkout of the device tab's comments. */
  deviceScope: CheckoutRef | null;
  /** The last checkout a focused tab had. */
  last: CheckoutRef | null;
}

/** The focused tab's own checkout; `null` for a tab without one (dashboard, device, …). */
export function checkoutOfTab(focused: TabDescriptor | null, sessions: Session[]): ToolsContext | null {
  if (!focused) return null;
  if (isSessionTab(focused)) {
    const s = sessions.find((x) => x.id === focused.sessionId);
    if (s?.worktreeId) return { kind: "worktree", id: s.worktreeId };
    return s?.projectId ? { kind: "project", id: s.projectId } : null;
  }
  const checkout = (focused as { checkout?: CheckoutRef }).checkout;
  return checkout && checkout.kind !== "vibe" ? { kind: checkout.kind, id: checkout.id } : null;
}

/** The checkout whose tools pane goes with the focused tab. */
export function toolsContextFor(
  base: BaseRef,
  focused: TabDescriptor | null,
  sessions: Session[],
  space?: SpaceContext,
): ToolsContext | null {
  if (base.kind === "project" || base.kind === "worktree") return { kind: base.kind, id: base.id };
  if (base.kind === "vibe") return null;
  const own = checkoutOfTab(focused, sessions);
  if (own || !space) return own;
  const inSpace = (c: CheckoutRef | null): ToolsContext | null =>
    c && c.kind !== "vibe" && space.places.some((p) => p.kind === c.kind && p.id === c.id) ? { kind: c.kind, id: c.id } : null;
  if (focused?.kind !== "device") return inSpace(space.last);
  // Nothing picked or remembered yet (after a reload): the first member, so the comment buttons still work.
  return inSpace(space.deviceScope) ?? inSpace(space.last) ?? inSpace(space.places.find((p) => p.kind !== "vibe") ?? null);
}
