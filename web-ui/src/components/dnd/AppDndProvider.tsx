/**
 * The app's one drag-and-drop context. It owns the sensor, hit testing, the drag overlay and the dispatch; what a drop
 * MEANS is registered by its owner through `registerDropHandler` (`types.ts`).
 *
 * A draggable passes `data: { source }`, a drop target `data: { drop }`, a sortable row both: use `dndData`. Sidebar
 * rows move inline (`inlineMove`) and siblings shift via `sidebarSortingStrategy`; `data-drop` marks nesting, spaces
 * and cross-list drops.
 *
 * Mounted once around `<Layout>` on every route, so it never changes the depth of the live panes. A `DndContext`
 * nested inside (the tab strip and the sidebar lists, until they move over) works on its own.
 */
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  type Modifier,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragStartEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { useDragClickGuard } from "@/hooks/useDragClickGuard";
import { armGlide } from "@/lib/paneGlide";
import { AgentChip } from "./AgentChip";
import { draggedAgentId } from "./draggedAgent";
import { findDropHandler, type DragSource, type DropModifiers, type DropTarget } from "./types";

/** dnd-kit `data` of everything in this context. */
export interface AppDndData {
  source?: DragSource;
  /** Position inside the target is worked out here: `zone` of a row, `side` of a pane and the half of a strip tab. */
  drop?: DropTarget;
  /** What follows the pointer, above the drop label. A tab drag has neither. */
  preview?: () => ReactNode;
  /** When true, the dragged element moves itself (e.g. via `useSortable`) without a `DragOverlay`. */
  inlineMove?: boolean;
  /** Name of the dragged row for the floating chip when outside its own list. */
  dragLabel?: string;
}

/** Typed `data` for `useDraggable`, `useDroppable` and `useSortable`. */
export const dndData = (data: AppDndData): Record<string, unknown> => ({ ...data });

export interface DragState {
  source: DragSource | null;
  target: DropTarget | null;
  /** dnd-kit id of the droppable under the pointer. */
  overId: UniqueIdentifier | null;
  /** From the matching handler; for a refused drop it says why. */
  label: string | null;
  allowed: boolean;
  /** True when the dragged row itself moves inline (no `DragOverlay`). */
  inlineMove: boolean;
  /** Pointer delta from drag start (includes scroll); used to move the dragged row inline. */
  delta: Point | null;
  /** Name of the dragged row for the floating chip when outside its own list. */
  dragLabel: string | null;
  /** True when active and over belong to the same SortableContext. */
  sameList: boolean;
}

const IDLE: DragState = {
  source: null,
  target: null,
  overId: null,
  label: null,
  allowed: false,
  inlineMove: false,
  delta: null,
  dragLabel: null,
  sameList: false,
};

/** Outside React state on purpose: only the indicator and the label re-render while the pointer moves. */
const dragStore = createStore<DragState>()(() => IDLE);

export function getReorderZone(): "before" | "after" | null {
  const s = dragStore.getState();
  return s.allowed && s.target?.kind === "row" && s.target.zone !== "inside" ? s.target.zone : null;
}

/** The row is being reordered in its own list: it moves itself, so nothing follows the pointer for it. */
export const isOwnReorder = (s: DragState): boolean =>
  s.sameList && s.allowed && s.target?.kind === "row" && s.target.zone !== "inside";

export function useDragState<T>(selector: (s: DragState) => T): T {
  return useStore(dragStore, selector);
}

/** Where a drop on droppable `id` would land now, or null. Changes only when this droppable's own answer does. */
export function useDropZone(id: UniqueIdentifier): string | null {
  return useDragState((s) => (s.overId === id && s.allowed && s.target ? zoneName(s.target) : null));
}

function zoneName(t: DropTarget): string {
  if (t.kind === "row") return t.zone;
  if (t.kind === "pane") return t.side;
  if (t.kind === "strip") return String(t.index);
  return t.kind;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}
interface Point {
  x: number;
  y: number;
}

/** Outer share of a row that means before / after; the middle nests. */
const ROW_EDGE = 0.28;
/** Outer share of a pane that splits it; the middle moves the tab in. */
const PANE_EDGE = 0.25;
/** How far (px) past the first or last row of a list a drop still counts as inside the list. */
const LIST_SLACK_PX = 6;

const contains = (r: Rect, p: Point) =>
  p.x >= r.left && p.x <= r.left + r.width && p.y >= r.top && p.y <= r.top + r.height;

