import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronDown, ChevronUp, MessageSquare } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { ArtifactScopeKind } from "@/api/types";
import { placeLabel } from "@/components/spaces/SpaceTerminalDialog";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useVirtualKeyboardVisible } from "@/hooks/useVirtualKeyboardVisible";
import { registerEscapeLayer } from "@/lib/escapeLayers";
import { useToolsBaseStore } from "@/lib/toolsPaneView";
import { uncover } from "../data/commentJump";
import { useCommentScope, useScopeThreads } from "../data/commentSelectors";
import { useUnfinishedStore } from "../data/unfinished";
import { useCommentsListStore, useScopeList } from "../data/useCommentsListStore";
import { fetchCommentScope } from "../data/useCommentsSync";
import { CommentSendButton } from "../surface/CommentSendButton";
import { useCommentSend } from "../surface/useCommentSend";
import { CommentsListBody } from "./CommentsListBody";
import { listCounts } from "./model";
import { useListHeight } from "./useListHeight";
import "../surface/base.css";
import "./commentsPanel.css";

/** Arrow keys move the top edge by this much. */
const STEP = 24;

export interface CommentsPanelProps {
  api: ApiInstance;
  scopeId: string;
  scopeKind: ArtifactScopeKind;
}

/** How tall the bar is (0 = not there yet), for the tools pane's compact fit. */
export function useCommentsBarHeight(scopeId: string | null, isMobile: boolean): number {
  const count = useScopeThreads(scopeId).length;
  const failed = useCommentScope(scopeId)?.status === "error";
  const unfinished = useUnfinishedStore((s) => s.items.some((u) => u.scopeId === scopeId));
  return scopeId && (count || failed || unfinished) ? (isMobile ? 44 : 32) + 1 : 0;
}

/** Every comment of a worktree or project: a bar at the bottom of the tools pane that opens into the list. */
export function CommentsPanel(p: CommentsPanelProps) {
  // Another scope starts clean: an open Send menu closes with the old one.
  return <Panel key={p.scopeId} {...p} />;
}

