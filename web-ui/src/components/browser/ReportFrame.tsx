import { useContext, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { BrowserTargetInfo, CommentPathKind, FileScope } from "@/api/types";
import { FrameComments } from "@/components/browser/comments/FrameComments";
import { BlockedNavigationNotice } from "@/components/browser/FrameNotices";
import { PageFrame } from "@/components/browser/PageFrame";
import { useBrowserHost } from "@/components/browser/useBrowserHost";
import type { ReportTarget } from "@/components/browser/useReportTarget";
import { Banner } from "@/components/ui/Banner";
import { EMPTY_NAV, freshFrame, type BrowserNav } from "@/lib/browserNav";
import { openExternal } from "@/lib/openExternal";
import { SplitTabContext } from "@/lib/splitTabContext";
import { useBrowserLayerStore } from "@/store/browserLayerStore";

interface Props {
  api: ApiInstance;
  report: ReportTarget;
  target: BrowserTargetInfo;
  scopeKind: FileScope;
  scopeId: string;
  path: string;
  pathKind: CommentPathKind;
  /** Changes when the report is opened again, so it becomes the current page. */
  openSeq?: number;
}

const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

/** A rendered HTML report: its frame, agent commands and notice strips. */
export function ReportFrame({ api, report, target, scopeKind, scopeId, path, pathKind, openSeq }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const splitTab = useContext(SplitTabContext);
  const { shown = true, tabId } = splitTab;
  const [actionError, setActionError] = useState<string | null>(null);
  const documentUrl = new URL(target.url);
  const src = report.load.url ?? target.url;

  // In-frame history of this report (links between its pages); not persisted.
  const navRef = useRef<BrowserNav>(EMPTY_NAV);
  const historyRef = useRef({
    get: () => navRef.current,
    update: (fn: (n: BrowserNav) => BrowserNav) => {
      const prev = navRef.current;
      navRef.current = fn(prev);
      const url = navRef.current.entries[navRef.current.index]?.url;
      // A step the page's own history can't make is loaded by us.
      if (url && navRef.current.load !== prev.load) showRef.current(url);
    },
  });
  const showRef = useRef(report.show);
  showRef.current = report.show;
  useEffect(() => {
    navRef.current = { entries: [{ url: target.url }], index: 0, load: 0 };
  }, [target.url]);
  useEffect(() => {
    navRef.current = freshFrame(navRef.current);
  }, [report.load.gen]);

  const host = useBrowserHost({
    client: api,
    scopeKind,
    scopeId,
    containerRef,
    src,
    targetId: target.targetId,
    frameKey: `${target.targetId}:${report.load.gen}`,
    visible: shown,
    openSeq,
    openWhileHidden: !!tabId,
    unavailable: report.unreachable,
    history: historyRef.current,
    entryUrl: (at) => `${documentUrl.origin}${at.path}`,
    commandUrl: () => {
      const at = report.framePathRef.current ?? `${documentUrl.pathname}`;
      return target.pathPrefix && at.startsWith(target.pathPrefix) ? at.slice(target.pathPrefix.length) : at;
    },
    reload: report.reload,
  });
  if (host.location) report.framePathRef.current = host.location.path;

  const act = (fn: () => Promise<unknown>, fallback: string) => {
    setActionError(null);
    void fn().then(
      () => report.reload(),
      (e: unknown) => setActionError(e instanceof Error ? e.message : fallback),
    );
  };
  const allowProject = () =>
    act(async () => {
      await api.allowBrowserProject(target.targetId);
      report.patch({ targetId: target.targetId, allowProject: true, blockedAssets: 0, blockedAssetPaths: [] });
    }, "Couldn’t allow project files");
  const addToArtifact = () =>
    act(async () => {
      await api.addBrowserTargetAssets(target.targetId, { paths: target.blockedAssetPaths ?? [] });
      report.patch({ targetId: target.targetId, blockedAssets: 0, blockedAssetPaths: [] });
    }, "Couldn’t add these files");

  return (
    <div
      ref={containerRef}
      className="report-frame"
      hidden={report.unreachable}
      style={report.unreachable ? { display: "none" } : undefined}
      onFocus={host.markFocused}
      onPointerDown={host.markFocused}
    >
      <FrameComments
        api={api}
        scopeKind={scopeKind}
        scopeId={scopeId}
        pageKey={path}
        pathKind={pathKind}
        port={host.page}
        offPage={host.location != null && host.location.pathname !== documentUrl.pathname}
        shortcut={splitTab.focused && shown}
        shown={shown}
        onBoxChange={tabId ? (open) => useBrowserLayerStore.getState().setHeld(tabId, open) : undefined}
        onCompose={splitTab.keepOpen}
        bar={(toggle) => (
          <div className="report-frame__bar cm-bar">
            <button
              type="button"
              className="html-view__light-btn"
              title="Open in system browser"
              onClick={() => openExternal(target.url)}
            >
              Open in system browser
            </button>
            {toggle}
          </div>
        )}
        notices={
          <>
            {target.blockedAssets > 0 ? (
              <Banner
                tone="info"
                actions={
                  <>
                    {pathKind === "repo" && !target.allowProject ? (
                      <button type="button" className="comment-btn" onClick={allowProject}>
                        Allow project files
                      </button>
                    ) : null}
                    {pathKind === "artifact" && (target.blockedAssetPaths?.length ?? 0) > 0 ? (
                      <button type="button" className="comment-btn" onClick={addToArtifact}>
                        Add to artifact
                      </button>
                    ) : null}
                  </>
                }
              >
                {files(target.blockedAssets)} blocked
                {actionError ? <span role="alert"> — {actionError}</span> : null}
              </Banner>
            ) : null}
            {target.blockedOutside > 0 ? (
              <Banner tone="info">{files(target.blockedOutside)} outside the report’s folder can’t be loaded</Banner>
            ) : null}
            {host.blocked ? (
              <BlockedNavigationNotice
                blocked={host.blocked}
                onBack={() => {
                  host.clearBlocked();
                  report.reload();
                }}
              />
            ) : null}
          </>
        }
      >
        <PageFrame
          key={report.load.gen}
          src={src}
          title={path}
          onUnreachable={() => {
            if (!host.blocked) report.setUnreachable(true);
          }}
          onAlive={() => report.setUnreachable(false)}
          onLoad={report.recordStamp}
        />
      </FrameComments>
    </div>
  );
}