const NO_MODS: DropModifiers = { shift: false, alt: false };

/** `target` with the position the pointer is at. For a row or a pane: a zone some handler allows, when there is one. */
export function targetAt(source: DragSource, target: DropTarget, rect: Rect, p: Point, mods = NO_MODS, touch = false): DropTarget {
  if (target.kind === "pane") {
    const x = (p.x - rect.left) / (rect.width || 1);
    const y = (p.y - rect.top) / (rect.height || 1);
    const edges = [
      { side: "left", d: x },
      { side: "right", d: 1 - x },
      { side: "top", d: y },
      { side: "bottom", d: 1 - y },
    ] as const;
    const nearest = edges.reduce((a, b) => (b.d < a.d ? b : a));
    const center: DropTarget = { ...target, side: "center" };
    if (nearest.d >= PANE_EDGE) return center;
    // For an agent, an edge that refuses (no room to split) means the middle, when that takes it. Anything else
    // (a file, a terminal, a device) keeps the edge: joining instead would rearrange the layout.
    const agent = source.kind === "session" || (source.kind === "tab" && source.tab.kind === "agent");
    const edge: DropTarget = { ...target, side: nearest.side };
    const can = (t: DropTarget) => findDropHandler(source, t)?.canDrop(source, t, mods) ?? false;
    return agent && !can(edge) && can(center) ? center : edge;
  }
  if (target.kind === "strip" && !target.bar) {
    return p.x > rect.left + rect.width / 2 ? { ...target, index: target.index + 1 } : target;
  }
  if (target.kind !== "row") return target;

  const y = (p.y - rect.top) / (rect.height || 1);
  const beside: "before" | "after" = y < 0.5 ? "before" : "after";
  const wanted: "before" | "after" | "inside" = y < ROW_EDGE ? "before" : y > 1 - ROW_EDGE ? "after" : "inside";
  const can = (zone: "before" | "after" | "inside") => {
    const t: DropTarget = { ...target, zone };
    return !(touch && zone === "inside") && (findDropHandler(source, t)?.canDrop(source, t, mods) ?? false);
  };
  const order: ("before" | "after" | "inside")[] = [wanted, beside];
  const zone = order.find(can) ?? (touch ? beside : wanted);
  return { ...target, zone };
}

/** Lower comes first when plain targets overlap. */
const PRIORITY: Record<DropTarget["kind"], number> = { space: 0, "new-space": 0, strip: 1, pane: 2, row: 3, "main-area": 4 };

interface Candidate {
  id: UniqueIdentifier;
  drop: DropTarget;
  rect: Rect;
}

/**
 * The droppable the pointer means: a plain target it is over, else the row it is over, else the nearest row of a list
 * it is inside (gaps between rows). Outside every list there is no target, so a drag that wanders off changes nothing.
 */
export function pickTarget(source: DragSource, candidates: Candidate[], p: Point): Candidate | null {
  const usable = candidates.filter((c) => {
    if (c.drop.kind === "strip" && c.drop.bar) return findDropHandler(source, c.drop)?.canDrop(source, c.drop, NO_MODS) ?? false;
    if (c.drop.kind !== "row") return findDropHandler(source, c.drop) !== null;
    const row = c.drop;
    return (["before", "inside", "after"] as const).some((zone) => findDropHandler(source, { ...row, zone }));
  });
  const rank = (c: Candidate) =>
    c.drop.kind === "row" && source.list && c.drop.row.list === source.list ? -1 : PRIORITY[c.drop.kind];
  const hit = usable
    .filter((c) => contains(c.rect, p))
    .sort((a, b) => rank(a) - rank(b) || a.rect.width * a.rect.height - b.rect.width * b.rect.height)[0];
  if (hit && hit.drop.kind !== "main-area") return hit;

  const lists = new Map<string, Candidate[]>();
  for (const c of usable) {
    if (c.drop.kind !== "row") continue;
    const list = c.drop.row.list ?? "";
    lists.set(list, [...(lists.get(list) ?? []), c]);
  }
  let best: Candidate | null = null;
  let bestDistance = Infinity;
  for (const rows of lists.values()) {
    const inside =
      p.x >= Math.min(...rows.map((r) => r.rect.left)) &&
      p.x <= Math.max(...rows.map((r) => r.rect.left + r.rect.width)) &&
      p.y >= Math.min(...rows.map((r) => r.rect.top)) - LIST_SLACK_PX &&
      p.y <= Math.max(...rows.map((r) => r.rect.top + r.rect.height)) + LIST_SLACK_PX;
    if (!inside) continue;
    for (const r of rows) {
      const d = Math.abs(p.y - (r.rect.top + r.rect.height / 2));
      if (d < bestDistance) [best, bestDistance] = [r, d];
    }
  }
  return best ?? hit ?? null;
}

