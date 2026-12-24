import { createContext, useContext } from "react";
import type { ArtifactScopeKind, CommentDiffScope, CommentPathKind, ReviewSurface } from "@/api/types";
import type { DescribeContext, SelectionResult } from "./anchorGeometry";
import type { RowComment } from "./rowComment";
import type { SurfaceComments } from "./rowIndex";
import type { PinMeasurer } from "./pinMeasurer";
import type { AgentOf, PictureUrl, ThreadActions } from "../surface";
import type { TextThread } from "../data/commentSelectors";
import type { CommentAnchor, LineText } from "./types";
import type { Unfinished } from "../data/unfinished";

export interface OpenOpts {
  /** Where focus goes when the box closes (the gutter `+` / pin that opened it). */
  returnFocus?: HTMLElement | null;
  /** Element the box is placed beside. */
  anchorEl?: HTMLElement | null;
}

/** Old / new text rows a diff view registers so selections get prefix / suffix / occurrence from the diff. */
export interface DiffCorpus {
  oldRows: readonly LineText[];
  newRows: readonly LineText[];
}

export interface TextCommentsValue {
  /** The file on screen takes comments. The list and the toggle work also when it does not. */
  enabled: boolean;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  path: string;
  pathKind: CommentPathKind;
  diffScope: CommentDiffScope | undefined;
  /** The `[data-comment-surface]` scroll element (selection geometry, popover bounds). */
  rootEl: HTMLElement | null;
  /** This surface's threads, indexed by row. */
  forSurface: (surface: ReviewSurface) => SurfaceComments;
  openNew: (anchor: CommentAnchor, opts?: OpenOpts) => void;
  /** Selection → anchor, picking the surface from the DOM under the selection. */
  describe: (range: Range) => SelectionResult;
  /** Gutter `+` on a row element → whole-line anchor. */
  describeRowEl: (row: HTMLElement) => CommentAnchor | null;
  describeContext: (surface: ReviewSurface) => DescribeContext | null;
  /** A diff view publishes its hunk rows here (and clears them on unmount). */
  setDiffCorpus: (c: DiffCorpus | null) => void;
  pinLabel: (c: RowComment) => string;
  /** Places the pins in the right gutter (one per surface). */
  pinMeasurer: PinMeasurer;
  /** The open "new comment" box as a row (its span is marked dashed, a draft pin sits at its end). */
  draft: RowComment | null;
  /** Lines of the row surfaces that must stay mounted (under the open box / selected card). */
  pinnedSpan: RowComment | null;
  /** Selected thread (its pin gets the ring, its card the reply field). */
  activeId: string | null;
  /** A pin was pressed. */
  openPin: (id: string, el: HTMLElement) => void;

  // ── Cards, list and toggle ──
  /** Every text thread of the scope. */
  threads: readonly TextThread[];
  actions: ThreadActions;
  agentOf: AgentOf;
  pictureUrl: PictureUrl;
  select: (threadId: string) => void;
  commenting: boolean;
  setCommenting: (on: boolean) => void;
  listOpen: boolean;
  setListOpen: (open: boolean) => void;
  showResolved: boolean;
  setShowResolved: (show: boolean) => void;
  unfinished: readonly Unfinished[];
  resume: (id: string) => void;
  discard: (id: string) => void;
  /** Where the box is rendered (`.cm-frame`). */
  setFrameEl: (el: HTMLElement | null) => void;
  /** An action failed; shown until dismissed. */
  error: string | null;
  setError: (message: string | null) => void;
  api: import("@/api").ApiInstance;
}

export const TextCommentsContext = createContext<TextCommentsValue | null>(null);

/** The surrounding comment surface, or null (chat bubbles, tool cards, settings previews). */
export function useTextComments(): TextCommentsValue | null {
  return useContext(TextCommentsContext);
}
