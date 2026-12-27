import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ApiInstance } from "@/api";
import type { ArtifactScopeKind, CommentPathKind, CommentTarget, ReviewSurface } from "@/api/types";
import { isHtmlPath } from "@/components/preview/htmlDocument";
import { registerEscapeLayer } from "@/lib/escapeLayers";
import { randomId } from "@/lib/uuid";
import { describeCodeRow, describeDiffRow, describeSelection, type DescribeContext, type SelectionResult } from "./anchorGeometry";
import { useCommentsListStore, useScopeList } from "../data/useCommentsListStore";
import { useWritingMark } from "../list/useListToggle";
import { showToast } from "@/lib/toast";
import { useCommentFocus } from "../data/commentFocus";
import { jumpToComment } from "../data/commentJump";
import { cssEscape } from "./textJump";
import { inMatchingView } from "./matchingView";
import { isTextThread, useCommentScope, useScopeThreads } from "../data/commentSelectors";
import { TextCommentsContext, type TextCommentsValue, type DiffCorpus, type OpenOpts } from "./TextCommentsContext";
import { linkRules } from "./commentLinkRules";
import { PinMeasurer } from "./pinMeasurer";
import { rowComments, targetFromAnchor, type RowComment } from "./rowComment";
import { buildSurfaceComments, DRAFT_ID } from "./rowIndex";
import { SelectionPopover } from "./SelectionPopover";
import { CommentBox, describeTarget, nextInMark } from "../surface";
import { useAgentOf } from "./useAgentOf";
import { commentErrorText, createComment, threadActions } from "../data/threadActions";
import type { CommentAnchor } from "./types";
import { leftOpen, useUnfinishedStore, type Unfinished } from "../data/unfinished";
import { useApiOnline } from "../data/useApiOnline";
import { useCommentScopeLoad } from "../data/useCommentsSync";
import { useCommentShortcut } from "./useCommentShortcut";
import { useCommentStore } from "../data/useCommentStore";
import { useGutterRoving } from "./useGutterRoving";

/** How long a card is waited for before the box opens instead. */
const CARD_WAIT_MS = 600;

interface Props {
  api: ApiInstance;
  scopeKind: ArtifactScopeKind;
  scopeId: string | null;
  /** Repo-relative path, or the absolute path of an artifact. */
  path: string | null;
  pathKind: CommentPathKind;
  /** The `[data-comment-surface]` element (`.preview-body`). */
  rootEl: HTMLElement | null;
  /** Why commenting is unavailable for what is on screen (commit scope, image, binary). */
  disabledReason: string | null;
  diffScope: "local" | "branch" | "none" | "commit";
  baseSha?: string;
  /** The file or diff body is on screen (cached content counts). */
  contentReady: boolean;
  /** Current text of the file (code surface and the diff's new side). */
  fileText: string | null;
  /** A comment box opened here: the tab keeps itself, so another file can't replace it. */
  onCommentStart?: () => void;
  children: ReactNode;
}

interface NewComment {
  kind: "new";
  /** Thread id, minted when the box opens and reused by every retry (create is idempotent by id). */
  id: string;
  path: string;
  target: CommentTarget;
  text: string;
  anchorEl: HTMLElement | null;
  returnFocus: HTMLElement | null;
}

type Box = NewComment | { kind: "thread"; id: string; anchorEl: HTMLElement | null };

/**
 * Owns what a file preview needs to take comments: the box, the selected thread, the list's state and the
 * selection mapping. `DiffView`, `CodeView` and `MarkdownView` find it through context; outside it (chat
 * bubbles, tool cards) they stay inert.
 */
