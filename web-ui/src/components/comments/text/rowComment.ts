import type {
  CommentAnchorReason,
  CommentAnchorState,
  CommentDiffScope,
  CommentSide,
  CommentThread,
  CommentTarget,
  LineSpan,
  ReviewSurface,
  CommentPathKind,
} from "@/api/types";
import { threadStatus, type PinState } from "../surface";
import { isTextThread } from "../data/commentSelectors";
import type { CommentAnchor } from "./types";

/** A text thread in the shape the row, mark and pin passes read. */
export interface RowComment {
  id: string;
  /** The thread number. */
  pin: number;
  state: PinState;
  surface: ReviewSurface;
  diffScope?: CommentDiffScope;
  side?: CommentSide;
  lineStart?: number;
  lineEnd?: number;
  /** Where the daemon re-anchored it. */
  current?: LineSpan;
  quote: string;
  prefix: string;
  suffix: string;
  occurrence: number;
  anchor: CommentAnchorState;
  anchorReason?: CommentAnchorReason;
  /** First message. */
  text: string;
}

/** Text threads of one file (by `key`, which follows renames), as rows. Threads picked on rendered HTML have no row. */
export function rowComments(threads: readonly CommentThread[], path: string): RowComment[] {
  const out: RowComment[] = [];
  for (const t of threads) {
    if (!isTextThread(t) || t.key !== path || t.target.surface === "html") continue;
    const g = t.target;
    out.push({
      id: t.id,
      pin: t.number,
      state: threadStatus(t).pin,
      surface: g.surface as ReviewSurface,
      diffScope: g.diff?.scope,
      side: g.diff?.side,
      lineStart: g.lines?.start,
      lineEnd: g.lines?.end,
      current: t.anchor?.lines,
      quote: g.quote,
      prefix: g.prefix,
      suffix: g.suffix,
      occurrence: g.occurrence,
      anchor: t.anchor?.state ?? "anchored",
      anchorReason: t.anchor?.reason as CommentAnchorReason | undefined,
      text: t.messages[0]?.text ?? "",
    });
  }
  return out;
}

/** The target of a new comment on a row / selection. */
export function targetFromAnchor(a: CommentAnchor, path: string, pathKind: CommentPathKind): CommentTarget {
  const span = (start?: number, end?: number): LineSpan | undefined =>
    start == null ? undefined : { start, end: end ?? start };
  const lines = span(a.lineStart, a.lineEnd);
  const old = span(a.oldStart, a.oldEnd);
  const next = span(a.newStart, a.newEnd);
  return {
    kind: "text",
    surface: a.surface,
    path,
    pathKind,
    ...(lines ? { lines } : {}),
    ...(a.diffScope && a.side
      ? {
          diff: {
            scope: a.diffScope,
            side: a.side,
            ...(a.baseSha ? { baseSha: a.baseSha } : {}),
            ...(old ? { old } : {}),
            ...(next ? { new: next } : {}),
          },
        }
      : {}),
    quote: a.quote,
    prefix: a.prefix,
    suffix: a.suffix,
    occurrence: a.occurrence,
  };
}
