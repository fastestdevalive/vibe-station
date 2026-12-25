/**
 * The comment kit wired around one framed page: the browser tab, the phone's Browser panel and a rendered report
 * all use this. The caller draws the bar (with the toggle) and passes the frame as children.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MessageSquarePlus } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { ArtifactScopeKind, CommentPathKind } from "@/api/types";
import {
  CommentBox,
  CommentLayer,
  CommentList,
  CommentSendButton,
  CommentToggle,
  commentErrorText,
  describeTarget,
  makeRect,
  openCount,
  useCommentSend,
  useSurfaceBox,
  useSurfaceComments,
  type AgentOf,
  type CommentScope,
  type SurfaceHit,
  type SurfacePick,
} from "@/components/comments/surface";
import { isShown } from "@/components/browser/isShown";
import { Banner } from "@/components/ui/Banner";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";
import { createPageSurface, isSelection, type PageSurface } from "./pageCommentSurface";
import { openerKey, usePageOpenerStore } from "./pageCommentStore";
import { isHiddenIn } from "./pageSurfaceData";
import "./pageSurfaceKind";
import type { PageSelection } from "./pageMessages";
import type { PagePort } from "./pagePort";
import "./frameComments.css";

/** A jump scrolls again once the frame has kept one size this long, and watches until it has been still for longer. */
const REVEAL_SETTLE_MS = 200;
const REVEAL_WATCH_MS = 1_500;

const selectionKey = (s: PageSelection) => JSON.stringify([s.occurrence, s.prefix, s.quote, s.suffix]);

export interface FrameCommentsProps {
  api: ApiInstance;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  /** Page address without query and fragment, or a report's path. Empty: nothing to comment on. */
  pageKey: string;
  /** Set for a report, whose text can be selected and commented. */
  pathKind?: CommentPathKind;
  port: PagePort;
  /** The frame shows something that is not `pageKey` (a page a report links to). */
  offPage?: boolean;
  /** Listen for the toggle's shortcut: this is the focused, shown frame. */
  shortcut: boolean;
  /** False while the frame stays mounted but hidden: it takes no thread asked for from outside. */
  shown?: boolean;
  /** A new comment was started. */
  onCompose?: () => void;
  /** A comment box is open over the page. */
  onBoxChange?: (open: boolean) => void;
  /** The row above the page; `toggle` goes at its right end. */
  bar: (toggle: ReactNode) => ReactNode;
  notices?: ReactNode;
  children: ReactNode;
}

