import { useEffect, useRef, useState, type RefObject } from "react";
import { WifiOff } from "lucide-react";
import { api as defaultApi } from "@/api";
import type { ApiInstance, ConnectionState } from "@/api";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import { whenQueuedLayoutsSaved } from "@/store/baseLayoutStore";
import { showToast } from "@/lib/toast";

export interface OfflineOverlayProps {
  api: ApiInstance;
  className?: string;
}

/**
 * The overlay only blocks the pointer, so also keep keyboard focus out of what it covers
 * (its parent element). Focus goes back once the overlay is gone.
 */
function useBlockKeys(layerRef: RefObject<HTMLDivElement | null>, active: boolean) {
  useEffect(() => {
    const layer = layerRef.current;
    const area = layer?.parentElement;
    if (!active || !layer || !area) return;
    let blurred: HTMLElement | null = null;
    const block = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement) || !area.contains(el) || layer.contains(el)) return;
      blurred ??= el;
      el.blur();
    };
    const onFocusIn = (e: FocusEvent) => block(e.target);
    block(document.activeElement);
    area.addEventListener("focusin", onFocusIn);
    return () => {
      area.removeEventListener("focusin", onFocusIn);
      // Deferred: a nested overlay's guard is still attached during this commit's cleanups.
      queueMicrotask(() => {
        if (blurred?.isConnected && document.activeElement === document.body) blurred.focus();
      });
    };
  }, [layerRef, active]);
}

/**
 * Shared offline overlay (Phase 4.4 / 4.5): shown over TerminalPane and ChatPane
 * whenever the connection isn't "online", preventing panes from silently showing
 * frozen/stale content while the daemon is down, reconnecting, or disconnected.
 * While the main column's `ReconnectOverlay` covers them, CSS hides it (one overlay at a time).
 */
export function OfflineOverlay({ api, className }: OfflineOverlayProps) {
  const restarting = useUpdateStore((s) => s.restarting);
  const [connState, setConnState] = useState<ConnectionState>(() => api.getConnectionState());

  useEffect(() => {
    return api.subscribeConnection((s) => setConnState(s));
  }, [api]);

  const layerRef = useRef<HTMLDivElement>(null);
  const shown = !restarting && connState !== "online";
  useBlockKeys(layerRef, shown);

  if (!shown) return null;

  const offlineLabel =
    connState === "disconnected"
      ? "Disconnected — Retry"
      : connState === "connecting"
        ? "Connecting…"
        : "Reconnecting…";

  const layerClass = className
    ? `terminal-spawning-layer terminal-offline-layer ${className}`
    : "terminal-spawning-layer terminal-offline-layer";

  return (
    <div ref={layerRef} className={layerClass} data-testid="offline-overlay">
      <div className="terminal-offline">
        <span className="terminal-offline__label">{offlineLabel}</span>
        {connState === "disconnected" ? (
          <button
            type="button"
            className="terminal-offline__retry"
            onClick={() => api.retryConnection()}
          >
            Retry
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * True while a connection that had been up is down (not on the first connect, nor during an update restart).
 * Says so with a toast when it comes back (not on phones). Call it once per window.
 */
export function useReconnecting(): boolean {
  const restarting = useUpdateStore((s) => s.restarting);
  const [state, setState] = useState<ConnectionState>(() => defaultApi.getConnectionState());
  const wasOnline = useRef(state === "online");
  const lost = useRef(false);
  const isMobile = useIsMobile();
  const phone = useRef(isMobile);
  phone.current = isMobile;

  useEffect(() => {
    let stopWaiting = () => {};
    const unsubscribe = defaultApi.subscribeConnection((s) => {
      if (s === "online") {
        if (lost.current && !phone.current) {
          showToast("Reconnected.");
          stopWaiting();
          stopWaiting = whenQueuedLayoutsSaved(() =>
            showToast("Reconnected. Layout changes made while offline were sent."),
          );
        }
        wasOnline.current = true;
        lost.current = false;
      } else if (wasOnline.current && !useUpdateStore.getState().restarting) {
        lost.current = true;
      }
      setState(s);
    });
    return () => {
      stopWaiting();
      unsubscribe();
    };
  }, []);

  return !restarting && state !== "online" && wasOnline.current;
}

/** Covers the main column (not the sidebar or the top chip) while the daemon is unreachable. */
export function ReconnectOverlay() {
  const [state, setState] = useState<ConnectionState>(() => defaultApi.getConnectionState());
  useEffect(() => defaultApi.subscribeConnection(setState), []);
  const layerRef = useRef<HTMLDivElement>(null);
  useBlockKeys(layerRef, true);
  const gaveUp = state === "disconnected";

  return (
    <div ref={layerRef} className="reconnect-overlay" role="alert">
      <div className="reconnect-overlay__card">
        <WifiOff size={18} aria-hidden />
        <b>{gaveUp ? "Disconnected from vibe-station" : "Reconnecting to vibe-station…"}</b>
        <span>
          {gaveUp ? "Still trying every 15 seconds. " : ""}
          Your tabs, drafts and layout changes are kept, and sent when it's back.
        </span>
        <button type="button" className="reconnect-overlay__retry" onClick={() => defaultApi.retryConnection()}>
          Retry now
        </button>
      </div>
    </div>
  );
}
