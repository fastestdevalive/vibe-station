/**
 * Tools pane state machine (MINIMAL-UI M12): the ONE place that decides what the tools pane's visual change animates.
 *
 * The pane's shape is what it shows: closed, or open with the docked list and/or the content column. Each change of
 * shape comes with a cause (a toggle of the pane, a toggle of the list, content coming / going, or anything else),
 * and the transition table below says which element moves. Anything not in the table snaps: a context / tab /
 * orientation / phone switch, a restored layout, a drag, reduced motion. `useToolsSlide` runs the machine during
 * render (so holds apply in the same commit as the change) and is the only code that applies a motion to the DOM.
 *
 *   motion "pane"     the whole pane slides (Panel + handle + window rail), its content anchored to the edge facing
 *                     the agent, so it slides in / out and is clipped (M12 toggle, and a content-less list toggle).
 *   motion "content"  the pane's size changes, its content anchored to the FAR edge (right; top when the pane is
 *                     above the agent), so the docked list stays pixel-fixed and only the content column is revealed /
 *                     covered on the agent's side.
 *   motion "list"     the pane keeps its size; the docked list slides in / out over the content (DockedListLayout).
 *
 *   ┌────────┐  pane-toggle   ┌───────┐  list-toggle (pane)   ┌──────┐
 *   │ closed │ ─────────────▶ │ empty │ ◀───────────────────▶ │ list │
 *   └────────┘ ◀───────────── └───────┘                       └──────┘
 *     ▲  (pane-toggle: any open shape <-> closed)    │ content    │ content
 *     │                                               ▼ (content) ▼ (content)
 *     │                                          ┌─────────┐ list-toggle ┌──────┐
 *     └───────────────────────────────────────── │ content │ ◀─(list)──▶ │ both │
 *                                                └─────────┘             └──────┘
 *
 * A change during a running motion is just the next transition: it starts from the current lengths (the driver keeps
 * them), so a reversal runs back from where the pane is. Adding a pane shape or a tool tab means a row here, not a flag.
 */

/** What the tools pane shows. "empty": open with neither list nor content (desktop: only the window rail remains). */
export type ToolsShape = "closed" | "empty" | "list" | "content" | "both";

/** Which element animates (see the header). */
export type ToolsMotionKind = "pane" | "content" | "list";

/**
 * Why the view changed. "pane-toggle" / "list-toggle" / "list-dock" (the list flipped between side-by-side and
 * stacked) come from an explicit toggle action, "content" from the content column's own state changing in the same
 * context and tab, "snap" from anything else.
 */
export type ToolsCause = "pane-toggle" | "list-toggle" | "list-dock" | "content" | "snap";

export interface ToolsMotion {
  kind: ToolsMotionKind;
  from: ToolsShape;
  to: ToolsShape;
  /** Bumped by every transition, so the driver restarts from the current lengths even when kind/to repeat. */
  seq: number;
}

export interface ToolsPaneState {
  shape: ToolsShape;
  motion: ToolsMotion | null;
  /** A resize drag is running (the split handle or the list handle): every change snaps. */
  dragging: boolean;
}

export type ToolsPaneEvent =
  | { type: "VIEW"; shape: ToolsShape; cause: ToolsCause }
  | { type: "DRAG_START" }
  | { type: "DRAG_END" }
  | { type: "SLIDE_DONE"; seq: number };

/** One row per animated change (both directions); cause + from/to -> the element that moves. */
const TABLE: ReadonlyArray<{ cause: ToolsCause; a: ToolsShape | "open"; b: ToolsShape; motion: ToolsMotionKind }> = [
  { cause: "pane-toggle", a: "open", b: "closed", motion: "pane" },
  { cause: "list-toggle", a: "empty", b: "list", motion: "pane" },
  { cause: "list-toggle", a: "content", b: "both", motion: "list" },
  { cause: "list-dock", a: "both", b: "both", motion: "list" },
  { cause: "content", a: "list", b: "both", motion: "content" },
  { cause: "content", a: "empty", b: "content", motion: "content" },
];

const matches = (side: ToolsShape | "open", s: ToolsShape) => (side === "open" ? s !== "closed" : side === s);

