import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { ChevronDown, File, Globe, Package, Smartphone, Film } from "lucide-react";
import type { ApiInstance } from "@/api";
import type { CommentThread } from "@/api/types";
import { useIsMobile } from "@/hooks/useIsMobile";
import { showToast } from "@/lib/toast";
import { useCommentFocus } from "../data/commentFocus";
import { useScopeThreads } from "../data/commentSelectors";
import { threadActions, type CommentScope } from "../data/threadActions";
import { useUnfinishedStore } from "../data/unfinished";
import { listState, useCommentsListStore, useScopeList } from "../data/useCommentsListStore";
import { useCommentStore } from "../data/useCommentStore";
import type { CommentTicks } from "../surface/useCommentSend";
import { useAgentOf } from "../text/useAgentOf";
import { CommentListRow, UnfinishedRow } from "./CommentListRow";
import { buildGroups, flatten, type CommentGroup, type GroupIcon, type ListItem } from "./model";
import { openRow, openUnfinished } from "./openRow";
import { deleteDraftWithUndo } from "./rowActions";
import { useSendPhases } from "./useSendPhases";

/** Above this many headings and rows only the visible ones are rendered. */
const VIRTUAL_FROM = 60;
const HEADING_H = 29;
const ROW_H = 76;

/** The last `groupRequest` acted on: a remount must not replay an old one. */
let handledRequest = 0;

const ICON: Record<Exclude<GroupIcon, "unfinished">, typeof File> = {
  file: File,
  artifact: Package,
  page: Globe,
  video: Film,
  device: Smartphone,
};

/** A long name is cut in the middle: the head is ellipsized, the last 10 characters always show. */
function GroupName({ name }: { name: string }) {
  if (name.length <= 16) return <span className="cmp-g__name">{name}</span>;
  return (
    <span className="cmp-g__name">
      <span className="cmp-g__head">{name.slice(0, -10)}</span>
      <span className="cmp-g__tail">{name.slice(-10)}</span>
    </span>
  );
}

function Heading(p: { group: CommentGroup; folded: boolean; current: boolean; onToggle(): void }) {
  const { group } = p;
  const Icon = group.icon === "unfinished" ? null : ICON[group.icon];
  const count = group.threads.length + group.unfinished.length;
  return (
    <button
      type="button"
      className="cmp-g"
      data-nav={`h:${group.key}`}
      data-group={group.key}
      tabIndex={p.current ? 0 : -1}
      aria-expanded={!p.folded}
      title={group.folder ? `${group.folder}/${group.name}` : group.name}
      onClick={p.onToggle}
    >
      {Icon ? <Icon size={13} aria-hidden="true" className="cmp-g__icon" /> : null}
      <GroupName name={group.name} />
      <span className="cmp-g__folder" dir="rtl">
        <bdi>{group.folder}</bdi>
      </span>
      {count > 1 || p.folded ? <span className="cmp-g__count">{count}</span> : null}
      <ChevronDown size={12} aria-hidden="true" className={`cmp-g__chev${p.folded ? " cmp-g__chev--folded" : ""}`} />
    </button>
  );
}

export interface CommentsListBodyProps {
  api: ApiInstance;
  scope: CommentScope;
  ticks: CommentTicks;
  offline: boolean;
  /** Set by the footer after a send: the row to focus. */
  focusRequest: { id: string; seq: number } | null;
  onFocusRequestDone(): void;
  /** Filled with the thread ids in list order. */
  orderRef: RefObject<string[]>;
  /** No row is left to focus. */
  onFocusBar(): void;
}

