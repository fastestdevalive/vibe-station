import { useCallback, useEffect, useRef, useState } from "react";
import { Globe } from "lucide-react";
import { api as defaultApi, type ApiInstance } from "@/api";
import { resolveBrowserClientHost } from "@/api/browser";
import { ApiError } from "@/api/errors";
import type { ArtifactScopeKind, BrowserTargetInfo, FileScope } from "@/api/types";
import { BrowserBar } from "@/components/browser/BrowserBar";
import { FrameComments } from "@/components/browser/comments/FrameComments";
import { pageKeyOf } from "@/components/browser/comments/pageSurfaceData";
import { BlockedNavigationNotice } from "@/components/browser/FrameNotices";
import { PageFrame } from "@/components/browser/PageFrame";
import { useBrowserHost } from "@/components/browser/useBrowserHost";
import { Banner } from "@/components/ui/Banner";
import { useWorkspaceStore } from "@/hooks/useStore";
import {
  currentUrl,
  EMPTY_NAV,
  freshFrame,
  normalizeInputUrl,
  openEntry,
  reloadNav,
  rollbackNav,
  seedNav,
  type BrowserNav,
} from "@/lib/browserNav";
import { isLoopbackHost } from "@/lib/links/classifyLink";
import { isTauri } from "@/lib/links/openExternal";
import { openExternal } from "@/lib/openExternal";
import { asLocalhost, isThisMachine } from "@/lib/thisMachine";
import { useBrowserLayerStore } from "@/store/browserLayerStore";

export interface BrowserPanelProps {
  api?: ApiInstance;
  /** Resolved context id: worktree id (scope "worktree") or project id (scope "project"). */
  worktreeId?: string | null;
  scope?: FileScope;
  /** Address to start from when this window has no history for `historyKey`. */
  initialUrl?: string;
  /** Which history in `browserByContext` this is: a split tab's id. Default: the checkout (tools pane). */
  historyKey?: string;
  /** `tab`: a split's page tab (its layer positions and hides it). `panel`: the tools pane's Browser. */
  variant?: "tab" | "panel";
  /** The page is on another address. */
  onUrl?: (url: string) => void;
  /** Set while this is a preview tab that can be kept open. */
  onKeepOpen?: () => void;
  focusAddress?: boolean;
  onAddressFocused?: () => void;
  /** Its split has the keyboard: it listens for the Comment shortcut. */
  focused?: boolean;
  /** False while another tool tab is selected: the panel stays mounted but is not shown. */
  visible?: boolean;
}

/** The page loaded into the frame by the parent. */
interface Frame {
  src: string;
  targetId: string;
  /** App origin the listener stands for. */
  origin: string;
  /** App URL it was loaded with. */
  url: string;
  gen: number;
  /** `BrowserNav.opened` when this page was installed. */
  openSeq?: number;
}

/**
 * One in-app browser page: address bar + Back/Forward/Reload over a proxied localhost target. History lives in
 * the store (`browserByContext`), so the panel can be remounted at any time and returns to the same URL.
 */
