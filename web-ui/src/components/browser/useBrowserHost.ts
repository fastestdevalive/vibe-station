import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { ApiInstance } from "@/api";
import type { ArtifactScopeKind, BrowserCommandKind, BrowserCommandResult } from "@/api/types";
import { bootNav, frameNav, reloadNav, stepNav, type BootKind, type BrowserNav } from "@/lib/browserNav";
import { createPagePort } from "./comments/pagePort";
import { normalizeCommand, parseCommandData, parseLocation, type FrameLocation } from "./frameMessages";
import { openFromPage } from "./pageOpen";
import { MAX_DOC_ID_CHARS, pageFrameOrigin } from "./PageFrame";
import { useBlockedNavigation } from "./useBlockedNavigation";
import { useHostFocus } from "./useHostFocus";

export const NAV_WAIT_MS = 10_000;
export const HISTORY_FALLBACK_MS = 1_000;
export { BLOCKED_MATCH_MS } from "./useBlockedNavigation";
export { KEEPALIVE_MS } from "./useHostFocus";
export { PAGE_OPEN_INTERVAL_MS } from "./pageOpen";
const UNCONTROLLABLE = "This page can't be controlled";
const PAGE_CHANGED = "The page changed before the command finished. Run snapshot again.";
const NOT_LOADED = "The page did not load";
/** The bridge's own `wait` default. */
const DEFAULT_WAIT_MS = 5_000;
/** A command the page has not answered yet. */
interface Pending {
  command: BrowserCommandKind;
  startedAt: number;
  /** Posted (again) to the next document: a `wait`, or a command that had no document yet. */
  resend: boolean;
}

export interface BrowserHostOptions {
  client: ApiInstance;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  /** Element that contains the `iframe[data-page-frame]`. */
  containerRef: RefObject<HTMLElement | null>;
  src: string | null;
  targetId: string | null;
  /** Changes whenever the parent loads a page into the frame. */
  frameKey: string;
  visible: boolean;
  /** Changes when this page is opened again; it becomes the current page. */
  openSeq?: number;
  /** A new `openSeq` counts even while off screen: an agent's page behind another tab must take its commands. */
  openWhileHidden?: boolean;
  /** The frame shows a page without a working bridge. */
  unavailable: boolean;
  history: {
    get: () => BrowserNav;
    update: (fn: (nav: BrowserNav) => BrowserNav) => void;
  };
  /** History entry URL for a frame location. */
  entryUrl: (location: FrameLocation) => string;
  /** URL answered to the parent-run `url`/`reload`/`back`/`forward` commands. */
  commandUrl: () => string;
  /** Reload the page the frame is on. */
  reload: () => void;
}

/**
 * Host side of a framed page, shared by the Browser tool and rendered reports: history reporting, agent
 * commands, pane focus, keepalive and blocked-navigation notice. `PageFrame` owns the sandbox and liveness.
 */