export function TextCommentsProvider({
  api,
  scopeKind,
  scopeId,
  path,
  pathKind,
  rootEl,
  disabledReason,
  diffScope,
  baseSha,
  contentReady,
  fileText,
  onCommentStart,
  children,
}: Props) {
  const scoped = !!scopeId && scopeId !== "__none__" && !!path;
  const enabled = scoped && !disabledReason;
  useCommentScopeLoad(api, scopeKind, scoped ? scopeId : null);
  const scope = useCommentScope(scopeId);
  const scopeThreads = useScopeThreads(scopeId);
  const threads = useMemo(() => scopeThreads.filter(isTextThread), [scopeThreads]);
  const unfinishedAll = useUnfinishedStore((s) => s.items);
  // Text only, like `threads`: another surface's box can't be continued here.
  const unfinished = useMemo(() => unfinishedAll.filter((u) => u.scopeId === scopeId && u.target.kind === "text"), [unfinishedAll, scopeId]);
  const online = useApiOnline(api);

  const [box, setBox] = useState<Box | null>(null);
  const boxRef = useRef(box);
  boxRef.current = box;
  // Read through a ref: a new callback every render must not change the context value.
  const commentStart = useRef(onCommentStart);
  commentStart.current = onCommentStart;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [commenting, setCommenting] = useState(false);
  const { showResolved } = useScopeList(scopeId);
  useWritingMark(scopeId, box?.kind === "new" ? box.id : null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [frameEl, setFrameEl] = useState<HTMLElement | null>(null);
  const [, setTick] = useState(0);

  const pinMeasurer = useMemo(() => new PinMeasurer(), []);
  useEffect(() => {
    pinMeasurer.attach(rootEl);
    return () => pinMeasurer.detach();
  }, [pinMeasurer, rootEl]);
  const diffCorpus = useRef<DiffCorpus | null>(null);
  const setDiffCorpus = useCallback((c: DiffCorpus | null) => {
    diffCorpus.current = c;
  }, []);

  const fileLines = useMemo(() => (fileText == null ? null : fileText.split("\n")), [fileText]);
  const dScope = diffScope === "local" || diffScope === "branch" ? diffScope : undefined;
  const codeSurface: ReviewSurface = path && isHtmlPath(path) ? "html-source" : "file";

  const describeContext = useCallback(
    (surface: ReviewSurface): DescribeContext | null => {
      if (!rootEl) return null;
      return {
        root: rootEl,
        surface,
        diffScope: dScope,
        baseSha,
        fileLines: fileLines ?? undefined,
        newRows: diffCorpus.current?.newRows,
        oldRows: diffCorpus.current?.oldRows,
      };
    },
    [rootEl, dScope, baseSha, fileLines],
  );

  const describe = useCallback(
    (range: Range): SelectionResult => {
      const node = range.startContainer;
      const el = node instanceof Element ? node : node.parentElement;
      const surface: ReviewSurface | null = el?.closest(".diff-line")
        ? "diff"
        : el?.closest(".workspace-markdown-preview")
          ? "markdown"
          : el?.closest(".workspace-code-line, .workspace-code-viewer")
            ? codeSurface
            : null;
      if (!surface) return { ok: false, reason: "outside" };
      if (surface === "diff" && !dScope) return { ok: false, reason: "unsupported" };
      const ctx = describeContext(surface);
      return ctx ? describeSelection(range, ctx) : { ok: false, reason: "outside" };
    },
    [codeSurface, describeContext, dScope],
  );

  const describeRowEl = useCallback(
    (row: HTMLElement): CommentAnchor | null => {
      if (row.classList.contains("diff-line")) {
        const ctx = dScope ? describeContext("diff") : null;
        return ctx ? describeDiffRow(row, ctx) : null;
      }
      const n = Number(row.getAttribute("data-line"));
      const ctx = describeContext(codeSurface);
      return ctx && Number.isFinite(n) ? describeCodeRow(n, ctx) : null;
    },
    [describeContext, dScope, codeSurface],
  );

  const openBox = useCallback((next: Box | null) => {
    setSaveError(null);
    setBox(next);
  }, []);

  const closeBox = useCallback(
    (restoreFocus: boolean) => {
      const prev = boxRef.current;
      openBox(null);
      if (restoreFocus && prev?.kind === "new") {
        requestAnimationFrame(() => (prev.returnFocus?.isConnected ? prev.returnFocus : rootEl)?.focus?.({ preventScroll: true }));
      }
    },
    [openBox, rootEl],
  );

  const openNew = useCallback(
    (anchor: CommentAnchor, opts?: OpenOpts) => {
      if (!path || !scopeId) return;
      const active = document.activeElement;
      commentStart.current?.();
      openBox({
        kind: "new",
        id: randomId(),
        path,
        target: targetFromAnchor(anchor, path, pathKind),
        text: "",
        anchorEl: opts?.anchorEl ?? null,
        returnFocus: opts?.returnFocus ?? (active instanceof HTMLElement && active !== document.body ? active : null),
      });
    },
    [path, pathKind, scopeId, openBox],
  );

  const select = useCallback(
    (id: string) => {
      const t = useCommentStore.getState().byScope[scopeId ?? ""]?.threads.find((x) => x.id === id);
      if (!t || t.target.kind !== "text") return;
      setSelectedId(id);
      if (t.key !== path) {
        jumpToComment(t);
        return;
      }
      requestAnimationFrame(() => {
        const card = rootEl?.querySelector<HTMLElement>(`[data-comment-card="${cssEscape(id)}"]`);
        if (card) card.scrollIntoView?.({ block: "nearest" });
        else jumpToComment(t);
      });
    },
    [scopeId, path, rootEl],
  );

  // Asked for from outside (the comment list, a composer row, a chat card). Only the view the comment was written
  // in takes it: it shows the card, or else the box (rendered markdown, a line that is gone). The request is
  // cleared once one of them is on screen.
  const wanted = useCommentFocus((s) => s.threadId);
  useEffect(() => {
    if (!wanted || scope?.status !== "ready" || !contentReady || !rootEl || !path) return;
    const t = scope.threads.find((x) => x.id === wanted);
    if (!t || !inMatchingView(t, path, diffScope)) return;
    setSelectedId(wanted);
    if (t.resolvedAt) useCommentsListStore.getState().patch(t.scopeId, { showResolved: true });
    const id = cssEscape(wanted);
    let done = false;
    const finish = (show: () => void) => {
      if (done) return;
      done = true;
      stop();
      show();
      useCommentFocus.getState().focus(null);
    };
    const look = () => {
      const card = rootEl.querySelector<HTMLElement>(`[data-comment-card="${id}"]`);
      if (!card) return;
      finish(() => {
        openBox(null);
        card.scrollIntoView?.({ block: "nearest" });
        // Its edit field may already have the focus.
        if (!card.contains(document.activeElement)) card.querySelector<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });
      });
    };
    const observer = new MutationObserver(look);
    const timer = window.setTimeout(() => {
      const pin = rootEl.querySelector<HTMLElement>(`.workspace-markdown-preview [data-comment-pin="${id}"]`);
      finish(() => openBox({ kind: "thread", id: wanted, anchorEl: pin }));
    }, CARD_WAIT_MS);
    const stop = () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
    observer.observe(rootEl, { childList: true, subtree: true });
    look();
    return () => {
      done = true;
      stop();
    };
  }, [wanted, scope, path, diffScope, contentReady, rootEl, openBox]);

  // A new-comment box belongs to one file; its text stays as "Not finished".
  useEffect(() => {
    const cur = boxRef.current;
    if (cur && !(cur.kind === "new" && cur.path === path)) setBox(null);
  }, [path]);
  useEffect(() => setCommenting(false), [path]);
  // A tab that is not on screen is unmounted: its open box comes back with it.
  useEffect(() => {
    const u = useUnfinishedStore.getState().items.find((x) => leftOpen.has(x.id) && x.scopeId === scopeId && x.key === path);
    if (u) {
      leftOpen.delete(u.id);
      openBox({ kind: "new", id: u.id, path: u.key, target: u.target, text: u.text, anchorEl: null, returnFocus: null });
    }
    return () => {
      const cur = boxRef.current;
      if (cur?.kind === "new" && cur.path === path) leftOpen.add(cur.id);
    };
  }, [scopeId, path, openBox]);

  const openPin = useCallback(
    (id: string, el: HTMLElement) => {
      setSelectedId(id);
      if (el.closest(".workspace-markdown-preview")) openBox({ kind: "thread", id, anchorEl: el });
      else rootEl?.querySelector(`[data-comment-card="${cssEscape(id)}"]`)?.scrollIntoView?.({ block: "nearest" });
    },
    [openBox, rootEl],
  );

  // Rendered markdown pins (delegated): a joined pin opens the next thread on each press.
  useEffect(() => {
    if (!rootEl || !enabled) return;
    const onClick = (e: MouseEvent) => {
      const pin = e.target instanceof Element ? e.target.closest<HTMLElement>(".workspace-markdown-preview [data-comment-pin]") : null;
      if (!pin) return;
      e.preventDefault();
      const ids = pin.closest<HTMLElement>("[data-comment-ids]")?.getAttribute("data-comment-ids")?.split(" ").filter(Boolean) ?? [];
      const cur = boxRef.current;
      const open = cur?.kind === "thread" ? ids.indexOf(cur.id) : -1;
      const id = open >= 0 ? nextInMark(ids, open) : pin.getAttribute("data-comment-pin")!;
      if (cur?.kind === "thread" && cur.id === id) openBox(null);
      else openPin(id, pin);
    };
    rootEl.addEventListener("click", onClick);
    return () => rootEl.removeEventListener("click", onClick);
  }, [rootEl, enabled, openPin, openBox]);

  // "Comment" is on: a click on a row or a markdown block opens a box for it instead of reaching the content.
  useEffect(() => {
    if (!commenting || !rootEl || !enabled) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t || t.closest("[data-comment-pin], .comment-rowstack, button, a, input")) return;
      if (!document.getSelection()?.isCollapsed) return;
      const row = t.closest<HTMLElement>(".diff-line, .workspace-code-line");
      let anchor: CommentAnchor | null = null;
      let el: HTMLElement | null = row;
      if (row) anchor = describeRowEl(row);
      else {
        el = t.closest<HTMLElement>(".workspace-markdown-preview [data-sl]");
        if (el) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const res = describe(range);
          if (res.ok) anchor = res.anchor;
        }
      }
      if (!anchor) return;
      e.preventDefault();
      e.stopPropagation();
      openNew(anchor, { anchorEl: el });
    };
    rootEl.addEventListener("click", onClick, true);
    const off = registerEscapeLayer("comment-box", () => {
      if (boxRef.current) return false;
      setCommenting(false);
      return true;
    }, () => rootEl.closest(".preview-pane"));
    return () => {
      rootEl.removeEventListener("click", onClick, true);
      off();
    };
  }, [commenting, rootEl, enabled, describeRowEl, describe, openNew]);

  // The box follows its row while the content moves.
  useEffect(() => {
    if (!box || !rootEl) return;
    const tick = () => setTick((n) => n + 1);
    rootEl.addEventListener("scroll", tick, { passive: true });
    window.addEventListener("resize", tick);
    return () => {
      rootEl.removeEventListener("scroll", tick);
      window.removeEventListener("resize", tick);
    };
  }, [box, rootEl]);

  useGutterRoving(rootEl, enabled);

  const valueRef = useRef<TextCommentsValue | null>(null);
  useCommentShortcut(enabled, {
    onSelection: () => {
      const v = valueRef.current;
      const sel = document.getSelection();
      if (!v || !sel || sel.rangeCount === 0) return false;
      if (rootEl && !rootEl.contains(sel.anchorNode)) return false;
      const res = v.describe(sel.getRangeAt(0));
      if (!res.ok) return false;
      v.openNew(res.anchor, { anchorEl: res.endEl });
      sel.removeAllRanges();
      return true;
    },
    onPlus: (plus) => {
      const v = valueRef.current;
      // Several surfaces can be mounted, all listening on `document`: only the owner of this `+`.
      if (rootEl && !rootEl.contains(plus)) return false;
      const row = plus.closest<HTMLElement>(".diff-line, .workspace-code-line");
      const anchor = v && row ? v.describeRowEl(row) : null;
      if (!v || !anchor) return false;
      v.openNew(anchor, { returnFocus: plus, anchorEl: row });
      return true;
    },
  });

  // ── Rows ──
  const rows = useMemo(() => {
    if (!path) return [] as RowComment[];
    return rowComments(threads, path).filter((r) => r.state !== "resolved" || showResolved || r.id === selectedId);
  }, [threads, path, showResolved, selectedId]);
  const views = useMemo(
    () => ({
      diff: buildSurfaceComments(rows, "diff", dScope),
      file: buildSurfaceComments(rows, "file"),
      "html-source": buildSurfaceComments(rows, "html-source"),
      markdown: buildSurfaceComments(rows, "markdown"),
    }),
    [rows, dScope],
  );

  const newTarget = box?.kind === "new" && box.path === path && box.target.kind === "text" ? box.target : null;
  const draft = useMemo<RowComment | null>(() => {
    if (!newTarget) return null;
    return {
      id: DRAFT_ID,
      pin: 0,
      state: "open",
      surface: newTarget.surface as ReviewSurface,
      diffScope: newTarget.diff?.scope,
      side: newTarget.diff?.side,
      lineStart: newTarget.lines?.start,
      lineEnd: newTarget.lines?.end,
      quote: newTarget.quote,
      prefix: newTarget.prefix,
      suffix: newTarget.suffix,
      occurrence: newTarget.occurrence,
      anchor: "anchored",
      text: "",
    };
  }, [newTarget]);
  const pinnedSpan = draft ?? rows.find((r) => r.id === selectedId) ?? null;

  const total = threads.length;
  const pinLabel = useCallback(
    (c: RowComment) => {
      const text = c.text.length > 80 ? `${c.text.slice(0, 80)}…` : c.text;
      return `Comment ${c.pin} of ${total}: ${text}${c.anchor === "outdated" ? ", outdated" : ""}`;
    },
    [total],
  );

  // ── Cards and list ──
  const actions = useMemo(() => threadActions(api, (m) => showToast(m)), [api]);
  const agentOf = useAgentOf();
  const pictureUrl = useCallback((id: string) => api.commentPictureUrl(scopeId ?? "", scopeKind, id), [api, scopeId, scopeKind]);

  const keep = useUnfinishedStore((s) => s.keep);
  const discard = useUnfinishedStore((s) => s.remove);
  const toResume = useCommentFocus((s) => s.unfinishedId);
  useEffect(() => {
    // Read again: another preview of the same file may have taken it in this commit.
    if (!toResume || useCommentFocus.getState().unfinishedId !== toResume) return;
    const u = useUnfinishedStore.getState().items.find((x: Unfinished) => x.id === toResume);
    // Only the view it was written in, like a thread; rendered report text is its frame's.
    if (!u || u.scopeId !== scopeId || u.key !== path || !inMatchingView(u, path, diffScope)) return;
    useCommentFocus.getState().resumeUnfinished(null);
    commentStart.current?.();
    openBox({ kind: "new", id: u.id, path: u.key, target: u.target, text: u.text, anchorEl: null, returnFocus: null });
  }, [toResume, scopeId, path, diffScope, openBox]);

  const add = useCallback(
    (text: string) => {
      const cur = boxRef.current;
      if (cur?.kind !== "new" || !scopeId || saving) return;
      setSaving(true);
      setSaveError(null);
      createComment(api, { scopeKind, scopeId }, { id: cur.id, target: cur.target, text })
        .then(() => {
          // Text typed since Add stays unfinished, its box open: adding again writes the same thread's draft.
          const now = useUnfinishedStore.getState().items.find((u) => u.id === cur.id)?.text.trim();
          if (now && now !== text) return;
          discard(cur.id);
          if (boxRef.current?.kind === "new" && boxRef.current.id === cur.id) closeBox(true);
        })
        .catch((e: unknown) => setSaveError(commentErrorText(e)))
        .finally(() => setSaving(false));
    },
    [api, scopeId, scopeKind, saving, discard, closeBox],
  );

  // Rows are memoised on the context value: keep its identity until something it reads changes.
  const value = useMemo<TextCommentsValue | null>(
    () =>
      scoped
        ? {
        enabled,
        scopeKind,
        scopeId: scopeId!,
        path: path!,
        pathKind,
        diffScope: dScope,
        rootEl,
        forSurface: (s) => views[s],
        openNew,
        describe,
        describeRowEl,
        describeContext,
        setDiffCorpus,
        pinLabel,
        pinMeasurer,
        draft,
        pinnedSpan,
        activeId: selectedId,
        openPin,
        threads,
        actions,
        agentOf,
        pictureUrl,
        select,
        commenting,
        setCommenting,
        unfinished,
        setFrameEl,
        api,
      }
        : null,
    [enabled, scoped, scopeKind, scopeId, path, pathKind, dScope, rootEl, views, openNew, describe, describeRowEl, describeContext, setDiffCorpus, pinLabel, pinMeasurer, draft, pinnedSpan, selectedId, openPin, threads, actions, agentOf, pictureUrl, select, commenting, unfinished, api],
  );
  valueRef.current = value;

  const linkCss = useMemo(() => linkRules(rows.map((c) => c.id)), [rows]);

  const openThread = box?.kind === "thread" ? threads.find((t) => t.id === box.id) : undefined;
  const anchor = box?.anchorEl?.isConnected ? box.anchorEl.getBoundingClientRect() : null;

  return (
    <TextCommentsContext.Provider value={value}>
      {children}
      {linkCss ? <style data-comment-link-rules="">{linkCss}</style> : null}
      {value ? <SelectionPopover surface={value} rootEl={rootEl} /> : null}
      {frameEl && box?.kind === "new"
        ? createPortal(
            <CommentBox
              key={box.id}
              mode="write"
              anchor={anchor}
              number={threads.find((t) => t.id === box.id)?.number ?? scope?.nextNumber ?? 1}
              label={describeTarget(box.target)}
              initialText={box.text}
              busy={saving}
              offline={!online}
              warning={saveError ?? undefined}
              onTextChange={(text) => {
                box.text = text;
                keep({ id: box.id, scopeId: scopeId!, key: box.path, target: box.target, text });
              }}
              onSubmit={add}
              onCancel={() => {
                discard(box.id);
                closeBox(true);
              }}
            />,
            frameEl,
          )
        : null}
      {frameEl && openThread && box?.kind === "thread"
        ? createPortal(
            <CommentBox
              key={openThread.id}
              mode="thread"
              anchor={anchor}
              thread={openThread}
              actions={actions}
              agentOf={agentOf}
              pictureUrl={pictureUrl}
              onClose={() => openBox(null)}
            />,
            frameEl,
          )
        : null}
    </TextCommentsContext.Provider>
  );
}