export function CommentsListBody(p: CommentsListBodyProps) {
  const { api, scope, ticks, offline } = p;
  const { scopeId } = scope;
  const isMobile = useIsMobile();
  const threads = useScopeThreads(scopeId);
  const allUnfinished = useUnfinishedStore((s) => s.items);
  const list = useScopeList(scopeId);
  const deliveries = useCommentStore((s) => s.byScope[scopeId]?.deliveries);
  const agentOf = useAgentOf();
  const { phases, probes } = useSendPhases(api, threads, deliveries);
  const pictureUrl = useCallback((id: string) => api.commentPictureUrl(scopeId, scope.scopeKind, id), [api, scopeId, scope.scopeKind]);
  const actions = useMemo(() => threadActions(api, (m) => showToast(m)), [api]);

  const unfinished = useMemo(
    () => allUnfinished.filter((u) => u.scopeId === scopeId && u.id !== list.writingId),
    [allUnfinished, scopeId, list.writingId],
  );

  // A row resolved while the pointer or focus is in the list stays until both leave.
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const shownRef = useRef<ReadonlySet<string>>(new Set());
  const inside = hover || focused;
  const visible = threads.filter((t) => !t.resolvedAt || list.showResolved || (inside && shownRef.current.has(t.id)));
  const groups = buildGroups(visible, unfinished);
  const items = flatten(groups, list.folds);
  useEffect(() => {
    shownRef.current = new Set(visible.map((t) => t.id));
  });
  p.orderRef.current = items.flatMap((i) => (i.type === "row" ? [i.thread.id] : []));

  const [currentId, setCurrentId] = useState<string | null>(null);
  const current = items.some((i) => i.id === currentId) ? currentId : (items.find((i) => i.type !== "heading")?.id ?? items[0]?.id ?? null);
  const indexOf = (id: string | null) => items.findIndex((i) => i.id === id);

  const scroller = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(listState(scopeId).scrollTop);
  const virtual = items.length > VIRTUAL_FROM;
  const stickyRef = useRef(0);
  const virtualizer = useVirtualizer({
    count: virtual ? items.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => (items[i]?.type === "heading" ? HEADING_H : ROW_H),
    getItemKey: (i) => items[i]!.id,
    overscan: 8,
    initialOffset: scrollTop.current,
    // Without them the saved offset lands on estimated heights, and measuring the rows above it moves the list.
    initialMeasurementsCache: listState(scopeId).measured,
    rangeExtractor: (range: Range) => {
      let sticky = 0;
      for (let i = range.startIndex; i >= 0; i--) {
        if (items[i]?.type === "heading") {
          sticky = i;
          break;
        }
      }
      stickyRef.current = sticky;
      // The focused row and the one focus returns to stay mounted.
      const pinned = [sticky, indexOf(current), indexOf(list.returnRow)].filter((i) => i >= 0);
      return [...new Set([...pinned, ...defaultRangeExtractor(range)])].sort((a, b) => a - b);
    },
  });

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scrollTop.current;
    return () =>
      useCommentsListStore.getState().patch(scopeId, { scrollTop: scrollTop.current, measured: virtualizer.takeSnapshot() });
  }, [scopeId, virtualizer]);

  // Focus moves asked for before the target is rendered (virtual rows, a row that just appeared).
  const pendingFocus = useRef<string | null>(null);
  const focusNav = () => {
    const id = pendingFocus.current;
    if (!id) return;
    const el = [...(scroller.current?.querySelectorAll<HTMLElement>("[data-nav]") ?? [])].find((e) => e.dataset.nav === id);
    if (!el) return;
    pendingFocus.current = null;
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: "nearest" });
  };
  const moveTo = (id: string) => {
    setCurrentId(id);
    pendingFocus.current = id;
    const i = indexOf(id);
    if (virtual && i >= 0) virtualizer.scrollToIndex(i);
  };

  // After a Delete: the next row, else the previous one, else the bar.
  const removing = useRef<{ id: string; next: string | null } | null>(null);
  const focusAfterRemoving = (id: string) => {
    const rows = items.filter((i) => i.type !== "heading");
    const at = rows.findIndex((i) => i.id === id);
    removing.current = { id, next: rows[at + 1]?.id ?? rows[at - 1]?.id ?? null };
  };
  useEffect(() => {
    const gone = removing.current;
    if (gone && !items.some((i) => i.id === gone.id)) {
      removing.current = null;
      if (gone.next && items.some((i) => i.id === gone.next)) moveTo(gone.next);
      else p.onFocusBar();
    }
    focusNav();
  });

  const { focusRequest } = p;
  useEffect(() => {
    if (!focusRequest) return;
    moveTo(focusRequest.id);
    // Once: a list opened again must not jump back and take the focus.
    p.onFocusRequestDone();
  }, [focusRequest?.seq]);

  // The tab's count button: scroll to its group and focus the heading.
  const request = list.groupRequest;
  useEffect(() => {
    if (!request || request.seq <= handledRequest) return;
    const i = indexOf(`h:${request.groupKey}`);
    if (i < 0) return;
    handledRequest = request.seq;
    setCurrentId(items[i]!.id);
    pendingFocus.current = items[i]!.id;
    if (virtual) virtualizer.scrollToIndex(i, { align: "start" });
    else {
      const el = [...(scroller.current?.querySelectorAll<HTMLElement>("[data-group]") ?? [])].find((e) => e.dataset.group === request.groupKey);
      el?.parentElement?.scrollIntoView?.({ block: "start" });
    }
    focusNav();
  });

  // Said politely after a tick.
  const [announce, setAnnounce] = useState("");
  const ticked = useRef(false);
  const tickCount = ticks.tickedIds.length;
  const total = tickCount + ticks.untickedCount;
  useEffect(() => {
    if (!ticked.current) return;
    ticked.current = false;
    setAnnounce(`${tickCount} of ${total} attached`);
  }, [tickCount, total]);
  const toggle = (id: string) => {
    if (offline || !ticks.canToggle) return;
    ticked.current = true;
    ticks.toggle(id);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const el = e.target as HTMLElement;
    const id = el.closest<HTMLElement>("[data-row-id]")?.dataset.rowId ?? el.closest<HTMLElement>("[data-nav]")?.dataset.nav;
    if (!id) return;
    if (e.key === " " && el.classList.contains("cmp-open")) {
      e.preventDefault();
      if (threads.some((t) => t.id === id && t.messages.some((m) => m.state === "draft") && t.target.kind !== "unknown")) toggle(id);
      return;
    }
    const at = indexOf(id);
    const to =
      e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (to == null || at < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const next = items[Math.min(Math.max(to, 0), items.length - 1)];
    if (next) moveTo(next.id);
  };

  const edit = (t: CommentThread) => {
    useCommentFocus.getState().requestEdit(t.id);
    openRow(t, { isMobile });
  };
  const heading = (item: Extract<ListItem, { type: "heading" }>) => (
    <Heading
      group={item.group}
      folded={item.folded}
      current={item.id === current}
      onToggle={() => useCommentsListStore.getState().toggleFold(scopeId, item.group.key)}
    />
  );
  const row = (item: ListItem): ReactNode => {
    if (item.type === "unfinished") {
      return (
        <UnfinishedRow
          key={item.id}
          item={item.item}
          current={item.id === current}
          onOpen={() => openUnfinished(item.item, { isMobile })}
          onDelete={() => {
            focusAfterRemoving(item.id);
            useUnfinishedStore.getState().remove(item.id);
          }}
        />
      );
    }
    if (item.type !== "row") return null;
    const t = item.thread;
    const draft = t.messages.find((m) => m.state === "draft");
    const sendId = t.messages.find((m) => m.state === "sending")?.sendId;
    return (
      <CommentListRow
        key={item.id}
        thread={t}
        current={item.id === current}
        ticked={!!draft && ticks.isTicked(t.id)}
        showTick={ticks.supported}
        canTick={ticks.canToggle}
        terminal={ticks.mode === "terminal"}
        offline={offline}
        phase={sendId ? phases.get(sendId) : undefined}
        agentOf={agentOf}
        pictureUrl={pictureUrl}
        onOpen={() => openRow(t, { isMobile })}
        onToggle={() => toggle(t.id)}
        onEdit={() => edit(t)}
        onDelete={() => {
          if (t.messages.length === 1) focusAfterRemoving(t.id);
          void deleteDraftWithUndo(api, scope, t);
        }}
        onResolve={() => actions.resolve(t.id)}
        onReopen={() => actions.reopen(t.id)}
      />
    );
  };
  const li = (item: ListItem) =>
    item.type === "heading" ? (
      <li key={item.id} className="cmp-gli">
        {heading(item)}
      </li>
    ) : (
      row(item)
    );

  return (
    <div
      className="cmp-scroll"
      ref={scroller}
      onScroll={(e) => {
        scrollTop.current = e.currentTarget.scrollTop;
      }}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={(e) => {
        setFocused(true);
        const id = (e.target as HTMLElement).closest<HTMLElement>("[data-row-id]")?.dataset.rowId;
        const nav = id ?? (e.target as HTMLElement).dataset.nav;
        if (nav) setCurrentId(nav);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        // Space ticks: don't let it also press the row's button.
        if (e.key === " " && (e.target as HTMLElement).classList.contains("cmp-open")) e.preventDefault();
      }}
    >
      {probes}
      <span className="cmp-sr" role="status" aria-live="polite">
        {announce}
      </span>
      {!items.length ? (
        <div className="cmp-empty">
          <b>{threads.length ? "All resolved" : "No comments yet"}</b>
          Press Comment, then point at something.
        </div>
      ) : virtual ? (
        <ul className="cmp-list cmp-list--virtual" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((v) => {
            const item = items[v.index]!;
            const sticky = item.type === "heading" && v.index === stickyRef.current;
            return (
              <li
                key={v.key}
                data-index={v.index}
                ref={virtualizer.measureElement}
                className={`cmp-vi${sticky ? " cmp-vi--sticky" : ""}`}
                style={sticky ? undefined : { transform: `translateY(${v.start}px)` }}
              >
                {item.type === "heading" ? heading(item) : <ul className="cmp-list">{row(item)}</ul>}
              </li>
            );
          })}
        </ul>
      ) : (
        <ul className="cmp-list">{items.map(li)}</ul>
      )}
    </div>
  );
}