const dataOf = (x: { data: { current?: unknown } } | null | undefined): AppDndData =>
  (x?.data.current as AppDndData | undefined) ?? {};

function getScrollAncestors(node: Element | null): Element[] {
  const list: Element[] = [];
  let cur = node?.parentElement ?? null;
  while (cur) {
    const { overflow, overflowX, overflowY } = getComputedStyle(cur);
    if (/(auto|scroll|overlay)/.test(overflow + overflowX + overflowY)) {
      list.push(cur);
    }
    cur = cur.parentElement;
  }
  if (document.scrollingElement && !list.includes(document.scrollingElement)) {
    list.push(document.scrollingElement);
  }
  return list;
}

/** The overlay is anchored to the dragged element; a wide row would leave its label far left of the pointer. */
const toPointer: Modifier = ({ transform, activatorEvent, activeNodeRect }) => {
  const at = activatorEvent as Partial<PointerEvent> | null;
  if (!activatorEvent || at?.clientX == null || at.clientY == null) return transform;
  // dnd-kit places the overlay from the element's first measurement, so the offset is taken from that one too.
  let start = grabbedAt.get(activatorEvent);
  if (!start) {
    if (!activeNodeRect) return transform;
    start = { x: at.clientX - activeNodeRect.left + POINTER_GAP, y: at.clientY - activeNodeRect.top + POINTER_GAP };
    grabbedAt.set(activatorEvent, start);
  }
  return { ...transform, x: transform.x + start.x, y: transform.y + start.y };
};
const grabbedAt = new WeakMap<Event, Point>();
const OVERLAY_MODIFIERS = [toPointer];
const POINTER_GAP = 14;

