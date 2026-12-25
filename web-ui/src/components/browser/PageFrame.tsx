import { useCallback, useEffect, useMemo, useRef, useState } from "react";
/**
 * Named exception to `HTML_IFRAME_SANDBOX` (AGENTS.md § HTML rendering): the page frame loads from a
 * separate `vst-browser` listener origin, never same-origin with the UI. It never receives HTML text;
 * `HtmlView` (`buildHtmlSrcdoc`) remains locked to `HTML_IFRAME_SANDBOX`.
 */
export const PAGE_FRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";
export const PAGE_FRAME_RATE_LIMIT = 20;
export const MAX_DOC_ID_CHARS = 128;
export const PAGE_FRAME_SLOW_MS = 4000;
export const PAGE_FRAME_LOAD_GRACE_MS = 1000;
export const PAGE_FRAME_TIMEOUT_MS = 20_000;

export interface PageFrameProps {
  src: string;
  title?: string;
  /** The listener cannot be reached, or the loaded page has no bridge. */
  onUnreachable?: () => void;
  /** A page with a bridge is there (also after `onUnreachable`). */
  onAlive?: () => void;
  onLoad?: () => void;
  className?: string;
}

/** HTTP(S) origin of a frame URL, or null for non-web/invalid URLs. */
export function pageFrameOrigin(src: string): string | null {
  try {
    const u = new URL(src, window.location.href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Shared iframe for in-app browser targets (`vst-browser` listeners). Only messages from the exact listener
 * origin and source frame count, and only as signs of life (`boot`/`ready` rate-limited to ≤20 msg/s).
 * Outbound messages go only to the listener's exact origin, never `*`.
 */
export function PageFrame({
  src,
  title,
  onUnreachable,
  onAlive,
  onLoad,
  className,
}: PageFrameProps) {
  const onUnreachableRef = useRef(onUnreachable);
  onUnreachableRef.current = onUnreachable;
  const onAliveRef = useRef(onAlive);
  onAliveRef.current = onAlive;
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;

  const origin = useMemo(() => pageFrameOrigin(src), [src]);
  const refused = origin == null || origin === window.location.origin;

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [slow, setSlow] = useState(false);
  /** Document of the last boot/ready, and the one the last `load` event belonged to. */
  const aliveDocRef = useRef<string | null>(null);
  const loadedDocRef = useRef<string | null>(null);
  const timersRef = useRef<{ slow?: number; dead?: number; grace?: number }>({});
  const rateRef = useRef<number[]>([]);

  // A different target forgets the previous document and the rate window.
  useEffect(() => {
    aliveDocRef.current = null;
    loadedDocRef.current = null;
    rateRef.current = [];
  }, [src]);

  useEffect(() => {
    if (!refused) return;
    onUnreachableRef.current?.();
  }, [refused]);

  const clearTimers = useCallback(() => {
    for (const timer of Object.values(timersRef.current)) window.clearTimeout(timer);
    timersRef.current = {};
  }, []);

  // A cross-origin frame gives no reliable `error` event when its listener is down; the bridge's `vst:boot`
  // is the sign of life. A late one restores the page, so the frame is never dropped here.
  useEffect(() => {
    if (refused) return undefined;
    setSlow(false);
    timersRef.current.slow = window.setTimeout(() => setSlow(true), PAGE_FRAME_SLOW_MS);
    timersRef.current.dead = window.setTimeout(() => {
      setSlow(false);
      onUnreachableRef.current?.();
    }, PAGE_FRAME_TIMEOUT_MS);
    return clearTimers;
  }, [src, refused, clearTimers]);

  useEffect(() => {
    if (refused || !origin) return undefined;
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      if (event.origin !== origin) return;

      const data: unknown = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const m = data as Record<string, unknown>;
      if (typeof m.type !== "string") return;
      if (typeof m.docId !== "string" || !m.docId || m.docId.length > MAX_DOC_ID_CHARS) return;

      // Signs of life for the `load` check: never rate-limited, a dropped one would call a live page dead.
      if (m.type === "vst:alive" || m.type === "vst:nav") {
        if (m.docId === aliveDocRef.current) {
          window.clearTimeout(timersRef.current.grace);
          timersRef.current.grace = undefined;
        }
        return;
      }

      if (m.type !== "vst:boot" && m.type !== "vst:ready") return;

      const now = Date.now();
      const times = rateRef.current;
      while (times.length > 0 && now - times[0]! >= 1000) times.shift();
      if (times.length >= PAGE_FRAME_RATE_LIMIT) return;
      times.push(now);

      aliveDocRef.current = m.docId;
      // This answers a `load` that is still being waited on.
      if (timersRef.current.grace !== undefined) loadedDocRef.current = m.docId;
      clearTimers();
      setSlow(false);
      onAliveRef.current?.();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [origin, refused, clearTimers]);

  if (refused) {
    return (
      <div className={className ? `page-frame ${className}` : "page-frame"} role="alert" data-page-frame-refused="">
        Refusing to frame the app origin.
      </div>
    );
  }

  return (
    <div
      className={className ? `page-frame ${className}` : "page-frame"}
      // Takes the focus in the frame's place when a script gives it one (`installFrameFocusGuard`).
      data-page-frame-host=""
      tabIndex={-1}
      style={{ display: "flex", flex: 1, minHeight: 0, minWidth: 0, position: "relative" }}
    >
      {slow ? (
        <div className="page-frame__slow" role="status">
          Still loading…
        </div>
      ) : null}
      <iframe
        ref={frameRef}
        className="page-frame__frame"
        data-page-frame=""
        title={title ?? "Page"}
        src={src}
        sandbox={PAGE_FRAME_SANDBOX}
        referrerPolicy="no-referrer"
        style={{ flex: 1, width: "100%", border: 0, background: "var(--bg-primary)" }}
        onLoad={() => {
          onLoadRef.current?.();
          window.clearTimeout(timersRef.current.grace);
          timersRef.current.grace = undefined;
          const alive = aliveDocRef.current;
          if (alive != null && alive !== loadedDocRef.current) {
            loadedDocRef.current = alive;
            return;
          }
          // Loaded with no new document (yet): give its `boot` a moment to arrive. WebKit also fires `load` on a
          // same-document Back, so ask the page we know whether it is still there.
          if (alive != null && origin) {
            frameRef.current?.contentWindow?.postMessage({ type: "vst:ping", docId: alive }, origin);
          }
          timersRef.current.grace = window.setTimeout(() => {
            timersRef.current.grace = undefined;
            if (aliveDocRef.current != null && aliveDocRef.current !== loadedDocRef.current) {
              loadedDocRef.current = aliveDocRef.current;
              return;
            }
            clearTimers();
            setSlow(false);
            onUnreachableRef.current?.();
          }, PAGE_FRAME_LOAD_GRACE_MS);
        }}
        onError={() => onUnreachableRef.current?.()}
      />
    </div>
  );
}