export function FrameComments(props: FrameCommentsProps) {
  const { api, scopeKind, scopeId, pageKey, pathKind, port, offPage, onBoxChange, shown = true } = props;
  const disabled = !pageKey || !!offPage;
  const stageRef = useRef<HTMLDivElement>(null);
  const surface: PageSurface = useMemo(
    () =>
      createPageSurface({
        key: pageKey,
        pathKind,
        port,
        frame: () => stageRef.current?.querySelector("iframe[data-page-frame]") ?? null,
        get openedBy() {
          return usePageOpenerStore.getState().openerOf(scopeId, openerKey(pageKey, pathKind));
        },
      }),
    [pageKey, pathKind, port, scopeId],
  );
  useEffect(() => surface.connect(), [surface]);
  const [, setTick] = useState(0);
  useEffect(() => surface.subscribe(() => setTick((n) => n + 1)), [surface]);

  // A report holds two kinds of thread: spots on the page, and text (selected on it, or on its source).
  const scope = useMemo(() => ({ scopeKind, scopeId }), [scopeKind, scopeId]);
  const page = useSurfaceComments(api, scope, "page", pageKey);
  const text = useSurfaceComments(api, scope, "text", pageKey);
  // Both make the same calls; `page`'s are used, so its error is the one to show.
  const { nextNumber, actions, create, unfinished, clearWantedThread, error, clearError } = page;
  const threads = useMemo(() => [...page.threads, ...text.threads].sort((a, b) => a.number - b.number), [page.threads, text.threads]);
  const notFinished = useMemo(() => [...page.unfinished.items, ...text.unfinished.items], [page.unfinished.items, text.unfinished.items]);
  const [active, setActive] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [selection, setSelection] = useState<PageSelection | null>(null);
  const [noShot, setNoShot] = useState(false);
  /** The selection the new box is on, and the one last commented: the page keeps it selected and reports it again. */
  const picked = useRef<PageSelection | null>(null);
  const commented = useRef<string | null>(null);
  const { box, startNew, resume, setText, openThread, close, abandon, freeze, release } = useSurfaceBox(surface, {
    onAbandon: unfinished.keep,
  });

  useEffect(() => {
    if (!disabled) return;
    setActive(false);
    abandon();
  }, [disabled, abandon]);
  useEffect(() => {
    window.addEventListener("pagehide", abandon);
    return () => window.removeEventListener("pagehide", abandon);
  }, [abandon]);

  // Asked for from outside (a composer row, a chat card).
  const wanted = page.wantedThread ?? text.wantedThread;
  const toReveal = useRef<string | null>(null);
  useEffect(() => {
    if (!wanted || disabled || !shown || !isShown(stageRef.current)) return;
    clearWantedThread();
    if (wanted.resolvedAt) setShowResolved(true);
    openThread(wanted.id);
    toReveal.current = wanted.id;
  }, [wanted, disabled, shown, clearWantedThread, openThread]);
  const [revealed, setRevealed] = useState<(typeof threads)[number] | null>(null);
  // The page may still be loading: scroll to the thread once it is found.
  useEffect(() => {
    const t = toReveal.current ? threads.find((x) => x.id === toReveal.current) : undefined;
    if (!t || !surface.rectOf(t)) return;
    toReveal.current = null;
    surface.reveal(t);
    setRevealed(t);
  });

  const boxOpen = box !== null;
  // A jump can open the panel around the frame and dock the thread under it: what was scrolled into view at the
  // first size is off screen at the last one, so scroll again when the size settles.
  const shownThread = box?.kind === "thread" ? box.threadId : null;
  useEffect(() => {
    const stage = stageRef.current;
    if (!revealed || revealed.id !== shownThread || !stage || typeof ResizeObserver === "undefined") return undefined;
    let again: number | undefined;
    let end: number | undefined;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(again);
      window.clearTimeout(end);
      again = window.setTimeout(() => surface.reveal(revealed), REVEAL_SETTLE_MS);
      end = window.setTimeout(() => setRevealed(null), REVEAL_WATCH_MS);
    });
    observer.observe(stage);
    return () => {
      observer.disconnect();
      window.clearTimeout(again);
      window.clearTimeout(end);
    };
  }, [revealed, shownThread, surface]);
  // A docked box (phone, narrow split) shortens the frame over the thing just picked: bring it back into view.
  const newTarget = box?.kind === "new" ? box.target : null;
  useEffect(() => {
    const stage = stageRef.current;
    if (!newTarget || !stage || typeof ResizeObserver === "undefined") return undefined;
    let settled: number | undefined;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(settled);
      settled = window.setTimeout(() => {
        const frame = stage.getBoundingClientRect();
        // A floating box takes no room: the page is left where the user put it.
        if (frame.height >= (stage.parentElement?.getBoundingClientRect().height ?? 0)) return;
        const rect = surface.rectOf({ target: newTarget });
        if (rect && isHiddenIn(rect, frame)) surface.reveal({ target: newTarget });
      }, REVEAL_SETTLE_MS);
    });
    observer.observe(stage);
    return () => {
      observer.disconnect();
      window.clearTimeout(settled);
    };
  }, [newTarget, surface]);
  const boxChange = useRef(onBoxChange);
  boxChange.current = onBoxChange;
  useEffect(() => {
    if (!boxOpen) return undefined;
    boxChange.current?.(true);
    return () => boxChange.current?.(false);
  }, [boxOpen]);

  /** The button and the page's shortcut. */
  const setCommenting = (on: boolean) => {
    setActive(on);
    if (!on) abandon();
  };
  const toggle = useRef({ disabled, active, set: setCommenting });
  toggle.current = { disabled, active, set: setCommenting };
  useEffect(
    () =>
      port.on((event) => {
        if (event.type === "selection") {
          const s = event.selection;
          if (s && selectionKey(s) === commented.current) return;
          commented.current = null;
          setSelection(s);
        } else if (event.type === "comment-key" && !toggle.current.disabled) {
          // Any page can post this: it counts only while the user is in that frame.
          const frame = stageRef.current?.querySelector("iframe[data-page-frame]");
          if (frame && document.activeElement === frame) toggle.current.set(!toggle.current.active);
        }
      }),
    [port],
  );

  const pick = (p: SurfacePick) => {
    props.onCompose?.();
    setNoShot(false);
    picked.current = null;
    startNew(p);
  };
  const commentOnSelection = (s: PageSelection) => {
    const frame = stageRef.current?.getBoundingClientRect();
    const rect = makeRect((frame?.x ?? 0) + s.rect.x, (frame?.y ?? 0) + s.rect.y, s.rect.width, s.rect.height);
    setSelection(null);
    pick({ rect, hit: { rect, name: "", data: s } });
    picked.current = s;
  };

  const sessions = useServerStore((s) => s.sessions);
  const agentOf: AgentOf = (id) => {
    const session = sessions.find((s) => s.id === id);
    return session ? { name: sessionLabel(session) } : { name: "Agent" };
  };
  const pictureUrl = (id: string) => api.commentPictureUrl(scopeId, scopeKind, id);

  const add = async (body: string) => {
    if (box?.kind !== "new" || !box.target || saving) return;
    setSaving(true);
    setSaveError(null);
    const comment = {
      id: box.threadId,
      target: box.target,
      text: body,
      picture: box.picture,
      ...(surface.openedBy ? { openedBy: surface.openedBy } : {}),
    };
    try {
      let lostPicture = false;
      await create(comment).catch((e: unknown) => {
        // The picture may be what failed: without one the comment is still saved.
        if (!comment.picture) throw e;
        lostPicture = true;
        return create({ ...comment, picture: null });
      });
      setNoShot(lostPicture);
      if (picked.current) {
        const done = selectionKey(picked.current);
        commented.current = done;
        setSelection((now) => (now && selectionKey(now) === done ? null : now));
      }
      close();
    } catch (e) {
      setSaveError(commentErrorText(e));
    } finally {
      setSaving(false);
    }
  };
  const resumeKept = (id: string) => {
    const kept = notFinished.find((n) => n.id === id);
    if (!kept) return;
    unfinished.discard(id);
    setActive(true);
    props.onCompose?.();
    resume(kept);
  };
  // Up / down in the box: ask the page what is around and inside the picked element (not for selected text).
  const picking = box?.kind === "new" ? box.pick?.hit : undefined;
  const hit = picking && !isSelection(picking.data) ? picking : undefined;
  const [near, setNear] = useState<{ of: SurfaceHit; parent: SurfaceHit | null; child: SurfaceHit | null }>();
  useEffect(() => {
    if (!hit) return;
    let live = true;
    void Promise.all([surface.step(hit, "parent"), surface.step(hit, "child")]).then(
      ([parent, child]) => {
        if (live) setNear({ of: hit, parent, child });
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [hit, surface]);
  const repick = (to: SurfaceHit | null) => to && pick({ rect: to.rect, hit: to });
  const nesting =
    near && near.of === hit && (near.parent || near.child)
      ? { onParent: () => repick(near.parent), onChild: () => repick(near.child), atOutermost: !near.parent, atInnermost: !near.child }
      : undefined;

  const open = box?.kind === "thread" ? threads.find((t) => t.id === box.threadId) : undefined;
  const openRect = open && !disabled ? surface.rectOf(open) : null;
  const select = (id: string) => {
    const t = threads.find((x) => x.id === id);
    if (t) surface.reveal(t);
    openThread(id);
  };

  return (
    <>
      {props.bar(
        <CommentToggle
          active={active}
          onActiveChange={setCommenting}
          openCount={openCount(threads)}
          hasComments={threads.length > 0 || notFinished.length > 0}
          listOpen={listOpen}
          onListOpenChange={setListOpen}
          disabled={disabled}
          shortcut={props.shortcut}
        />,
      )}
      {props.notices}
      {error ? (
        <Banner
          tone="error"
          actions={
            <button type="button" className="comment-btn comment-btn--ghost" onClick={clearError}>
              Dismiss
            </button>
          }
        >
          {error}
        </Banner>
      ) : null}
      {noShot ? (
        <Banner
          tone="info"
          actions={
            <button type="button" className="comment-btn comment-btn--ghost" onClick={() => setNoShot(false)}>
              Dismiss
            </button>
          }
        >
          No screenshot
        </Banner>
      ) : null}
      <div className="cm-split frame-comments">
        <div className="cm-split__row">
          <div className="cm-frame">
            <div className="cm-stage" ref={stageRef}>
              {props.children}
              {!disabled ? (
                <CommentLayer
                  surface={surface}
                  threads={threads}
                  active={active}
                  onActiveChange={setActive}
                  openThreadId={open?.id}
                  pending={box?.kind === "new" ? { pick: box.pick, target: box.target, number: nextNumber } : null}
                  showResolved={showResolved}
                  onPick={pick}
                  onPickStart={freeze}
                  onPickCancel={release}
                  onOpenThread={openThread}
                  onScrollBy={(dx, dy, at) => surface.scrollBy(dx, dy, at)}
                />
              ) : null}
              {selection && !active && !box && !disabled && pathKind ? (
                <button
                  type="button"
                  className="cm-btn cm-btn--primary frame-comments__select"
                  style={{ left: Math.max(0, selection.rect.x), top: Math.max(0, selection.rect.y + selection.rect.height + 6) }}
                  onClick={() => commentOnSelection(selection)}
                >
                  <MessageSquarePlus size={14} aria-hidden="true" />
                  Comment
                </button>
              ) : null}
            </div>
            {box?.kind === "new" ? (
              <CommentBox
                key={box.id}
                mode="write"
                anchor={box.target ? surface.rectOf({ target: box.target }) : (box.pick?.rect ?? null)}
                number={nextNumber}
                label={box.target ? describeTarget(box.target) : { name: "Comment" }}
                nesting={nesting}
                initialText={box.text}
                busy={!box.target || saving}
                warning={box.error ?? (saveError ?? (box.noPicture ? "No screenshot" : undefined))}
                onTextChange={setText}
                onSubmit={(body) => void add(body)}
                onCancel={() => {
                  setSaveError(null);
                  close();
                }}
              />
            ) : open ? (
              <CommentBox
                key={open.id}
                mode="thread"
                anchor={openRect}
                thread={open}
                actions={actions}
                missing={!openRect}
                onClose={close}
                agentOf={agentOf}
                pictureUrl={pictureUrl}
              />
            ) : null}
          </div>
          {listOpen ? (
            <CommentList
              threads={threads}
              actions={actions}
              selectedId={open?.id}
              onSelect={select}
              showResolved={showResolved}
              onShowResolvedChange={setShowResolved}
              onClose={() => setListOpen(false)}
              missingIds={new Set(threads.filter((t) => disabled || !surface.rectOf(t)).map((t) => t.id))}
              notFinished={notFinished}
              onResume={resumeKept}
              onDiscard={unfinished.discard}
              agentOf={agentOf}
              pictureUrl={pictureUrl}
              footer={<Send api={api} scopeKind={scopeKind} scopeId={scopeId} />}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}

/** The list's footer (its own component: the list mounts only while open). */
function Send({ api, ...scope }: { api: ApiInstance } & CommentScope) {
  return <CommentSendButton {...useCommentSend(api, scope)} />;
}
