/**
 * The frames of a base's page tabs, and the bodies of its HTML report tabs. They live here, beside the splits, and
 * are only positioned over the split that shows them: moving an iframe in the DOM reloads it, so a tab switch, move,
 * split or fullscreen must not remove or move its node.
 */
import { GLIDE_END } from "@/lib/paneGlide";
import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import type { ApiInstance } from "@/api";
import { useWorkspaceStore } from "@/hooks/useStore";
import { isBrowserTab, type BrowserTab } from "@/lib/baseLayout";
import { onPageFrameFocus } from "@/lib/frameFocus";
import { SplitTabContext } from "@/lib/splitTabContext";
import { useBrowserLayerStore } from "@/store/browserLayerStore";
import { BrowserPanel } from "./BrowserPanel";
import { nextLoaded, type LoadedTabs } from "./loadedTabs";
import type { ReportTab } from "./reportTab";

export interface PageTabPlacement {
  tab: BrowserTab | ReportTab;
  /** The split on screen that holds it (a folded split's tabs are in the one it folded into). */
  groupId: string;
  shown: boolean;
  /** Its split has the keyboard. */
  focused: boolean;
  full: boolean;
}

interface BrowserTabLayerProps {
  api: ApiInstance;
  /** The element the frames are positioned in. */
  boxRef: RefObject<HTMLElement | null>;
  pages: PageTabPlacement[];
  /** The body of a report tab. */
  renderReport: (tab: ReportTab) => ReactNode;
  onFocusGroup: (groupId: string) => void;
  onUrl: (tab: BrowserTab, url: string) => void;
  onKeepOpen: (tabId: string) => void;
}

export function BrowserTabLayer(props: BrowserTabLayerProps) {
  const { api, boxRef, pages, renderReport, onFocusGroup, onUrl, onKeepOpen } = props;
  const requested = useBrowserLayerStore((s) => s.requested);
  const bodies = useBrowserLayerStore((s) => s.bodies);
  const held = useBrowserLayerStore((s) => s.held);
  const focusAddress = useBrowserLayerStore((s) => s.focusAddress);
  const framed = useBrowserLayerStore((s) => s.framed);
  const byId = new Map(pages.map((p) => [p.tab.id as string, p]));

  const loadedRef = useRef<LoadedTabs>({ mounted: [], recent: [] });
  loadedRef.current = nextLoaded(loadedRef.current, {
    // A report tab with no live frame has nothing to keep: it is drawn only while shown.
    // (One asked for behind another tab is drawn until it has a frame.)
    existing: new Set(
      pages
        .filter((p) => isBrowserTab(p.tab) || p.shown || framed.includes(p.tab.id) || requested.includes(p.tab.id))
        .map((p) => p.tab.id),
    ),
    shown: pages.filter((p) => p.shown).map((p) => p.tab.id),
    requested,
    held,
  });
  const { mounted } = loadedRef.current;
  // After each render: a closed tab takes its history with it (closed here or in another window).
  const idsRef = useRef<string[]>([]);
  useEffect(() => {
    const gone = idsRef.current.filter((id) => !byId.has(id));
    idsRef.current = [...byId.keys()];
    if (gone.length) useWorkspaceStore.getState().dropBrowserNavs(gone);
    // A report's request stands until its frame is up (or it is shown): dropped earlier, it would unload at once.
    const taken = pages.filter((p) => isBrowserTab(p.tab) || p.shown || framed.includes(p.tab.id));
    useBrowserLayerStore.getState().takeRequested(new Set(taken.map((p) => p.tab.id)));
  });

  const nodes = useRef(new Map<string, HTMLDivElement>());
  const pagesRef = useRef(byId);
  pagesRef.current = byId;
  const place = useCallback(() => {
    const box = boxRef.current?.getBoundingClientRect();
    if (!box) return;
    for (const [id, node] of nodes.current) {
      const page = pagesRef.current.get(id);
      const body = page && useBrowserLayerStore.getState().bodies[page.groupId];
      if (!body) continue;
      const r = body.getBoundingClientRect();
      // A fullscreen split is `position: fixed`, and so is its frame.
      const origin = page.full ? { left: 0, top: 0 } : box;
      node.style.left = `${r.left - origin.left}px`;
      node.style.top = `${r.top - origin.top}px`;
      node.style.width = `${r.width}px`;
      node.style.height = `${r.height}px`;
    }
  }, [boxRef]);
  useLayoutEffect(place);
  // Placed mid-glide, a page would keep the place its split was passing through.
  useEffect(() => {
    const box = boxRef.current;
    box?.addEventListener(GLIDE_END, place);
    return () => box?.removeEventListener(GLIDE_END, place);
  }, [boxRef, place]);
  // A dragged sash and a resized window change sizes without rendering this.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(place);
    for (const el of [boxRef.current, ...Object.values(bodies)]) if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [bodies, boxRef, place]);

  // The frames are not inside their split: a press or a focused page has to name it.
  const focusRef = useRef(onFocusGroup);
  focusRef.current = onFocusGroup;
  useEffect(
    () =>
      onPageFrameFocus((frame) => {
        for (const [id, node] of nodes.current) {
          const page = pagesRef.current.get(id);
          if (page && node.contains(frame)) focusRef.current(page.groupId);
        }
      }),
    [],
  );

  return (
    <div className="browser-layer">
      {mounted.map((id) => {
        const { tab, groupId, shown, focused, full } = byId.get(id)!;
        if (tab.checkout.kind === "vibe") return null;
        return (
          <div
            key={id}
            ref={(el) => {
              if (el) nodes.current.set(id, el);
              else nodes.current.delete(id);
            }}
            className="browser-tab"
            data-browser-tab={id}
            data-hidden={shown ? undefined : ""}
            data-full={full ? "" : undefined}
            onPointerDownCapture={() => onFocusGroup(groupId)}
          >
            {isBrowserTab(tab) ? (
              <BrowserPanel
                api={api}
                variant="tab"
                historyKey={id}
                worktreeId={tab.checkout.id}
                scope={tab.checkout.kind}
                initialUrl={tab.url}
                visible={shown}
                focused={focused}
                onUrl={(url) => onUrl(tab, url)}
                onKeepOpen={tab.preview ? () => onKeepOpen(id) : undefined}
                focusAddress={focusAddress === id}
                onAddressFocused={() => useBrowserLayerStore.getState().setFocusAddress(null)}
              />
            ) : (
              <SplitTabContext.Provider
                value={{ focused, shown, tabId: id, keepOpen: "preview" in tab && tab.preview ? () => onKeepOpen(id) : undefined }}
              >
                {renderReport(tab)}
              </SplitTabContext.Provider>
            )}
          </div>
        );
      })}
    </div>
  );
}
