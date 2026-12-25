/** A page's `window.open` / `_blank` to this machine (`vst:open`). The message can be forged, so it is gated. */
import { useWorkspaceStore } from "@/hooks/useStore";
import { normalizeInputUrl } from "@/lib/browserNav";
import { asLocalhost, isThisMachine } from "@/lib/thisMachine";

/** Pages together may ask for at most one tab in this time. */
export const PAGE_OPEN_INTERVAL_MS = 2_000;

let openedAt = Number.NEGATIVE_INFINITY;

export interface PageOpenFrom {
  scopeId: string;
  frame: HTMLIFrameElement;
  /** An agent's click or key press is running in this page. */
  agentActing: boolean;
}

export function openFromPage(raw: unknown, { scopeId, frame, agentActing }: PageOpenFrom): void {
  const url = typeof raw === "string" && raw.length <= 4096 ? normalizeInputUrl(raw) : null;
  if (!url || !isThisMachine(url.hostname) || !scopeId) return;
  // A click in a child frame activates its ancestors and focuses the frame. Some webviews cannot say.
  const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
  const inFrame = document.activeElement === frame;
  const gesture = inFrame && activation?.isActive === true;
  if (!gesture && !agentActing && (activation || !inFrame)) return;
  if (Date.now() - openedAt < PAGE_OPEN_INTERVAL_MS) return;
  openedAt = Date.now();
  // Only a verified gesture adds a tab that stays; anything else reuses the preview tab, so tabs cannot pile up.
  const intent = gesture ? "new-tab" : agentActing ? "agent" : "link";
  useWorkspaceStore.getState().openBrowserUrl(asLocalhost(url).href, scopeId, intent);
}
