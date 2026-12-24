import type { Session } from "@/api/types";
import { isSessionTab, type BaseRef, type CheckoutRef, type TabDescriptor } from "@/lib/baseLayout";

/** The checkout whose tools pane goes with the focused tab. */
export function toolsContextFor(
  base: BaseRef,
  focused: TabDescriptor | null,
  sessions: Session[],
): { kind: "project" | "worktree"; id: string } | null {
  if (base.kind === "project" || base.kind === "worktree") return { kind: base.kind, id: base.id };
  if (base.kind === "vibe" || !focused) return null;
  if (isSessionTab(focused)) {
    const s = sessions.find((x) => x.id === focused.sessionId);
    if (s?.worktreeId) return { kind: "worktree", id: s.worktreeId };
    return s?.projectId ? { kind: "project", id: s.projectId } : null;
  }
  const checkout = (focused as { checkout?: CheckoutRef }).checkout;
  return checkout && checkout.kind !== "vibe" ? { kind: checkout.kind, id: checkout.id } : null;
}