function Panel({ api, scopeId, scopeKind }: CommentsPanelProps) {
  const isMobile = useIsMobile();
  const list = useScopeList(scopeId);
  const open = list.open;
  const scope = { scopeId, scopeKind };
  const { ticks, ...send } = useCommentSend(api, scope, { probe: open });
  const threads = useScopeThreads(scopeId);
  const status = useCommentScope(scopeId);
  const unfinished = useUnfinishedStore((s) => s.items).filter((u) => u.scopeId === scopeId && u.id !== list.writingId);
  const inSpace = useToolsBaseStore((s) => s.base?.kind === "space");
  const keyboard = useVirtualKeyboardVisible();
  const [menuOpen, setMenuOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ id: string; seq: number } | null>(null);
  const orderRef = useRef<string[]>([]);
  const root = useRef<HTMLElement>(null);
  const bar = useRef<HTMLButtonElement>(null);
  const loadFailed = status?.status === "error" && !threads.length && !unfinished.length;
  // The failed bar has no list to size: measuring starts over once Retry brings the list back.
  const height = useListHeight(root, open && !loadFailed);
  const cover = open && (isMobile || height.short);
  useEffect(() => useCommentsListStore.getState().patch(scopeId, { covering: cover }), [scopeId, cover]);
  // Picking another tool or file under a covering list closes it, or the pick would seem to do nothing.
  const under = useWorkspaceStore((s) => `${s.layoutByWorktree[scopeId]?.toolPanelTab}|${s.activeFilePath}`);
  const wasUnder = useRef(under);
  useEffect(() => {
    if (wasUnder.current === under) return;
    wasUnder.current = under;
    uncover(scopeId);
  }, [scopeId, under]);

  const counts = listCounts(threads, unfinished);
  const shown = threads.length > 0 || unfinished.length > 0 || open;

  const close = () => {
    useCommentsListStore.getState().patch(scopeId, { open: false });
    bar.current?.focus({ preventScroll: true });
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    return registerEscapeLayer(
      "comment-list",
      () => closeRef.current(),
      () => root.current?.closest(".tool-panel") ?? root.current?.parentElement ?? null,
    );
  }, [open]);

  if (loadFailed) {
    return (
      <section className="cmp" aria-label="Comments">
        <div className="cmp-bar">
          <span className="cmp-bar__t cmp-bar__t--still">
            <MessageSquare size={14} aria-hidden="true" />
            <span className="cmp-bar__say">Couldn’t load comments</span>
          </span>
          <button type="button" className="cm-btn cm-btn--ghost" onClick={() => void fetchCommentScope(api, scopeKind, scopeId)}>
            Retry
          </button>
        </div>
      </section>
    );
  }
  if (!shown) return null;

  const bad = send.sendFailed || send.deliveries.some((d) => d.state === "failed" || d.state === "timed_out");
  const footer = open && (counts.notSent > 0 || send.deliveries.length > 0 || !!send.error);
  const resolvedToggle = open && counts.resolved > 0;

  const onSend = () => {
    const first = orderRef.current.find((id) => ticks.tickedIds.includes(id));
    send.onSend();
    if (first) setFocusRequest((r) => ({ id: first, seq: (r?.seq ?? 0) + 1 }));
  };

  const drag = (e: PointerEvent) => {
    e.preventDefault();
    const start = root.current?.getBoundingClientRect().height ?? 0;
    const y = e.clientY;
    const at = (ev: globalThis.PointerEvent) => Math.min(Math.max(start + y - ev.clientY, height.min), height.max);
    const move = (ev: globalThis.PointerEvent) => height.setDraft(at(ev));
    const up = (ev: globalThis.PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (ev.clientY !== y) height.commit(at(ev));
      height.setDraft(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const onResizeKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const now = height.shown ?? root.current?.getBoundingClientRect().height ?? 0;
    height.commit(now + (e.key === "ArrowUp" ? STEP : -STEP));
  };

  return (
    <section
      ref={root}
      className={`cmp${open ? " cmp--open" : ""}${cover ? " cmp--cover" : ""}${keyboard && !menuOpen ? " cmp--keyboard" : ""}`}
      aria-label="Comments"
      style={open && !cover && height.shown != null ? { height: height.shown } : undefined}
    >
      {open && !cover ? (
        <div
          className="cmp-resize"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize the comment list"
          aria-valuenow={height.shown ?? undefined}
          aria-valuemin={height.shown != null ? height.min : undefined}
          aria-valuemax={height.shown != null ? height.max : undefined}
          title="Drag to resize. Double-click to reset."
          tabIndex={0}
          onPointerDown={drag}
          onDoubleClick={height.reset}
          onKeyDown={onResizeKey}
        />
      ) : null}
      <div className="cmp-bar">
        <button
          ref={bar}
          type="button"
          className="cmp-bar__t"
          aria-expanded={open}
          title={open ? "Close the list" : "Show every comment here"}
          onClick={() => useCommentsListStore.getState().patch(scopeId, { open: !open })}
        >
          <MessageSquare size={14} aria-hidden="true" />
          <b>Comments</b>
          {inSpace ? (
            <span className="cmp-bar__ws">{placeLabel({ key: scopeId, baseKind: scopeKind === "project" ? "project" : "worktree", baseId: scopeId, dir: "", agents: [] })}</span>
          ) : null}
          <span className="cmp-bar__say">
            {counts.open ? `${counts.open} open` : counts.resolved ? "All resolved" : ""}
            {!open && counts.open && bad ? <em> · Couldn’t send</em> : null}
            {!open && counts.open && !bad && counts.notSent ? ` · ${counts.notSent} not sent` : null}
          </span>
          {resolvedToggle ? null : open ? (
            <ChevronDown size={14} aria-hidden="true" className="cmp-bar__chev" />
          ) : (
            <ChevronUp size={14} aria-hidden="true" className="cmp-bar__chev" />
          )}
        </button>
        {resolvedToggle ? (
          <>
            <button
              type="button"
              className="cm-btn cm-btn--ghost"
              aria-pressed={list.showResolved}
              onClick={() => useCommentsListStore.getState().patch(scopeId, { showResolved: !list.showResolved })}
            >
              Resolved {counts.resolved}
            </button>
            <button type="button" className="cm-ib" aria-label="Close the comment list" title="Close the list" onClick={close}>
              <ChevronDown size={14} />
            </button>
          </>
        ) : null}
      </div>
      {open ? (
        <CommentsListBody
          api={api}
          scope={scope}
          ticks={ticks}
          offline={send.offline}
          focusRequest={focusRequest}
          onFocusRequestDone={() => setFocusRequest(null)}
          orderRef={orderRef}
          onFocusBar={() => bar.current?.focus({ preventScroll: true })}
        />
      ) : null}
      {footer ? (
        <div className="cmp-foot">
          <CommentSendButton {...send} onSend={onSend} onOpenChange={setMenuOpen} />
        </div>
      ) : null}
    </section>
  );
}
