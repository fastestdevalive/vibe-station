/** Which target agent commands go to: this host's claim on its target, and what it tells the daemon. */
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { ApiInstance } from "@/api";
import type { ArtifactScopeKind } from "@/api/types";
import { onPageFrameFocus } from "@/lib/frameFocus";
import { isShown } from "./isShown";
import { claimTarget, replayFocus, type TargetClaim } from "./targetHosts";

export const KEEPALIVE_MS = 5 * 60_000;

interface HostFocusOptions {
  client: ApiInstance;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  containerRef: RefObject<HTMLElement | null>;
  targetId: string | null;
  visible: boolean;
  openSeq?: number;
  openWhileHidden?: boolean;
}

export function useHostFocus(options: HostFocusOptions) {
  const { client, scopeKind, scopeId, containerRef, targetId, visible, openSeq } = options;
  const opts = useRef(options);
  opts.current = options;
  const claimRef = useRef<TargetClaim | null>(null);
  const openedSeqRef = useRef<number | undefined>(undefined);

  const focus = useCallback(
    (id: string, active: boolean, keepalive?: boolean) => {
      if (!scopeId || typeof client.browserPaneFocus !== "function") return;
      const args = [id, scopeKind, scopeId, active] as const;
      void (keepalive ? client.browserPaneFocus(...args, true) : client.browserPaneFocus(...args)).catch(() => {});
    },
    [client, scopeKind, scopeId],
  );
  const takeFocus = useCallback(
    (id: string) => {
      claimRef.current?.promote();
      focus(id, true);
    },
    [focus],
  );
  const markFocused = useCallback(() => {
    const id = opts.current.targetId;
    if (id && opts.current.visible && isShown(containerRef.current)) takeFocus(id);
  }, [takeFocus, containerRef]);

  // Declared before the focus effect below, so a new target is claimed before it is focused.
  useEffect(() => {
    if (!targetId) return undefined;
    const claim = claimTarget(targetId, () => focus(targetId, true));
    claimRef.current = claim;
    const timer = window.setInterval(() => focus(targetId, false, true), KEEPALIVE_MS);
    return () => {
      window.clearInterval(timer);
      claimRef.current = null;
      // Another host on this target keeps it focused: saying anything would make it the newest one.
      if (claim.release()) focus(targetId, false);
    };
  }, [targetId, focus]);
  // Dev StrictMode releases the claim and makes it again: the open counts again for the new one.
  useEffect(() => () => void (openedSeqRef.current = undefined), []);
  useEffect(() => {
    const opened = openSeq !== undefined && openSeq !== openedSeqRef.current && openSeq > 0;
    openedSeqRef.current = openSeq;
    if (targetId && opened && opts.current.openWhileHidden) takeFocus(targetId);
    else markFocused();
  }, [targetId, visible, openSeq, markFocused, takeFocus]);
  useEffect(() => client.on("ws:open", replayFocus), [client]);

  useEffect(
    () =>
      onPageFrameFocus((frame) => {
        if (containerRef.current?.contains(frame)) markFocused();
      }),
    [markFocused, containerRef],
  );

  /** False while another host on the same target is the one that answers. */
  const answers = useCallback(() => !claimRef.current || claimRef.current.isFirst(), []);

  return { markFocused, answers };
}
