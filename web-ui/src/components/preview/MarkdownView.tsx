import { splitLineSuffix } from "@/lib/links/parsePathRef";
import ReactMarkdown, { type Components, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CodeBlock, type WideScroller } from "./CodeBlock";
import { ImageZoomOverlay } from "./ImageZoomOverlay";
import { isVideoPath } from "@/lib/videoFile";
import { resolveImagePath } from "@/lib/imageFile";
import type { ApiInstance } from "@/api";
import type { ArtifactRow, FileScope } from "@/api/types";
import { useMarkdownStyle } from "@/hooks/useMarkdownStyle";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import "@/components/artifacts/artifacts.css";
import { useTextComments } from "@/components/comments/text/TextCommentsContext";
import { rehypeCommentMarks, type MarkComment } from "@/components/comments/text/rehypeCommentMarks";
import { PinGutter } from "@/components/comments/text/CommentPins";
import type { PinTarget } from "@/components/comments/text/pinMeasurer";
import { usePinHost } from "@/components/comments/text/usePinHost";
import { asRehypePlugin, rehypeSourceLines } from "@/components/comments/text/rehypeSourceLines";
import { rehypeFindMarks } from "@/lib/rehypeFindMarks";
import { rehypeFreshWords, syncFreshAnimations, type FreshRange } from "@/lib/rehypeFreshWords";
import { clipFresh, freshKey, parseFreshKey } from "@/components/chat/motion/streamReveal";
import { motionTokens } from "@/components/chat/motion/motionTokens";
import { LinkChip } from "@/components/links/LinkChip";
import { fileChipKind } from "@/lib/links/chipKind";
import { MarkdownLink } from "@/components/links/MarkdownLink";
import { linkUrlTransform } from "@/lib/links/classifyLink";
import { REMARK_PLUGINS_LINKIFY } from "@/lib/links/remarkLinkifyPaths";
import type { LinkContext } from "@/lib/links/types";

interface MarkdownImageProps {
  src?: string;
  alt?: string;
  api: ApiInstance | null;
  worktreeId: string | null;
  scope: FileScope;
  /** Directory of the file being previewed, used to resolve relative image paths. */
  fileDir: string | null;
  /** Previewing a file outside the repo (an artifact): local images are blocked, never fetched. */
  external?: boolean;
}

const REMOTE_HREF = /^(https?:|mailto:)/i;

/** Normalise `dir/../x/./y` lexically; the result is only ever compared with stored canonical artifact paths. */
function joinPath(dir: string | null, rel: string): string {
  const parts = (rel.startsWith("/") || !dir ? rel : `${dir}/${rel}`).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

interface ExternalLinkProps {
  href?: string;
  children?: ReactNode;
  worktreeId: string | null;
  fileDir: string | null;
  /** One path -> row lookup per artifacts-store change (shared by every link). */
  rowsByPath: ReadonlyMap<string, ArtifactRow>;
  ctx: LinkContext;
  scope: FileScope;
}

/** A Vibe is a plain folder, not a repo. */
const outsideOf = (scope: FileScope) => (scope === "vibe" ? "outside the Vibe folder" : "outside the repo");

/** `normalizeUri` percent-encodes spaces / non-ASCII in link targets; compare the decoded segments. */
function decodeSegments(path: string): string {
  return path
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join("/");
}

const NO_ROW_MAP: ReadonlyMap<string, ArtifactRow> = new Map();

/** The scope's artifact rows keyed by canonical path, rebuilt only when the rows change. */
function useRowsByPath(worktreeId: string | null, enabled: boolean): ReadonlyMap<string, ArtifactRow> {
  const rows = useArtifactsStore((s) => (enabled && worktreeId ? s.byScope[worktreeId]?.rows : undefined));
  return useMemo(() => (rows ? new Map(rows.map((r) => [r.path, r])) : NO_ROW_MAP), [rows]);
}

/**
 * Link inside an outside-repo markdown file (R98, R111): http(s)/mailto behave as usual; a local path is inert
 * unless its resolved absolute path is an artifact row of this scope, in which case it opens that row's tab.
 */
function ExternalLink({ href, children, worktreeId, fileDir, rowsByPath, ctx, scope }: ExternalLinkProps) {
  // `x.md:10-20` / `x.md#L10-L20`: strip the line suffix before the row lookup, then jump to it.
  const suffix = href && !REMOTE_HREF.test(href) && !href.startsWith("#") ? splitLineSuffix(decodeSegments(href.split("?")[0] ?? "")) : null;
  const target = suffix ? joinPath(fileDir, suffix.path.split("#")[0] ?? "") : null;
  const row = target ? rowsByPath.get(target) : undefined;
  const line = suffix?.line;
  const endLine = suffix?.endLine;
  const open = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      if (!row || !worktreeId) return;
      const tab = row.inRepo ? row.displayPath : row.path;
      const store = useWorkspaceStore.getState();
      if (line != null) store.setActiveFilePathAtLine(worktreeId, tab, line, undefined, endLine != null ? { endLine } : undefined);
      else store.openFileTabNew(worktreeId, tab);
    },
    [row, worktreeId, line, endLine],
  );
  if (!href || href.startsWith("#") || REMOTE_HREF.test(href)) {
    return (
      <MarkdownLink href={href} ctx={ctx}>
        {children}
      </MarkdownLink>
    );
  }
  if (row) {
    return (
      <LinkChip
        kind={fileChipKind(row.displayPath, { inRepo: row.inRepo })}
        fileName={row.displayPath}
        href={href}
        onClick={open}
        title={row.displayPath}
      >
        {children}
      </LinkChip>
    );
  }
  return (
    <span className="markdown-link-inert" title={`Link blocked (${outsideOf(scope)})`}>
      {children}
    </span>
  );
}