export function AppDndProvider({ children }: { children: ReactNode }) {
  const markDrag = useDragClickGuard();
  // A small distance, so a plain click on a row or tab stays a click.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const hitRef = useRef<{ target: Candidate; point: Point } | null>(null);
  const pointerRef = useRef<Point | null>(null);
  const startPointerRef = useRef<Point | null>(null);
  const scrollRef = useRef<{ el: Element; left: number; top: number }[]>([]);
  const sameListRef = useRef(false);
  const previewRef = useRef<AppDndData["preview"]>(undefined);
  const touchRef = useRef(false);
  const modsRef = useRef<DropModifiers>(NO_MODS);
  const [pointer, setPointer] = useState<Point | null>(null);

  const collisionDetection = useCallback<CollisionDetection>((args) => {
    hitRef.current = null;
    sameListRef.current = false;
    const { source } = dataOf(args.active);
    const point = args.pointerCoordinates;
    if (point) pointerRef.current = point;
    if (!source || !point) return [];
    const candidates = args.droppableContainers.flatMap((c): Candidate[] => {
      const { drop } = dataOf(c);
      const rect = args.droppableRects.get(c.id);
      if (!drop || !rect || c.id === args.active.id) return [];
      // Phones: menus cover adding to a space.
      if (touchRef.current && (drop.kind === "space" || drop.kind === "new-space")) return [];
      return [{ id: c.id, drop, rect }];
    });
    const target = pickTarget(source, candidates, point);
    if (!target) return [];
    const activeContainer = (args.active.data.current as { sortable?: { containerId?: string } } | undefined)?.sortable?.containerId;
    const overContainer = (
      args.droppableContainers.find((c) => c.id === target.id)?.data.current as { sortable?: { containerId?: string } } | undefined
    )?.sortable?.containerId;
    sameListRef.current = !!(activeContainer && overContainer && activeContainer === overContainer);
    hitRef.current = { target, point };
    return [{ id: target.id }];
  }, []);

  /** Publish what the last hit test found. Skips the write when nothing visible changed. */
  const refresh = useCallback(() => {
    const prev = dragStore.getState();
    const { source } = prev;
    if (!source) return;
    const hit = hitRef.current;
    if (!hit) {
      if (prev.target || prev.sameList) {
        dragStore.setState({ ...IDLE, source, inlineMove: prev.inlineMove, delta: prev.delta, dragLabel: prev.dragLabel });
      }
      return;
    }
    const mods = modsRef.current;
    const target = targetAt(source, hit.target.drop, hit.target.rect, hit.point, mods, touchRef.current);
    const handler = findDropHandler(source, target);
    const label = handler?.label(source, target, mods) ?? null;
    const allowed = handler?.canDrop(source, target, mods) ?? false;
    const sameList = sameListRef.current;
    const same =
      prev.target &&
      prev.overId === hit.target.id &&
      prev.label === label &&
      prev.allowed === allowed &&
      prev.sameList === sameList &&
      zoneName(prev.target) === zoneName(target);
    if (!same) {
      dragStore.setState({
        source,
        target,
        overId: hit.target.id,
        label,
        allowed,
        inlineMove: prev.inlineMove,
        delta: prev.delta,
        dragLabel: prev.dragLabel,
        sameList,
      });
    }
  }, []);

  const updateDelta = useCallback((fallbackDelta?: Point) => {
    if (!dragStore.getState().source) return;
    const sp = startPointerRef.current;
    const p = pointerRef.current;
    if (sp && p) {
      let dx = p.x - sp.x;
      let dy = p.y - sp.y;
      for (const s of scrollRef.current) {
        dx += s.el.scrollLeft - s.left;
        dy += s.el.scrollTop - s.top;
      }
      dragStore.setState({ delta: { x: dx, y: dy } });
    } else if (fallbackDelta) {
      dragStore.setState({ delta: fallbackDelta });
    }
  }, []);

  // Modifier keys change the label and the meaning without the pointer moving.
  // Track pointermove and scroll directly so inline row offsets never drift on dnd-kit re-measure.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!dragStore.getState().source) return;
      modsRef.current = { shift: e.shiftKey, alt: e.altKey };
      refresh();
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!dragStore.getState().source) return;
      const p = { x: e.clientX, y: e.clientY };
      pointerRef.current = p;
      setPointer(p);
      updateDelta();
    };
    const onScroll = () => {
      if (!dragStore.getState().source) return;
      updateDelta();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("scroll", onScroll, true);
      dragStore.setState(IDLE);
    };
  }, [refresh, updateDelta]);

  const onDragStart = useCallback(
    (e: DragStartEvent) => {
      markDrag();
      const { source, preview, inlineMove, dragLabel } = dataOf(e.active);
      const start = e.activatorEvent as Partial<PointerEvent>;
      touchRef.current = start.pointerType === "touch";
      modsRef.current = { shift: !!start.shiftKey, alt: !!start.altKey };
      previewRef.current = preview;
      const startPt = start.clientX != null && start.clientY != null ? { x: start.clientX, y: start.clientY } : null;
      startPointerRef.current = startPt;
      pointerRef.current = startPt;
      const targetEl = e.activatorEvent.target instanceof Element ? e.activatorEvent.target : null;
      scrollRef.current = getScrollAncestors(targetEl).map((el) => ({
        el,
        left: el.scrollLeft,
        top: el.scrollTop,
      }));
      setPointer(startPt);
      dragStore.setState({ ...IDLE, source: source ?? null, inlineMove: !!inlineMove && !preview, dragLabel: dragLabel ?? null });
    },
    [markDrag],
  );

  const onDragMove = useCallback(
    (e: { activatorEvent: Event; delta: { x: number; y: number } }) => {
      updateDelta(e.delta);
      const p = pointerRef.current;
      if (p) {
        setPointer(p);
      } else {
        const start = e.activatorEvent as Partial<PointerEvent>;
        if (start.clientX != null && start.clientY != null) {
          setPointer({ x: start.clientX + e.delta.x, y: start.clientY + e.delta.y });
        }
      }
      refresh();
    },
    [refresh, updateDelta],
  );

  const finish = useCallback(
    (drop: boolean) => {
      markDrag();
      if (drop) refresh();
      const { source, target, allowed } = dragStore.getState();
      hitRef.current = null;
      pointerRef.current = null;
      startPointerRef.current = null;
      scrollRef.current = [];
      sameListRef.current = false;
      previewRef.current = undefined;
      setPointer(null);
      dragStore.setState(IDLE);
      if (drop && source && target) {
        const handler = findDropHandler(source, target);
        if (allowed) {
          if (target.kind === "pane" || target.kind === "strip") armGlide();
          handler?.onDrop(source, target, modsRef.current);
        } else handler?.onRefusedDrop?.(source, target, modsRef.current);
      }
    },
    [markDrag, refresh],
  );
  const onDragEnd = useCallback(() => finish(true), [finish]);
  const onDragCancel = useCallback(() => finish(false), [finish]);

  // Outside the app shell: the live region dnd-kit adds would otherwise be one more child of the route's flex box.
  const accessibility = useMemo(() => ({ container: document.body }), []);

  const inlineMove = useDragState((s) => s.inlineMove);
  const activeSource = useDragState((s) => s.source);
  // An agent has its own chip, whatever it was picked up by.
  const agentId = draggedAgentId(activeSource);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      accessibility={accessibility}
      onDragStart={onDragStart}
      onDragMove={onDragMove}
      onDragOver={refresh}
      onDragEnd={onDragEnd}
      onDragCancel={onDragCancel}
    >
      {children}
      {/* A dragged tab gets no label at the pointer: its spot and the drop target are marked instead. */}
      {activeSource && !agentId && !inlineMove && activeSource.kind !== "tab" ? (
        <DragOverlay dropAnimation={null} modifiers={OVERLAY_MODIFIERS}>
          <OverlayContent preview={previewRef} />
        </DragOverlay>
      ) : null}
      {inlineMove && !agentId ? <FloatingDropLabel pointer={pointer} /> : null}
      {agentId && pointer ? <AgentDragChip sessionId={agentId} pointer={pointer} /> : null}
    </DndContext>
  );
}