export function BrowserPanel(props: BrowserPanelProps) {
  const { api, worktreeId = null, scope = "worktree", initialUrl, visible = true, variant = "panel" } = props;
  const client = api ?? defaultApi;
  const scopeKind: ArtifactScopeKind = scope === "project" ? "project" : "worktree";
  const scopeId = worktreeId ?? "";
  const historyKey = props.historyKey ?? scopeId;
  const containerRef = useRef<HTMLDivElement>(null);

  const nav = useWorkspaceStore((s) => s.browserByContext[historyKey]) ?? EMPTY_NAV;
  const entry = nav.entries[nav.index] ?? null;
  // Both are replaced on every render, below.
  const history = useRef<{ get: () => BrowserNav; update: (fn: (n: BrowserNav) => BrowserNav) => void }>({
    get: () => EMPTY_NAV,
    update: () => {},
  }).current;
  history.get = () => useWorkspaceStore.getState().browserByContext[historyKey] ?? EMPTY_NAV;
  history.update = (fn) => useWorkspaceStore.getState().updateBrowserNav(historyKey, fn);

  const [frame, setFrame] = useState<Frame | null>(null);
  const genRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  /** A typed address on another machine: the page stays, with a line saying it can't open here. */
  const [foreignUrl, setForeignUrl] = useState<string | null>(null);
  /** Frame generation that has finished loading. */
  const [loadedGen, setLoadedGen] = useState(0);
  const cancelLoadRef = useRef<() => void>(() => {});

  const reload = useCallback(() => {
    history.update(reloadNav);
  }, [history]);

  const pageUrl = (pathname: string) => `${frame?.origin ?? ""}${pathname}`;
  const host = useBrowserHost({
    client,
    scopeKind,
    scopeId,
    containerRef,
    src: frame?.src ?? null,
    targetId: frame?.targetId ?? null,
    frameKey: String(frame?.gen ?? 0),
    visible,
    openSeq: frame ? (frame.openSeq ?? 0) + (nav.revisited ?? 0) : undefined,
    openWhileHidden: variant === "tab",
    unavailable: unreachable,
    history,
    entryUrl: (at) => pageUrl(at.path),
    commandUrl: () => currentUrl(history.get()) ?? "",
    reload,
  });

  // What is in the frame, which is not the history entry while another page loads.
  const loadedUrl = frame ? (host.location ? `${frame.origin}${host.location.path}` : frame.url) : null;
  const loadedUrlRef = useRef(loadedUrl);
  loadedUrlRef.current = loadedUrl;

  useEffect(() => {
    const url = initialUrl ? normalizeInputUrl(initialUrl) : null;
    if (url && historyKey && !currentUrl(history.get())) history.update(() => seedNav(url.href));
  }, [initialUrl, historyKey, history]);

  const address = currentUrl(nav);
  const onUrlRef = useRef(props.onUrl);
  onUrlRef.current = props.onUrl;
  useEffect(() => {
    if (address) onUrlRef.current?.(address);
    setForeignUrl(null);
  }, [address]);

  // Load the current entry into a fresh frame whenever the history asks for it (and on mount). Creating a
  // dev target is idempotent per origin, so this also adopts CLI-created and expired targets.
  useEffect(() => {
    const target = normalizeInputUrl(currentUrl(history.get()) ?? "");
    setError(null);
    if (!target || !scopeId) return undefined;
    if (!isLoopbackHost(target.hostname)) {
      openExternal(target.href);
      return undefined;
    }
    history.update(freshFrame);
    let cancelled = false;
    const rollBack = () => {
      const loaded = loadedUrlRef.current;
      if (loaded) history.update((n) => rollbackNav(n, loaded));
    };
    cancelLoadRef.current = () => {
      cancelled = true;
      setLoading(false);
      rollBack();
    };
    setLoading(true);
    const clientHost = resolveBrowserClientHost();
    client
      .createBrowserTarget({ kind: "dev", scopeKind, scopeId, url: target.href, clientHost })
      .then(
        (info: BrowserTargetInfo) => {
          if (cancelled) return;
          genRef.current += 1;
          // The token-free loopback rule depends on the peer the daemon sees, which the page cannot know (a published
          // Docker port is not loopback). So take the cookie whenever the listener is on this page's own host; the
          // desktop webview is another site, where the cookie would not be sent.
          const sameHost = !isTauri() && window.location.hostname === clientHost;
          const src = sameHost && info.bootstrapUrl ? info.bootstrapUrl : info.url;
          // Only now: until here the old page is still mounted and would answer for the new one.
          const openSeq = history.get().opened;
          setFrame({ src, targetId: info.targetId, origin: target.origin, url: target.href, gen: genRef.current, openSeq });
          setUnreachable(false);
          setDismissed(false);
        },
        (e: unknown) => {
          if (cancelled) return;
          setError(e instanceof Error ? e.message : "Couldn't open this URL.");
          rollBack();
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, scopeKind, scopeId, history, nav.load]);

  // After a reconnect the daemon may have forgotten the target (restart): load it again.
  useEffect(() => {
    if (!frame) return undefined;
    return client.on("ws:open", () => {
      void client.getBrowserTarget(frame.targetId).catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) history.update(reloadNav);
      });
    });
  }, [client, frame, history]);

  // Native iframe error events (as well as PageFrame's liveness timers) mark the page unreachable.
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return undefined;
    const onError = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement && event.target.hasAttribute("data-page-frame")) {
        setUnreachable(true);
      }
    };
    root.addEventListener("error", onError, true);
    return () => root.removeEventListener("error", onError, true);
  }, []);

  const submit = (typed: string) => {
    const parsed = normalizeInputUrl(typed);
    if (!parsed) {
      setError("Enter a valid http(s) URL.");
      return;
    }
    setError(null);
    setForeignUrl(null);
    if (!isThisMachine(parsed.hostname) || !scopeId) {
      setForeignUrl(parsed.href);
      return;
    }
    props.onKeepOpen?.();
    history.update((n) => openEntry(n, asLocalhost(parsed).href));
  };

  const frameLoading = frame != null && loadedGen !== frame.gen && !unreachable && !host.ready;
  const stop = () => {
    if (loading) cancelLoadRef.current();
    else setFrame(null);
  };

  return (
    <div
      ref={containerRef}
      className="browser-panel"
      data-browser-panel=""
      style={{ display: visible || variant === "tab" ? "flex" : "none" }}
      onFocus={host.markFocused}
      onPointerDown={host.markFocused}
    >
      <FrameComments
        api={client}
        scopeKind={scopeKind}
        scopeId={scopeId}
        pageKey={pageKeyOf(loadedUrl)}
        port={host.page}
        shortcut={visible && (props.focused ?? true)}
        shown={visible}
        onCompose={props.onKeepOpen}
        onBoxChange={variant === "tab" ? (open) => useBrowserLayerStore.getState().setHeld(historyKey, open) : undefined}
        bar={(toggle) => (
          <BrowserBar
            nav={nav}
            loading={loading || frameLoading}
            onStep={(delta) => host.step(delta)}
            onReload={reload}
            onStop={stop}
            onSubmit={submit}
            onKeepOpen={props.onKeepOpen}
            focusAddress={props.focusAddress}
            onAddressFocused={props.onAddressFocused}
            toolHost={variant === "panel" ? { visible } : null}
            trailing={toggle}
          />
        )}
        notices={
          <>
            {foreignUrl ? (
              <Banner
                tone="error"
                actions={
                  <button type="button" className="comment-btn" onClick={() => openExternal(foreignUrl)}>
                    Open in system browser
                  </button>
                }
              >
                Only localhost opens here
              </Banner>
            ) : host.blocked ? (
              <BlockedNavigationNotice
                blocked={host.blocked}
                onBack={() => {
                  host.clearBlocked();
                  history.update(reloadNav);
                }}
              />
            ) : unreachable && !dismissed ? (
              <Banner
                tone="error"
                actions={
                  <>
                    <button type="button" className="comment-btn" onClick={() => openExternal(entry?.url ?? "")}>
                      Open in system browser
                    </button>
                    <button type="button" className="comment-btn comment-btn--ghost" onClick={() => setDismissed(true)}>
                      Dismiss
                    </button>
                  </>
                }
              >
                This page tried to leave vibe-station, or the browser target is unreachable.
              </Banner>
            ) : null}

            {error ? <Banner tone="error">{error}</Banner> : null}

            {loading ? (
              <div className="browser-panel__loading" role="status">
                Opening…
              </div>
            ) : null}
          </>
        }
      >
        <div className="browser-panel__frame">
          {frame && entry ? (
            <PageFrame
              key={frame.gen}
              src={frame.src}
              title="Browser"
              onLoad={() => setLoadedGen(frame.gen)}
              onUnreachable={() => setUnreachable(true)}
              onAlive={() => setUnreachable(false)}
            />
          ) : (
            <div className="empty-state">
              <Globe size={22} aria-hidden />
              <span>Enter a localhost URL to open it in the in-app browser.</span>
            </div>
          )}
        </div>
      </FrameComments>
    </div>
  );
}