/** The motion for `from -> to` under `cause`, or null (snap). */
export function motionFor(from: ToolsShape, to: ToolsShape, cause: ToolsCause): ToolsMotionKind | null {
  for (const row of TABLE) {
    if (row.cause !== cause) continue;
    if ((matches(row.a, from) && matches(row.b, to)) || (matches(row.a, to) && matches(row.b, from))) return row.motion;
  }
  return null;
}

export const initialToolsPane = (shape: ToolsShape): ToolsPaneState => ({ shape, motion: null, dragging: false });

export function toolsPaneReducer(state: ToolsPaneState, event: ToolsPaneEvent): ToolsPaneState {
  switch (event.type) {
    case "VIEW": {
      const kind = state.dragging ? null : motionFor(state.shape, event.shape, event.cause);
      if (!kind) {
        // No row: a snap ends a running motion; any other unlisted change of the same shape changes nothing.
        if (event.shape === state.shape && (event.cause !== "snap" || !state.motion)) return state;
        return { ...state, shape: event.shape, motion: null };
      }
      const seq = (state.motion?.seq ?? 0) + 1;
      return { ...state, shape: event.shape, motion: { kind, from: state.shape, to: event.shape, seq } };
    }
    case "DRAG_START":
      return state.dragging && !state.motion ? state : { ...state, dragging: true, motion: null };
    case "DRAG_END":
      return state.dragging ? { ...state, dragging: false } : state;
    case "SLIDE_DONE":
      return state.motion?.seq === event.seq ? { ...state, motion: null } : state;
  }
}

const hasList = (s: ToolsShape) => s === "list" || s === "both";
const hasContent = (s: ToolsShape) => s === "content" || s === "both";

/** What the running motion asks of the DOM: the one read API for every consumer. */
export interface ToolsMotionView {
  kind: ToolsMotionKind | null;
  /** The closing pane stays mounted until its slide ends. */
  holdPane: boolean;
  /** The leaving list stays shown while it (or the pane around it) slides out. */
  holdList: boolean;
  /** The leaving content column stays shown while the pane covers it. */
  holdContent: boolean;
  /** Where the pane's content box is anchored while the pane's size moves (null: no size motion). */
  anchor: "near" | "far" | null;
}

export const NO_TOOLS_MOTION: ToolsMotionView = {
  kind: null,
  holdPane: false,
  holdList: false,
  holdContent: false,
  anchor: null,
};

export function toolsMotionView(state: ToolsPaneState): ToolsMotionView {
  const m = state.motion;
  if (!m) return NO_TOOLS_MOTION;
  return {
    kind: m.kind,
    holdPane: m.kind === "pane" && m.to === "closed",
    holdList: m.kind !== "content" && m.to !== "closed" && hasList(m.from) && !hasList(m.to),
    holdContent: m.kind === "content" && hasContent(m.from) && !hasContent(m.to),
    anchor: m.kind === "pane" ? "near" : m.kind === "content" ? "far" : null,
  };
}

/** The shape for what the pane shows. */
export function toolsShape(open: boolean, list: boolean, content: boolean): ToolsShape {
  if (!open) return "closed";
  return list ? (content ? "both" : "list") : content ? "content" : "empty";
}

/** What the machine watches, per render: the shown flags plus what makes a change a switch. */
export interface ToolsPaneInputs {
  /** The tools pane is shown (in the split or fullscreen). */
  open: boolean;
  list: boolean;
  content: boolean;
  /** How the list docks ("side" / "stacked"). */
  dock: string;
  /** Context + tab: a change of either is a switch. */
  key: string;
  /** Orientation, phone and fullscreen: a change of any is a switch. */
  frame: string;
}

/** The pending toggle intent (the store's `layoutTransitionHint`): "split" = the pane, "files" = the list. */
export type ToolsIntent = "split" | "files" | null;

/** The cause of `prev -> next`, or null when nothing the machine watches changed. */
export function toolsCause(prev: ToolsPaneInputs, next: ToolsPaneInputs, intent: ToolsIntent): ToolsCause | null {
  if (prev.key !== next.key || prev.frame !== next.frame) return "snap";
  if (prev.open !== next.open) return intent === "split" ? "pane-toggle" : "snap";
  if (prev.list !== next.list) return intent === "files" ? "list-toggle" : "snap";
  if (prev.dock !== next.dock) return intent === "files" ? "list-dock" : "snap";
  if (prev.content !== next.content) return "content";
  return null;
}
