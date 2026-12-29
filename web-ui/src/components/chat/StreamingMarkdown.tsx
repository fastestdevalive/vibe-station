import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { MarkdownView } from "@/components/preview/MarkdownView";
import { MermaidView } from "@/components/preview/MermaidView";
import { ScrollRegion } from "./ScrollRegion";
import { HtmlBlock } from "./HtmlBlock";
import { ChatImage } from "./images/ChatImage";
import { useFindMarks } from "./find/FindMarksContext";
import { segmentMarkdownWithStarts, type MdSegment } from "@/preview/mdSegments";
import { clipFresh, type FreshStep } from "./motion/streamReveal";
import { splitStableBlocks } from "@/preview/mdBlocks";
import { useTheme } from "@/hooks/useTheme";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";

/**
 * Close an unterminated ``` fence so a mid-stream delta doesn't swallow the rest
 * of the layout into an open code block (Decision 9 — streaming-tolerant).
 *
 * Counts fence lines (```lang or ```). An odd count means the last block is
 * still open, so we append a synthetic closing fence for this render only. The
 * real closing fence arrives in a later delta and the synthetic one is dropped.
 */
export function closeUnterminatedFences(src: string): string {
  const fenceLines = src.match(/^[ \t]*```/gm);
  if (fenceLines && fenceLines.length % 2 === 1) {
    // The open block must look exactly as it will once closed (M11: a closing fence never shrinks it): a partial
    // closing fence ("`" / "``" on its own last line) is not code, and the synthetic fence goes right after the last
    // newline instead of adding an empty code line.
    const body = src.replace(/\n[ \t]*`{1,2}$/, "\n");
    return body.endsWith("\n") ? `${body}\`\`\`` : `${body}\n\`\`\``;
  }
  return src;
}

/** A streaming segment's blocks: the finished ones as they are (they hold no open fence), the tail fence-closed. */
function streamingBlocks(content: string): string[] {
  const { stable, tail } = splitStableBlocks(content);
  return [...stable, closeUnterminatedFences(tail)];
}

/** One rendered segment (1:1 with the source segments, so keys stay stable). A mermaid segment whose diagram is still
 *  rendering is `pending` (mounted hidden); `placeholder` is its fence as markdown when no prose segment precedes it. */
type ShownSegment = MdSegment & { pending?: boolean; placeholder?: string; start?: number };

/**
 * While a closed mermaid fence's diagram is still rendering (async), its fence stays where it streamed: appended
 * to the preceding markdown segment, so that segment keeps its code block and the page keeps its height. The
 * diagram mounts hidden beside it; once it settles, one commit drops the code block and shows the diagram
 * (MINIMAL-UI M11: never backwards). A pending fence with no markdown before it gets its own code-block segment.
 */
export function withPendingMermaid(segments: readonly MdSegment[], settled: ReadonlySet<string>): ShownSegment[] {
  const out: ShownSegment[] = segments.map((s) => ({ ...s }));
  segments.forEach((seg, i) => {
    if (seg.type !== "mermaid" || settled.has(seg.content)) return;
    const body = seg.content.endsWith("\n") ? seg.content : `${seg.content}\n`;
    const fence = `\`\`\`mermaid\n${body}\`\`\``;
    const prev = i > 0 ? out[i - 1] : undefined;
    if (prev?.type === "markdown") {
      prev.content += fence;
      out[i] = { ...seg, pending: true };
    } else {
      out[i] = { ...seg, pending: true, placeholder: fence };
    }
  });
  return out;
}

/**
 * Assistant / thinking markdown renderer. Reuses the existing `MarkdownView`
 * (GFM, syntax-highlighted code + copy, raw-HTML off, URLs sanitized) and routes
 * ```mermaid fences to `MermaidView` (Decision 9 — reuse, don't rebuild). When
 * `renderHtml` is true (assistant text only — Decision 9), closed ```html fences
 * render as a sandboxed `HtmlBlock` card.
 *
 * Streaming order matters: segment the RAW source first (the segmenter only
 * matches genuinely CLOSED mermaid/html fences), THEN close unterminated fences
 * per markdown segment. An in-progress block stays in the trailing markdown
 * segment and renders as a synthetic-closed code block until its real ``` lands,
 * at which point it flips to its host — no streaming flags needed.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  source,
  api = null,
  worktreeId = null,
  scope = "worktree",
  renderHtml = false,
  chatImages = false,
  rowKey,
  findKeyPrefix,
  streaming = false,
  fresh = null,
  sessionId,
  cwd,
}: {
  source: string;
  /** Soft fade (M11): the just-revealed steps of `source` (`useStreamRevealFresh`); null when nothing animates. */
  fresh?: readonly FreshStep[] | null;
  /** The live tail of a streaming turn (M11): render each markdown segment as memoized finished blocks plus the
   *  growing last block, so a frame re-parses only that block. Off: the whole segment renders at once (same DOM). */
  streaming?: boolean;
  /** When provided, repo-relative image paths resolve via `getFileBlob`. */
  api?: ApiInstance | null;
  worktreeId?: string | null;
  scope?: FileScope;
  /** Render closed ```html fences as sandboxed cards (assistant text only). */
  renderHtml?: boolean;
  /** Render images through `ChatImage` (artifact-aware, placeholders, zoom). Assistant text only. */
  chatImages?: boolean;
  /** Message-row key (from MessageList) — persists html card UI state across virtualized remounts. */
  rowKey?: string;
  /** Find-mark key prefix: the row's `MessageNav` anchor (`a:` / `th:`), so the
   *  ordinal walk resolves marks inside that anchor only. */
  findKeyPrefix?: string;
  /** Context for resolving file links in the text. */
  sessionId?: string;
  cwd?: string;
}) {
  const { theme } = useTheme();
  const findMarks = useFindMarks();
  const renderImage = useCallback(
    ({ src, alt }: { src?: string; alt?: string }) => <ChatImage src={src} alt={alt} api={api} scopeId={worktreeId} scope={scope} />,
    [api, worktreeId, scope],
  );
  // Once a message has streamed it keeps rendering as blocks after its turn ends, so React reuses every block's DOM
  // instead of re-parsing the whole message into a fresh tree on the turn-end frame (same DOM either way).
  const [streamed, setStreamed] = useState(streaming);
  if (streaming && !streamed) setStreamed(true);
  const blockMode = streaming || streamed;
  const [settledCharts, setSettledCharts] = useState<ReadonlySet<string>>(() => new Set());
  const onChartSettled = useCallback((chart: string) => {
    setSettledCharts((prev) => (prev.has(chart) ? prev : new Set(prev).add(chart)));
  }, []);
  const segments = useMemo(() => segmentMarkdownWithStarts(source, { html: renderHtml }), [source, renderHtml]);
  const shown = useMemo(() => withPendingMermaid(segments, settledCharts), [segments, settledCharts]);
  // A markdown segment's share of the fade, in its own offsets (its raw content only: a pending mermaid fence appended
  // to it is code, which never fades). Html and mermaid segments never fade.
  const segmentFresh = (i: number) => {
    const seg = segments[i];
    if (!fresh || fresh.length === 0 || !seg || seg.type !== "markdown") return undefined;
    const local = clipFresh(fresh, seg.start, seg.content.length);
    return local.length ? local : undefined;
  };
  const markdown = (key: number, content: string, faded = true) => (
    <MarkdownView
      key={key}
      source={closeUnterminatedFences(content)}
      {...(blockMode ? { blocks: streamingBlocks(content) } : {})}
      {...(blockMode && faded ? { fresh: segmentFresh(key) } : {})}
      scroller={ScrollRegion}
      api={api}
      worktreeId={worktreeId}
      scope={scope}
      sessionId={sessionId}
      cwd={cwd}
      entityNames
      {...(chatImages ? { renderImage } : {})}
      find={findMarks && findMarks.terms.length > 0 ? { terms: findMarks.terms, keyPrefix: `${findKeyPrefix ?? rowKey ?? "a"}/${key}` } : undefined}
    />
  );
  return (
    <div className="chat-md-segments">
      {shown.map((seg, i) =>
        seg.type === "markdown" ? (
          markdown(i, seg.content)
        ) : seg.type === "html" ? (
          <HtmlBlock key={i} source={seg.content} stateKey={rowKey != null ? `html:${rowKey}:${i}` : undefined} />
        ) : (
          <ChartSegment
            key={i}
            chart={seg.content}
            theme={theme}
            pending={!!seg.pending}
            onSettled={onChartSettled}
            placeholder={seg.placeholder != null ? markdown(i, seg.placeholder, false) : null}
          />
        ),
      )}
    </div>
  );
});

/**
 * A mermaid segment. While `pending` the diagram is out of flow and invisible (it lays out at the column width but
 * moves nothing), after the fence's code block when no prose segment holds it. The `MermaidView` keeps its tree
 * position across the swap, so settling only flips the wrapper's class: the rendered SVG is reused, never re-rendered.
 */
function ChartSegment({
  chart,
  theme,
  pending,
  onSettled,
  placeholder,
}: {
  chart: string;
  theme: "dark" | "light";
  pending: boolean;
  onSettled: (chart: string) => void;
  placeholder: ReactNode;
}) {
  const settle = useCallback(() => onSettled(chart), [onSettled, chart]);
  return (
    <>
      {pending ? placeholder : null}
      <div className={pending ? "chat-mermaid chat-mermaid--pending" : "chat-mermaid"} aria-hidden={pending || undefined}>
        <MermaidView chart={chart} theme={theme} onSettled={settle} />
      </div>
    </>
  );
}
