import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import { resolveBrowserClientHost } from "@/api/browser";
import { ApiError } from "@/api/errors";
import type { BrowserTargetInfo, CommentPathKind, FileScope } from "@/api/types";

export const REPORT_POLL_MS = 5_000;
export const REPORT_CHANGE_DEBOUNCE_MS = 300;

interface Args {
  api: ApiInstance;
  /** Identifies the report on screen; null when no live frame is wanted. */
  targetKey: string | null;
  scopeKind: FileScope;
  scopeId: string | null;
  path: string | null;
  pathKind: CommentPathKind;
  /** Changes whenever the watched files or the artifact row do. */
  changeSignal: string;
}

type State =
  | { key: string; status: "ready"; target: BrowserTargetInfo }
  | { key: string; status: "failed" };

/** The frame's page: `url` overrides the target URL after a reload of a linked page or a hash. */
interface FrameLoad {
  gen: number;
  url: string | null;
}

/**
 * Lifecycle of the listener target behind a rendered HTML report: create, delete on unmount, live counters,
 * reload only when the report's content stamp changes (seen on a watched change or by the poll: an artifact has no
 * file watcher), recreate after expiry, and the unreachable state.
 */
export function useReportTarget({ api, targetKey, scopeKind, scopeId, path, pathKind, changeSignal }: Args) {
  const [state, setState] = useState<State | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<FrameLoad>({ gen: 0, url: null });
  const [unreachable, setUnreachable] = useState(false);
  const stampRef = useRef<string | undefined>(undefined);
  /** A load is on its way: the daemon's stamp already describes the new page, so the poll waits. */
  const loadingRef = useRef(false);
  /** Listener path the frame is on (with its hash), reported by the host. */
  const framePathRef = useRef<string | null>(null);

  useEffect(() => {
    setState(null);
    setUnreachable(false);
    setLoad((l) => ({ gen: l.gen + 1, url: null }));
    stampRef.current = undefined;
    loadingRef.current = false;
    framePathRef.current = null;
    if (!targetKey || !scopeId || !path) return undefined;
    let cancelled = false;
    let createdId: string | null = null;
    api
      .createBrowserTarget({ kind: "report", scopeKind, scopeId, path, pathKind, clientHost: resolveBrowserClientHost() })
      .then(
        (target) => {
          if (cancelled) {
            void api.deleteBrowserTarget(target.targetId).catch(() => {});
            return;
          }
          createdId = target.targetId;
          setState({ key: targetKey, status: "ready", target });
        },
        () => {
          if (!cancelled) setState({ key: targetKey, status: "failed" });
        },
      );
    return () => {
      cancelled = true;
      if (createdId) void api.deleteBrowserTarget(createdId).catch(() => {});
    };
  }, [api, targetKey, scopeId, path, scopeKind, pathKind, attempt]);

  const current = state && state.key === targetKey ? state : null;
  const target = current?.status === "ready" ? current.target : null;
  const targetId = target?.targetId ?? null;
  const targetRef = useRef(target);
  targetRef.current = target;

  const patch = useCallback((next: Partial<BrowserTargetInfo> & { targetId: string }) => {
    setState((s) =>
      s?.status === "ready" && s.target.targetId === next.targetId ? { ...s, target: { ...s.target, ...next } } : s,
    );
  }, []);

  /** Fetch this target; a 404 means it expired, so it is created again. */
  const fetchInfo = useCallback(async (): Promise<BrowserTargetInfo | null> => {
    const id = targetRef.current?.targetId;
    if (!id) return null;
    try {
      const info = await api.getBrowserTarget(id);
      if (targetRef.current?.targetId !== id) return null;
      patch(info);
      return info;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && targetRef.current?.targetId === id) {
        targetRef.current = null;
        setAttempt((n) => n + 1);
      }
      return null;
    }
  }, [api, patch]);

  /** Remember what the loaded page was built from. */
  const recordStamp = useCallback(() => {
    void fetchInfo().then((info) => {
      if (!info) return;
      loadingRef.current = false;
      stampRef.current = info.contentStamp;
    });
  }, [fetchInfo]);

  const reload = useCallback(() => {
    const t = targetRef.current;
    if (!t) return;
    const url = framePathRef.current ? `${new URL(t.url).origin}${framePathRef.current}` : null;
    setUnreachable(false);
    loadingRef.current = true;
    setLoad((l) => ({ gen: l.gen + 1, url }));
  }, []);

  /** Load another page of this report into the frame (history). */
  const show = useCallback((url: string) => {
    loadingRef.current = true;
    setLoad((l) => ({ gen: l.gen + 1, url }));
  }, []);

  useEffect(() => {
    if (!targetId) return undefined;
    recordStamp();
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchInfo().then((info) => {
        const was = stampRef.current;
        if (loadingRef.current || was === undefined || info?.contentStamp === undefined || info.contentStamp === was) return;
        stampRef.current = info.contentStamp;
        reload();
      });
    }, REPORT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [targetId, fetchInfo, recordStamp, reload]);

  const signalRef = useRef(changeSignal);
  const createFailed = current?.status === "failed";
  const unreachableRef = useRef(unreachable);
  unreachableRef.current = unreachable;
  useEffect(() => {
    if (!targetId && !createFailed) {
      signalRef.current = changeSignal;
      return undefined;
    }
    if (signalRef.current === changeSignal) return undefined;
    const timer = window.setTimeout(() => {
      signalRef.current = changeSignal;
      // The report changed: a page that could not be created is tried again.
      if (createFailed) {
        setAttempt((n) => n + 1);
        return;
      }
      void fetchInfo().then((info) => {
        if (!info) return;
        // A lost page is loaded again whatever the stamp says.
        if (!unreachableRef.current && info.contentStamp !== undefined && info.contentStamp === stampRef.current) return;
        stampRef.current = info.contentStamp;
        reload();
      });
    }, REPORT_CHANGE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [changeSignal, targetId, createFailed, fetchInfo, reload]);

  return {
    target,
    createFailed,
    unreachable,
    setUnreachable,
    load,
    reload,
    show,
    patch,
    recordStamp,
    framePathRef,
  };
}

export type ReportTarget = ReturnType<typeof useReportTarget>;