function MarkdownImage({ src, alt, api, worktreeId, scope, fileDir, external = false }: MarkdownImageProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  const isRemote =
    !src ||
    src.startsWith("http://") ||
    src.startsWith("https://") ||
    src.startsWith("//") ||
    src.startsWith("data:");

  useEffect(() => {
    // A video would be downloaded whole just to fail as an image.
    if (isRemote || external || !src || isVideoPath(src) || !worktreeId || !api) return;
    let cancelled = false;
    let objectUrl: string | null = null;

    // Root-absolute paths (src="/images/foo.png") resolve from the context
    // root; relative paths resolve against `fileDir` (null in chat → root).
    const imagePath = resolveImagePath(src, fileDir);

    api.getFileBlob(worktreeId, imagePath, scope).then((blob) => {
      if (cancelled) return;
      objectUrl = URL.createObjectURL(blob);
      setBlobUrl(objectUrl);
    }).catch(() => { /* image not found — render nothing */ });

    return () => {
      cancelled = true;
      setBlobUrl(null);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src, api, worktreeId, scope, fileDir, isRemote, external]);

  if (external && !isRemote) {
    return (
      <span className="markdown-img-blocked" role="img" aria-label={`Image blocked (${outsideOf(scope)})${alt ? `: ${alt}` : ""}`}>
        Image blocked ({outsideOf(scope)})
      </span>
    );
  }
  const imgSrc = isRemote ? src : blobUrl;
  if (!imgSrc) return null;
  return (
    <>
      <img
        src={imgSrc}
        alt={alt ?? ""}
        className="markdown-img"
        draggable={false}
        onClick={() => setFullscreen(true)}
      />
      <ImageZoomOverlay src={fullscreen ? imgSrc : null} alt={alt} onClose={() => setFullscreen(false)} />
    </>
  );
}

/** Link-safe sanitising, plus `data:image/*` on an image `src` (a chat image the agent inlined). */
const chatUrlTransform: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" && /^data:image\//i.test(url) ? url : linkUrlTransform(url, key);

type RemarkPlugins = NonNullable<Options["remarkPlugins"]>;
const PLUGINS_PLAIN: RemarkPlugins = [remarkGfm];


/**
 * One finished block of a streaming message (`blocks` mode): parsed once, re-rendered only when its own source, the
 * find terms or the renderers change. It renders no wrapper, so the blocks sit in the one
 * `.workspace-markdown-preview` exactly as a whole-source render's children do.
 */
const MarkdownBlock = memo(function MarkdownBlock({
  source,
  findTermsKey,
  findTerms,
  findKey,
  fresh,
  components,
  urlTransform,
  remarkPlugins,
}: {
  source: string;
  /** This block's just-revealed ranges (`freshKey`), "" for none: the soft fade (M11). */
  fresh: string;
  findTermsKey: string | null;
  findTerms: string[] | null;
  findKey: string;
  components: Components;
  urlTransform: UrlTransform;
  remarkPlugins: RemarkPlugins;
}) {
  const rehypePlugins = useMemo(
    () => [
      rehypeHighlight,
      // Before find marks: they split text nodes and drop the source positions the fade maps by.
      ...(fresh ? [asRehypePlugin(rehypeFreshWords(parseFreshKey(fresh)))] : []),
      ...(findTerms && findTerms.length ? [asRehypePlugin(rehypeFindMarks({ terms: findTerms, keyPrefix: findKey }))] : []),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [findTermsKey, findKey, fresh],
  );
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} urlTransform={urlTransform}>
      {source}
    </ReactMarkdown>
  );
}, (a, b) =>
  a.source === b.source &&
  a.fresh === b.fresh &&
  a.findTermsKey === b.findTermsKey &&
  a.findKey === b.findKey &&
  a.components === b.components &&
  a.urlTransform === b.urlTransform &&
  a.remarkPlugins === b.remarkPlugins);