function FloatingDropLabel({ pointer }: { pointer: Point | null }) {
  const label = useDragState((s) => s.label);
  const dragLabel = useDragState((s) => s.dragLabel);
  const allowed = useDragState((s) => s.allowed);
  const ownReorder = useDragState(isOwnReorder);
  // Hide the floating chip during live-shifting reorder in the row's own list; show it for everything else.
  // Keep it mounted and toggle visibility so dnd-kit does not re-measure mid-drag.
  const text = dragLabel && label ? `${dragLabel} · ${label}` : (label || dragLabel);
  const visible = !!pointer && !ownReorder && !!text;
  return (
    <div
      data-dnd-floating-label
      style={{
        position: "fixed",
        left: (pointer?.x ?? 0) + POINTER_GAP,
        top: (pointer?.y ?? 0) + POINTER_GAP,
        zIndex: 9999,
        pointerEvents: "none",
        visibility: visible ? "visible" : "hidden",
        padding: "var(--space-1) var(--space-2)",
        background: "var(--bg-elevated)",
        color: !label || allowed ? "var(--fg-primary)" : "var(--fg-secondary)",
        border: "var(--border-width) solid var(--border-default)",
        borderRadius: "var(--radius-sm)",
        fontSize: "var(--font-size-sm)",
        boxShadow: "var(--shadow-lg)",
      }}
    >
      {text ?? ""}
    </div>
  );
}

function AgentDragChip({ sessionId, pointer }: { sessionId: string; pointer: Point }) {
  const label = useDragState((s) => s.label);
  const target = useDragState((s) => s.target);
  // While a sidebar row is being reordered in its own list, the row itself is what moves.
  const reordering = useDragState((s) => s.inlineMove && isOwnReorder(s));
  // A split or a strip says it itself, where the drop lands.
  const note = target && target.kind !== "pane" && target.kind !== "strip" ? label : null;
  // Hidden, not removed: coming back would replay its entrance.
  return <AgentChip sessionId={sessionId} at={pointer} note={note} hidden={reordering} />;
}

function OverlayContent({ preview }: { preview: { current: AppDndData["preview"] } }) {
  const source = useDragState((s) => s.source);
  const label = useDragState((s) => s.label);
  if (!source) return null;
  return (
    <div style={{ pointerEvents: "none", width: "max-content" }}>
      {preview.current?.()}
      {label ? (
        <div
          style={{
            marginTop: "var(--space-1)",
            padding: "var(--space-1) var(--space-2)",
            background: "var(--bg-elevated)",
            color: "var(--fg-primary)",
            border: "var(--border-width) solid var(--border-default)",
            fontSize: "var(--font-size-sm)",
          }}
        >
          {label}
        </div>
      ) : null}
    </div>
  );
}
