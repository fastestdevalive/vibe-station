import type { CSSProperties } from "react";
import { useDroppable } from "@dnd-kit/core";
import { useSortable, verticalListSortingStrategy, type SortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { dndData, getReorderZone, isOwnReorder, useDragState, useDropZone } from "@/components/dnd/AppDndProvider";
import { draggedAgentId } from "@/components/dnd/draggedAgent";
import type { DragSource } from "@/components/dnd/types";
import { useCollapseClosing } from "./Collapse";
import { reducedMotion } from "./motion";

/** Adjusts `overIndex` so `verticalListSortingStrategy` matches the `before` / `after` drop zone. */
export function adjustOverIndex(activeIndex: number, overIndex: number, zone: "before" | "after" | null): number {
  if (activeIndex < 0 || overIndex < 0) return overIndex;
  if (activeIndex < overIndex && zone === "before") return overIndex - 1;
  if (activeIndex > overIndex && zone === "after") return overIndex + 1;
  return overIndex;
}

export const sidebarSortingStrategy: SortingStrategy = (args) =>
  verticalListSortingStrategy({
    ...args,
    overIndex: adjustOverIndex(args.activeIndex, args.overIndex, getReorderZone()),
  });

/**
 * One sortable + droppable row in the app drag context. The dragged row moves inline and siblings shift live
 * via `useSortable`; `data-drop` is kept for nesting ("inside") and space drops ("space").
 */
export function useRowDnd(
  id: string,
  source: DragSource,
  opts: { disabled?: boolean; spaceId?: string; noDrop?: boolean; label?: string } = {},
) {
  const dragging = useDragState((s) => s.source);
  const reorderZone = useDragState((s) =>
    s.allowed && s.target?.kind === "row" && s.target.zone !== "inside" ? s.target.zone : null,
  );
  const isReordering = reorderZone !== null;
  const closing = useCollapseClosing();
  const disabled = opts.disabled || closing;
  const asSpace = !!opts.spaceId && dragging?.kind !== "rail-tile";
  const drop = opts.noDrop
    ? undefined
    : asSpace
      ? ({ kind: "space", spaceId: opts.spaceId! } as const)
      : ({ kind: "row", row: source, zone: "inside" } as const);
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id,
    data: dndData({ source, drop, inlineMove: true, dragLabel: opts.label }),
    disabled,
  });
  const dragDelta = useDragState((s) => (isDragging ? s.delta : null));
  const hideForTarget = useDragState((s) => isDragging && s.target !== null && !isOwnReorder(s));
  const dropZone = useDropZone(id);
  const zone = opts.noDrop ? null : dropZone;
  const dataDrop = zone === "inside" || zone === "space" || (zone && dragging?.list !== source.list) ? zone : undefined;
  // An agent dragged out of its own order leaves the row where it is: the chip at the pointer is what moves.
  const reorderingSelf = useDragState((s) => isDragging && isOwnReorder(s));
  const stays = draggedAgentId(source) !== null && !reorderingSelf;
  const dragTransform = dragDelta ? { x: dragDelta.x, y: dragDelta.y, scaleX: 1, scaleY: 1 } : transform;
  const style: CSSProperties | undefined = isDragging && stays
    ? { opacity: 0.5, position: "relative", cursor: "grabbing", background: "var(--bg-hover)" }
    : isDragging
    ? {
        transform: CSS.Translate.toString(dragTransform),
        transition: "none",
        zIndex: 10,
        position: "relative",
        cursor: "grabbing",
        ...(hideForTarget ? { opacity: 0 } : undefined),
      }
    : isReordering && transform
      ? {
          transform: CSS.Translate.toString(transform),
          transition: reducedMotion() ? undefined : transition,
        }
      : undefined;
  return {
    ref: setNodeRef,
    style,
    props: {
      ...(disabled ? {} : listeners),
      style,
      "data-drop": dataDrop,
      "data-dragging": isDragging || undefined,
      // Read by ⌥↑/↓.
      "data-sb-list": source.list,
      "data-sb-source": JSON.stringify(source),
    },
  };
}

/** A plain drop target (the Spaces header, the rail `+` tile). */
export function useNewSpaceDrop(id: string) {
  const { setNodeRef } = useDroppable({ id, data: dndData({ drop: { kind: "new-space" } }) });
  return { ref: setNodeRef, over: useDropZone(id) != null };
}