interface MarkdownViewProps {
  source: string;
  /**
   * Streaming (MINIMAL-UI M11): `source` split into top-level blocks (`preview/mdBlocks.ts`). Each block renders on
   * its own, memoized, inside the same wrapper, so a growing message re-parses only its last block. Ignored with
   * `commentSource` (file previews).
   */
  blocks?: readonly string[];
  /**
   * Soft fade (M11, `blocks` mode only): the just-revealed ranges of `source` (its own offsets). Each block gets only
   * its part; a block with none renders (and memoizes) exactly as without it, so the turn's end leaves no spans.
   */
  fresh?: readonly FreshRange[];
  api?: ApiInstance | null;
  worktreeId?: string | null;
  scope?: FileScope;
  /** Absolute-style path of the file being previewed (e.g. "docs/README.md"). */
  filePath?: string | null;
  /** Session and working directory that file links in the source resolve against. */
  sessionId?: string;
  cwd?: string;
  /** `LinkContext.entityNames`: the chat shows ids as names; a file keeps its own text. */
  entityNames?: boolean;
  /** The file lives outside the repo (an artifact): relative images show "blocked", local links are inert unless they name an artifact. */
  external?: boolean;
  /**
   * Opt-in review-comment support (default OFF: chat bubbles share this component and stay clean): block
   * elements get `data-sl` / `data-el` source lines, and the surrounding comment surface's comments are
   * highlighted with pins. `startLine` is the 1-based line of the ORIGINAL file this `source` starts on
   * (`segmentMarkdownWithLines`), since react-markdown positions are relative to the segment it renders.
   */
  commentSource?: { startLine: number };
  /** Optional find highlight context (terms + anchor key prefix) */
  find?: { terms: string[]; keyPrefix: string };
  /**
   * Opt-in image renderer (the Rich Chat transcript). Must be referentially stable. When set, `data:image/*`
   * image sources survive react-markdown's URL transform; every other URL keeps the default sanitising.
   */
  renderImage?: (p: { src?: string; alt?: string }) => ReactNode;
  /** Optional scroller for wide blocks (code, tables). The chat passes its `ScrollRegion`; the file preview omits it. */
  scroller?: WideScroller;
}

