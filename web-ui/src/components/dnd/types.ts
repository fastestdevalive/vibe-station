/**
 * Drag-and-drop contract. `AppDndProvider` calls `findDropHandler`. Handlers: row reorder and
 * re-parent is the sidebar's; tab move and split the layout's; anything onto a space the spaces'.
 */
import type { BaseRef, TabDescriptor } from "@/lib/baseLayout";
import type { Landing } from "@/lib/dropLanding";
import type { FolderBaseKind } from "@/api/types";

/** The dnd-kit `data` of a draggable. `list` names the sortable list it came from. */
export type DragSource = { list?: string } & (
  | { kind: "session"; sessionId: string }
  | { kind: "worktree"; worktreeId: string }
  | { kind: "folder"; baseKind: FolderBaseKind; baseId: string; dir: string }
  | { kind: "project"; projectId: string }
  | { kind: "tab"; base: BaseRef; groupId: string; tab: TabDescriptor }
  | { kind: "device"; deviceId: string }
  | { kind: "space-member"; spaceId: string; memberId: string }
  | { kind: "rail-tile"; tile: "project" | "space"; id: string }
);

/** What is under the pointer. */
export type DropTarget =
  | { kind: "space"; spaceId: string }
  | { kind: "new-space" }
  | { kind: "row"; row: DragSource; zone: "before" | "after" | "inside" }
  /** `bar`: an agent's bar standing in for a strip. One position, and what it refuses goes to the pane under it. */
  | { kind: "strip"; base: BaseRef; groupId: string; index: number; bar?: boolean }
  | { kind: "pane"; base: BaseRef; groupId: string; side: "left" | "right" | "top" | "bottom" | "center" }
  | { kind: "main-area"; base: BaseRef | null };

/** Modifier keys held during the drag. */
export interface DropModifiers {
  shift: boolean;
  alt: boolean;
}

/**
 * One rule. When `canDrop` is false, `label` explains the refusal; where it shows depends on the drag (a sidebar row
 * has it at the pointer, a tab drag has nothing there).
 */
export interface DropHandler {
  label: (source: DragSource, target: DropTarget, mods: DropModifiers) => string;
  canDrop: (source: DragSource, target: DropTarget, mods: DropModifiers) => boolean;
  onDrop: (source: DragSource, target: DropTarget, mods: DropModifiers) => void;
  /** For a drop on a pane: the splits as they will be, when the handler knows. */
  lands?: (source: DragSource, target: DropTarget) => Landing | null;
  /** Optional callback when a drop is attempted on a refused target (e.g. cycle refusal toast). */
  onRefusedDrop?: (source: DragSource, target: DropTarget, mods: DropModifiers) => void;
}

export type DropMatch = (source: DragSource, target: DropTarget) => boolean;

const handlers: { match: DropMatch; handler: DropHandler }[] = [];

/** Register a rule; returns the unregister. */
export function registerDropHandler(match: DropMatch, handler: DropHandler): () => void {
  const entry = { match, handler };
  handlers.push(entry);
  return () => {
    const i = handlers.indexOf(entry);
    if (i >= 0) handlers.splice(i, 1);
  };
}

/** The first registered rule matching this pair. */
export function findDropHandler(source: DragSource, target: DropTarget): DropHandler | null {
  return handlers.find((h) => h.match(source, target))?.handler ?? null;
}