export function useBrowserHost(options: BrowserHostOptions) {
  const { client, containerRef, src, frameKey, visible } = options;
  const opts = useRef(options);
  opts.current = options;

  const docIdRef = useRef<string | null>(null);
  /** Where the frame is, tagged with the load it belongs to: the render after a new load must not see the old one. */
  const [at, setAt] = useState<{ frameKey: string; location: FrameLocation } | null>(null);
  const location = at && at.frameKey === frameKey ? at.location : null;
  const [ready, setReady] = useState(false);
  const { blocked, clear: clearBlocked, newDocument: blockedNewDocument, newLoad } = useBlockedNavigation(containerRef, src, visible);
  const ownLoadRef = useRef(true);
  const historyTimerRef = useRef<number | null>(null);
  const pendingRef = useRef<Map<string, Pending>>(new Map());
  const waitersRef = useRef<Set<(arrived: boolean) => void>>(new Set());
  const readyRef = useRef(false);
  const blockedRef = useRef(false);
  blockedRef.current = blocked != null;
  const clearHistoryTimer = useCallback(() => {
    if (historyTimerRef.current != null) window.clearTimeout(historyTimerRef.current);
    historyTimerRef.current = null;
  }, []);
  useEffect(() => clearHistoryTimer, [clearHistoryTimer]);

  const report = useCallback(
    (requestId: string, ok: boolean, data?: BrowserCommandResult, error?: string) => {
      void client
        .reportBrowserCommandResult({ requestId, ok, ...(data ? { data } : {}), ...(error ? { error } : {}) })
        .catch(() => {});
    },
    [client],
  );

  /** The document is gone: a `wait` and a not yet posted command move on to the next one, the rest fail now. */
  const leaveDocument = useCallback(() => {
    for (const [requestId, pending] of pendingRef.current) {
      if (pending.resend) continue;
      if (pending.command.type === "wait") pending.resend = true;
      else {
        pendingRef.current.delete(requestId);
        report(requestId, false, undefined, PAGE_CHANGED);
      }
    }
  }, [report]);

  const failAll = useCallback(
    (error: string) => {
      for (const requestId of pendingRef.current.keys()) report(requestId, false, undefined, error);
      pendingRef.current.clear();
      for (const done of [...waitersRef.current]) done(false);
    },
    [report],
  );
  useEffect(() => () => failAll(PAGE_CHANGED), [failAll]);

  const postToFrame = useCallback(
    (payload: Record<string, unknown>): boolean => {
      const frame = containerRef.current?.querySelector<HTMLIFrameElement>("iframe[data-page-frame]");
      const origin = opts.current.src ? pageFrameOrigin(opts.current.src) : null;
      const docId = docIdRef.current;
      if (!frame?.contentWindow || !origin || !docId) return false;
      try {
        frame.contentWindow.postMessage({ ...payload, docId }, origin);
        return true;
      } catch {
        return false;
      }
    },
    [containerRef],
  );

  /** The comment overlay's line to this frame. */
  const [page] = useState(() => createPagePort(postToFrame));

  // A new load by the parent: forget the previous document.
  useEffect(() => {
    leaveDocument();
    readyRef.current = false;
    docIdRef.current = null;
    ownLoadRef.current = true;
    clearHistoryTimer();
    setReady(false);
    newLoad();
    page.newDocument();
  }, [frameKey, clearHistoryTimer, leaveDocument, newLoad, page]);

  const step = useCallback(
    (delta: 1 | -1): boolean => {
      const { history } = opts.current;
      const next = stepNav(history.get(), delta);
      if (!next) return false;
      clearHistoryTimer();
      history.update(() => next.nav);
      if (!next.viaFrame) return true;
      if (!postToFrame({ type: "vst:history", dir: delta < 0 ? "back" : "forward" })) {
        history.update(reloadNav);
        return true;
      }
      historyTimerRef.current = window.setTimeout(() => {
        historyTimerRef.current = null;
        opts.current.history.update(reloadNav);
      }, HISTORY_FALLBACK_MS);
      return true;
    },
    [postToFrame, clearHistoryTimer],
  );

  /** Resolves true when the next page arrives, false when it does not. */
  const nextPage = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        const done = (arrived: boolean) => {
          window.clearTimeout(timer);
          waitersRef.current.delete(done);
          resolve(arrived);
        };
        const timer = window.setTimeout(() => done(false), NAV_WAIT_MS);
        waitersRef.current.add(done);
      }),
    [],
  );

  const { unavailable } = options;
  useEffect(() => {
    if (unavailable || blocked) failAll(NOT_LOADED);
  }, [unavailable, blocked, failAll]);

  /** Post a command to the current document; a `wait` gets the time it has left. */
  const sendCommand = useCallback(
    (requestId: string, pending: Pending): boolean => {
      const { command, startedAt } = pending;
      const next =
        command.type === "wait"
          ? { ...command, timeoutMs: Math.max(50, (command.timeoutMs ?? DEFAULT_WAIT_MS) - (Date.now() - startedAt)) }
          : command;
      return postToFrame({ type: "vst:cmd", requestId, command: next });
    },
    [postToFrame],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = containerRef.current?.querySelector<HTMLIFrameElement>("iframe[data-page-frame]");
      const current = opts.current;
      const origin = current.src ? pageFrameOrigin(current.src) : null;
      if (!frame || !origin || event.source !== frame.contentWindow || event.origin !== origin) return;
      const data: unknown = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const m = data as Record<string, unknown>;
      if (typeof m.type !== "string" || typeof m.docId !== "string" || !m.docId || m.docId.length > MAX_DOC_ID_CHARS) return;

      // Matched by request id, so a result from the page a click just left still arrives.
      if (m.type === "vst:cmd-result") {
        const requestId = typeof m.requestId === "string" ? m.requestId : "";
        if (!pendingRef.current.delete(requestId)) return;
        const error = typeof m.error === "string" ? m.error : undefined;
        const parsed = parseCommandData(m.data);
        if (m.ok === true && parsed?.png && current.scopeId) {
          void current.client
            .saveBrowserScreenshot({
              scopeKind: current.scopeKind,
              scopeId: current.scopeId,
              pngBase64: parsed.png,
            })
            .then(
              (saved) => report(requestId, true, { ...parsed.data, screenshotPath: saved.path }),
              () => report(requestId, false, parsed.data, "Screenshot not saved"),
            );
          return;
        }
        report(requestId, m.ok === true, parsed?.data, error);
        return;
      }

      if (m.type === "vst:boot" || m.type === "vst:ready") {
        const next = parseLocation(m);
        if (docIdRef.current !== m.docId) {
          // New document. The history entry is recorded once, on its first message.
          const redirected = docIdRef.current != null && !readyRef.current;
          docIdRef.current = m.docId;
          readyRef.current = false;
          leaveDocument();
          page.newDocument();
          blockedNewDocument();
          setReady(false);
          if (next) {
            const viaHistory = historyTimerRef.current != null;
            clearHistoryTimer();
            const own = ownLoadRef.current;
            ownLoadRef.current = false;
            const booted: BootKind =
              m.kind === "replace" || m.kind === "pop" || m.kind === "reload" ? m.kind : "push";
            const kind = viaHistory ? "pop" : own || redirected ? "replace" : booted;
            current.history.update((nav) => ({
              ...bootNav(nav, current.entryUrl(next), kind),
              path: next.path,
            }));
          }
        }
        if (next) setAt({ frameKey: current.frameKey, location: next });
        if (m.type === "vst:ready") {
          readyRef.current = true;
          setReady(true);
          for (const [requestId, pending] of pendingRef.current) {
            if (!pending.resend) continue;
            pending.resend = false;
            sendCommand(requestId, pending);
          }
          for (const done of [...waitersRef.current]) done(true);
          page.ready();
        }
        return;
      }

      if (docIdRef.current != null && m.docId !== docIdRef.current) return;
      if (docIdRef.current != null) page.receive(m);
      if (m.type === "vst:open") {
        const agentActing = [...pendingRef.current.values()].some(
          (p) => p.command.type === "click" || p.command.type === "press",
        );
        openFromPage(m.url, { scopeId: current.scopeId, frame, agentActing });
        return;
      }
      if (m.type === "vst:nav") {
        const next = parseLocation(m);
        const kind = m.kind === "replace" || m.kind === "pop" ? m.kind : "push";
        if (!next) return;
        clearHistoryTimer();
        setAt({ frameKey: current.frameKey, location: next });
        current.history.update((nav) => ({ ...frameNav(nav, kind, current.entryUrl(next)), path: next.path }));
        for (const done of [...waitersRef.current]) done(true);
        return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [containerRef, report, postToFrame, clearHistoryTimer, leaveDocument, sendCommand, blockedNewDocument, page]);

  const { markFocused, answers } = useHostFocus(options);

  useEffect(
    () =>
      client.on("browser:command", (ev) => {
        if (ev.type !== "browser:command") return;
        const current = opts.current;
        if (!current.targetId || (ev.targetId && ev.targetId !== current.targetId)) return;
        if (!answers()) return;
        const command = normalizeCommand(ev.command, ev.args);
        if (!command) return report(ev.requestId, false, undefined, "invalid browser command");
        // Run here, not in the page, so our own history stays right.
        if (command.type === "url") return report(ev.requestId, true, { url: current.commandUrl() });
        if (command.type === "reload" || command.type === "back" || command.type === "forward") {
          const arrived = nextPage();
          if (command.type === "reload") current.reload();
          else if (!step(command.type === "back" ? -1 : 1)) {
            return report(ev.requestId, false, undefined, `nothing to go ${command.type} to`);
          }
          void arrived.then((ok) => {
            report(ev.requestId, ok, { url: opts.current.commandUrl() }, ok ? undefined : NOT_LOADED);
          });
          return;
        }
        if (current.unavailable || blockedRef.current) return report(ev.requestId, false, undefined, UNCONTROLLABLE);
        const pending: Pending = { command, startedAt: Date.now(), resend: !readyRef.current && command.type === "wait" };
        pendingRef.current.set(ev.requestId, pending);
        if (!sendCommand(ev.requestId, pending)) {
          // The mounted page has not booted yet: `vst:ready` posts it.
          if (current.src && !docIdRef.current) {
            pending.resend = true;
            return;
          }
          pendingRef.current.delete(ev.requestId);
          report(ev.requestId, false, undefined, "browser pane is not ready");
        }
      }),
    [client, report, sendCommand, nextPage, step, answers],
  );

  return { location, ready, blocked, clearBlocked, step, markFocused, page };
}