export function MarkdownView({ source, blocks, fresh, api = null, worktreeId = null, scope = "worktree", filePath = null, external = false, commentSource, find, scroller: Scroller, renderImage, sessionId, cwd, entityNames }: MarkdownViewProps) {
  const cs = useTextComments();
  const startLine = commentSource?.startLine;
  const commentsOn = startLine != null && !!cs && cs.enabled && (filePath === cs.path || filePath?.endsWith(`/${cs.path}`) === true);
  const markList = commentsOn ? cs.forSurface("markdown").list : null;
  const pinLabel = cs?.pinLabel;
  const draft = commentsOn && cs.draft?.surface === "markdown" ? cs.draft : null;
  const activeId = commentsOn ? cs.activeId : null;
  const findTermsKey = find?.terms.join("\0");
  const rehypePlugins = useMemo(() => {
    const basePlugins = [
      rehypeHighlight,
      ...(find && find.terms.length ? [asRehypePlugin(rehypeFindMarks(find))] : []),
    ];
    if (startLine == null) return basePlugins;
    const marks: MarkComment[] = [...(markList ?? []), ...(draft ? [draft] : [])].map((comment) => ({ comment }));
    return [
      ...basePlugins,
      asRehypePlugin(rehypeSourceLines({ startLine })),
      ...(marks.length ? [asRehypePlugin(rehypeCommentMarks({ comments: marks, startLine }))] : []),
    ];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startLine, markList, draft, findTermsKey, find?.keyPrefix]);
  // Pins live OUTSIDE the rendered hast, in a right gutter of the container, lined up with each comment's last mark.
  const hostRef = useRef<HTMLDivElement>(null);
  const targets = useMemo<PinTarget[]>(() => {
    if (!commentsOn) return [];
    const out: PinTarget[] = (markList ?? []).map((c) => ({
      id: c.id,
      pin: c.pin,
      state: c.state,
      outdated: c.anchor === "outdated",
      active: c.id === activeId,
      label: pinLabel ? pinLabel(c) : `Comment ${c.pin}`,
    }));
    if (draft) out.push({ id: draft.id, pin: 0, draft: true });
    return out;
  }, [commentsOn, markList, draft, activeId, pinLabel]);
  const placements = usePinHost(commentsOn ? cs.pinMeasurer : null, hostRef, null, targets, rehypePlugins);
  const fileDir = filePath ? filePath.split("/").slice(0, -1).join("/") || null : null;

  // `MarkdownView` is the single real rendering path shared by chat bubbles
  // and the file-preview `.md` pane (requirement 7) — it must be the thing
  // that boots the daemon-synced override sync (GET /settings seed, WS
  // subscription, and the injected `.workspace-markdown-preview` `<style>`
  // block), same as `useTheme()` boots off whichever consumer mounts first.
  // Before this, only `MarkdownStyleSetting.tsx` called `useMarkdownStyle()`,
  // so overrides only ever applied while the Settings → Markdown page itself
  // was open — every other Markdown surface silently rendered theme defaults.
  useMarkdownStyle();

  const rowsByPath = useRowsByPath(worktreeId, external);

  const linkCtx: LinkContext = useMemo(
    () => ({ api, contextId: worktreeId, scope, sessionId, cwd, fileDir, entityNames }),
    [api, worktreeId, scope, sessionId, cwd, fileDir, entityNames],
  );
  // Outside-repo files never get paths auto-linked: their local links stay inert unless they name an artifact.
  const remarkPlugins = api && worktreeId && !external ? REMARK_PLUGINS_LINKIFY : PLUGINS_PLAIN;
  const urlTransform: UrlTransform = renderImage ? chatUrlTransform : linkUrlTransform;

  const markdownComponents = useMemo(() => ({
    pre({ children }: { children?: ReactNode }) {
      return <CodeBlock scroller={Scroller}>{children}</CodeBlock>;
    },
    ...(Scroller
      ? {
          table({ children }: { children?: ReactNode }) {
            return (
              <Scroller label="Table" className="scroll-region--md">
                <table>{children}</table>
              </Scroller>
            );
          },
        }
      : {}),
    code({ className, children, node: _node, ...props }: ComponentPropsWithoutRef<"code"> & { node?: unknown }) {
      return <code className={className} {...props}>{children}</code>;
    },
    img({ src, alt }: ComponentPropsWithoutRef<"img">) {
      if (renderImage) return <>{renderImage({ src, alt })}</>;
      return <MarkdownImage src={src} alt={alt} api={api} worktreeId={worktreeId} scope={scope} fileDir={fileDir} external={external} />;
    },
    a({ href, children }: ComponentPropsWithoutRef<"a">) {
      if (external) {
        return (
          <ExternalLink href={href} worktreeId={worktreeId} fileDir={fileDir} rowsByPath={rowsByPath} ctx={linkCtx} scope={scope}>
            {children}
          </ExternalLink>
        );
      }
      return (
        <MarkdownLink href={href} ctx={linkCtx}>
          {children}
        </MarkdownLink>
      );
    },
  }), [api, worktreeId, scope, fileDir, external, rowsByPath, Scroller, renderImage, linkCtx]);

  // Each block's share of the fade, in its own offsets (finished blocks are exact slices of `source`).
  const blockFresh = useMemo(() => {
    if (!blocks || !fresh || fresh.length === 0) return null;
    let start = 0;
    return blocks.map((b) => {
      const key = freshKey(clipFresh(fresh, start, b.length));
      start += b.length;
      return key;
    });
  }, [blocks, fresh]);
  const freshAll = blockFresh?.join("|") ?? "";
  // Every commit while anything is fresh (a re-render for another reason may re-create a span mid-fade).
  useLayoutEffect(() => {
    if (freshAll) syncFreshAnimations(hostRef.current, motionTokens);
  });

  return (
    <div className="workspace-markdown-preview" ref={hostRef}>
      {blocks && startLine == null ? (
        blocks.map((b, j) => (
          // The "\n" a whole render puts between top-level elements, so the DOM (and copied text) is the same.
          <Fragment key={j}>
            {j > 0 ? "\n" : null}
            <MarkdownBlock
              source={b}
              fresh={blockFresh?.[j] ?? ""}
              findTermsKey={findTermsKey ?? null}
              findTerms={find?.terms ?? null}
              findKey={`${find?.keyPrefix ?? ""}.${j}`}
              components={markdownComponents}
              urlTransform={urlTransform}
              remarkPlugins={remarkPlugins}
            />
          </Fragment>
        ))
      ) : (
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={markdownComponents}
          urlTransform={urlTransform}
        >
          {source}
        </ReactMarkdown>
      )}
      <PinGutter placements={placements} targets={targets} />
    </div>
  );
}

