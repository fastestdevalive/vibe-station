/** A navigation the UI's CSP refused to frame, and which host's frame it was. */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { isShown } from "./isShown";

/** How close a refused navigation and the frame's `load` without a new document must be. */
export const BLOCKED_MATCH_MS = 1_000;

/** Every mounted host's "am I on screen with a page" check, to tell whose navigation was refused. */
const framingHosts = new Set<() => boolean>();

export function useBlockedNavigation(containerRef: RefObject<HTMLElement | null>, src: string | null, visible: boolean) {
  const [blocked, setBlocked] = useState<{ url: string; host: string } | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  /** A new document since the frame's last `load`; `quietAtRef` is the last `load` that had none. */
  const bootedRef = useRef(false);
  const quietAtRef = useRef(Number.NEGATIVE_INFINITY);
  const refusedRef = useRef<{ url: string; host: string; at: number } | null>(null);

  /** The frame has a new document. */
  const newDocument = useCallback(() => {
    // A `boot` can trail its own `load`: that load was not a quiet one after all.
    if (Date.now() - quietAtRef.current < BLOCKED_MATCH_MS) quietAtRef.current = Number.NEGATIVE_INFINITY;
    else bootedRef.current = true;
    setBlocked(null);
  }, []);
  /** The parent loads a page into the frame. */
  const newLoad = useCallback(() => {
    bootedRef.current = false;
    setBlocked(null);
  }, []);
  const clear = useCallback(() => setBlocked(null), []);

  // The violation is reported on the document, so every host hears it: only the one whose frame loaded without a
  // new document around that time shows the notice.
  useEffect(() => {
    if (!src) return undefined;
    const onScreen = () => visibleRef.current && isShown(containerRef.current);
    framingHosts.add(onScreen);
    const root = containerRef.current;
    const onLoad = (e: Event) => {
      if (!(e.target instanceof HTMLIFrameElement) || !e.target.hasAttribute("data-page-frame")) return;
      if (bootedRef.current) {
        bootedRef.current = false;
        return;
      }
      quietAtRef.current = Date.now();
      const refused = refusedRef.current;
      refusedRef.current = null;
      if (refused && Date.now() - refused.at <= BLOCKED_MATCH_MS) setBlocked({ url: refused.url, host: refused.host });
    };
    const onViolation = (e: SecurityPolicyViolationEvent) => {
      if (e.effectiveDirective !== "frame-src" || !onScreen()) return;
      let host = e.blockedURI;
      try {
        host = new URL(e.blockedURI).host || e.blockedURI;
      } catch {
        /* a bare scheme such as "data" */
      }
      const only = [...framingHosts].filter((shown) => shown()).length === 1;
      if (only || Date.now() - quietAtRef.current <= BLOCKED_MATCH_MS) setBlocked({ url: e.blockedURI, host });
      else refusedRef.current = { url: e.blockedURI, host, at: Date.now() };
    };
    root?.addEventListener("load", onLoad, true);
    document.addEventListener("securitypolicyviolation", onViolation);
    return () => {
      framingHosts.delete(onScreen);
      root?.removeEventListener("load", onLoad, true);
      document.removeEventListener("securitypolicyviolation", onViolation);
    };
  }, [src, containerRef]);

  return { blocked, clear, newDocument, newLoad };
}
