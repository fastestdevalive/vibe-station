import { useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { getExternalFile, type LspFileRef } from "@/lib/lspApi";
import { ApiError } from "@/api/errors";
import { copyText } from "@/lib/copyText";
import { removeArtifactRow } from "@/components/artifacts/artifactActions";
import { fetchArtifactScope, useArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useArtifactRow, useArtifactSource } from "@/components/artifacts/useArtifactSource";
import { toggleArtifactPin } from "@/components/artifacts/artifactActions";
import {
  ArtifactStatePanel,
  TruncatedBanner,
  panelForReadError,
  type ArtifactPanelState,
} from "@/components/artifacts/ArtifactStatePanels";
import { segmentMarkdownWithLines } from "@/preview/mdSegments";
import { CommentsSplit, CommentsToggleSlot } from "@/components/comments/text/CommentSlots";
import { DockedThread } from "@/components/comments/text/DockedThread";
import { TextCommentsProvider } from "@/components/comments/text/TextCommentsProvider";
import { ReportFrame } from "@/components/browser/ReportFrame";
import { useReportTarget } from "@/components/browser/useReportTarget";
import { SplitTabContext } from "@/lib/splitTabContext";
import { useBrowserLayerStore } from "@/store/browserLayerStore";
import { Banner } from "@/components/ui/Banner";
import { FileStrip, baseNameOf, type FileStripProps } from "@/components/layout/FileStrip";
import { DiffLayoutSwitch } from "@/components/layout/DiffLayoutSwitch";
import type { DetailsTarget } from "@/components/details/detailsStore";
import { useServerStore } from "@/hooks/useServerStore";
import { useTheme } from "@/hooks/useTheme";
import { useWorkspaceStore, contextKey } from "@/hooks/useStore";
import { showFilesTool } from "@/lib/toolsPaneView";
import { useFileWatch, useTreeWatch } from "@/hooks/useSubscription";
import { MarkdownView } from "@/components/preview/MarkdownView";
import { MermaidView } from "@/components/preview/MermaidView";
import { CodeView, type CodeViewHandle, type GutterMarkKind } from "@/components/preview/CodeView";
import { ZoomableMedia } from "@/components/preview/ZoomableMedia";
import { ImageZoomOverlay } from "@/components/preview/ImageZoomOverlay";
import { DiffView } from "@/components/preview/DiffView";
import { HtmlView } from "@/components/preview/HtmlView";
import { HtmlModeToggle, useHtmlPreviewMode } from "@/components/preview/HtmlModeToggle";
import { isHtmlPath } from "@/components/preview/htmlDocument";
import { isImagePath } from "@/lib/imageFile";
import { isVideoPath, videoLocation } from "@/lib/videoFile";
import { VideoPlayer } from "@/components/media/VideoPlayer";
import { CommentableVideo } from "@/components/media/comments/CommentableVideo";
import { attachPinchZoom } from "@/lib/pinchZoom";
import { languageForFilePath } from "@/components/preview/codeHighlight";
import { previewDiffHunks, summarizeDiffLines } from "@/preview/diffParser";
import { PreviewScrollMap } from "@/components/preview/scrollmap/PreviewScrollMap";
import { getShaDiff, setShaDiff, vcsKey } from "@/components/vcs/vcsCacheStore";
import type { EffectiveScrollMap } from "@/components/preview/scrollmap/effectiveScrollMapMode";
import { useFilesCompareBase } from "@/hooks/useDefaultCompare";

/** Decision 6 — bypasses the global store's `activeFilePath`/`diffScopeByWorktree`
 *  slices so a caller outside the Files tab (the VCS commit view) doesn't steal
 *  focus from / clobber whatever the Files tab has open. */
import { usePreviewedPath, type FilePreviewControlled, type FilePreviewTarget } from "@/hooks/usePreviewedPath";
export type { FilePreviewControlled, FilePreviewTarget };

/** How often the plain file view re-checks git for gutter changes (terminal `git add`/`commit`). */
const GUTTER_POLL_MS = 2000;

interface FilePreviewPaneProps {
  api: ApiInstance;
  /** Context id: worktree id (scope="worktree") or project id (scope="project"). */
  worktreeId: string | null;
  scope?: FileScope;
  /** When set, `path`/`scope` come from here instead of the global store
   *  (Decision 6) — used by `VcsPanel`. */
  controlled?: FilePreviewControlled;
  /** A split's file / diff tab: shows this file whatever the global `activeFilePath` is. */
  target?: FilePreviewTarget;
  /** A comment box opened on this file (a preview tab keeps itself). */
  onCommentStart?: () => void;
}

/** Directory part of a path (`/` or `\\` separated); "" when there is none. */
function dirOfPath(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? p.slice(0, i) : "";
}

export function FilePreviewPane({ api, worktreeId, scope: fileScope = "worktree", controlled, target, onCommentStart }: FilePreviewPaneProps) {
  // `shown` is false while this pane is kept mounted behind another split tab.
  const { shown = true, tabId } = useContext(SplitTabContext);
  const [scrollMapDisplay, setScrollMapDisplay] = useState<EffectiveScrollMap | null>(null);
  const pendingLineTarget = useWorkspaceStore((s) => s.pendingLineTarget);
  const peekFile = useWorkspaceStore((s) => s.peekFile);
  const pendingRender = useWorkspaceStore((s) => s.pendingRender);
  const clearPendingRender = useWorkspaceStore((s) => s.clearPendingRender);

  const previewInfo = usePreviewedPath(worktreeId, fileScope, controlled, target);
  const { path, scope, external } = previewInfo;
  const isExternalPeek = Boolean(external);
  const baseSha = useServerStore((s) => s.worktrees.find((w) => w.id === worktreeId)?.baseSha);
  const { defaultBranch, compareBase } = useFilesCompareBase(worktreeId, fileScope);
  // A Vibe's folder is plain: no diffs, review comments, language server or in-app browser target.
  const isVibe = fileScope === "vibe";
  // Artifact seam (plan 8.4): an ABSOLUTE path with no LSP token is only readable through an artifact row, so
  // its bytes come from `getArtifactContent` and every worktree-relative pipeline (watch, gutter, diff, LSP,
  // outline) is off for it. `none` keeps today's behaviour (relative paths, LSP external peeks).
  const artifactSource = useArtifactSource(fileScope, controlled ? null : worktreeId, path, isExternalPeek);
  const artifactSourced = artifactSource.kind !== "none";
  const artifactRow = artifactSource.kind === "artifact" ? artifactSource.row : undefined;
  const artifactRowId = artifactRow?.id ?? null;
  // A plain file preview shows the file's own bytes; a diff scope shows the diff instead.
  const viewScope = artifactSourced ? "none" : scope;
  const browserPathKind = artifactSourced && !artifactRow?.inRepo ? ("artifact" as const) : ("repo" as const);
  const isHtml = !!path && isHtmlPath(path) && viewScope === "none";
  // Refetch signal for the artifact branch: a rewrite, a size change or a missing/ok flip (driven by `artifact:upserted`).
  const artifactStamp = artifactRow ? `${artifactRow.lastWrittenAt}\0${artifactRow.size ?? ""}\0${artifactRow.state}` : null;
  useArtifactScope(api, fileScope, controlled || isExternalPeek ? null : worktreeId);
  // The row behind the strip's pin: an absolute artifact tab, or an in-repo file that is also an artifact.
  const stripRow = useArtifactRow(worktreeId, path, !controlled && !isExternalPeek);
  const externalToken = external?.token;
  const commitSha = controlled?.commitSha;
  const submodule = controlled?.submodule;
  const previewFontScaleGlobal = useWorkspaceStore((s) => s.previewFontScale);
  const previewFontScaleByWorktree = useWorkspaceStore((s) => s.previewFontScaleByWorktree);
  const previewFontScale = (worktreeId ? previewFontScaleByWorktree[worktreeId] : undefined) ?? previewFontScaleGlobal;
  const bumpPreviewFontForWorktree = useWorkspaceStore((s) => s.bumpPreviewFontForWorktree);
  const bumpPreviewFont = useWorkspaceStore((s) => s.bumpPreviewFont);
  const resetPreviewFont = useWorkspaceStore((s) => s.resetPreviewFont);
  const resetPreviewFontForWorktree = useWorkspaceStore((s) => s.resetPreviewFontForWorktree);

  const activeContext = useWorkspaceStore(contextKey);
  const layoutKey = worktreeId ?? activeContext ?? "";
  const canGoBack = useWorkspaceStore((s) => !controlled && !target && (s.backStack[layoutKey]?.length ?? 0) > 0);
  const canGoForward = useWorkspaceStore((s) => !controlled && !target && (s.forwardStack[layoutKey]?.length ?? 0) > 0);
  const openFileTabNew = useWorkspaceStore((s) => s.openFileTabNew);
  const setDiffScopeForWorktree = useWorkspaceStore((s) => s.setDiffScopeForWorktree);
  const navigateBack = useWorkspaceStore((s) => s.navigateBack);
  const navigateForward = useWorkspaceStore((s) => s.navigateForward);

  // The file strip's place for a video's Comment toggle.
  const [videoBarSlot, setVideoBarSlot] = useState<HTMLElement | null>(null);
  // Not on commits, like text comments.
  const videoComments = !controlled && !isVibe && !!worktreeId && !!path && isVideoPath(path) && typeof api.listCommentThreads === "function";

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
      if (e.key === "ArrowLeft" || e.code === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        if (canGoBack) navigateBack(layoutKey);
      } else if (e.key === "ArrowRight" || e.code === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        if (canGoForward) navigateForward(layoutKey);
      }
    }
  };

  const { theme } = useTheme();
  const themeMode = theme;
  const [htmlMode, setHtmlMode] = useHtmlPreviewMode();

  // Identity of the content this pane is currently asked to show. Fetched
  // bodies are stored together with the key they were fetched for and only
  // rendered while that key still matches — so the previous file's markdown
  // is never rendered under the new `path` while the new fetch is in flight.
  // (That mismatch made `MarkdownView` resolve the old file's relative image
  // srcs against the new file's directory: blob URLs were revoked and
  // refetched from paths that don't exist, so images blinked out or 404'd.)
  // A watcher-triggered refetch keeps the same key, so the old body stays on
  // screen until the fresh one lands — no "Loading…" flash on every save.
  const bodyKey =
    worktreeId && path ? `${fileScope}\0${worktreeId}\0${path}\0${scope}\0${commitSha ?? ""}\0${submodule ?? ""}\0${externalToken ?? ""}\0${scope === "branch" ? compareBase : ""}` : null;
  const [loaded, setLoaded] = useState<{ key: string; fileBody: string | null; diffBody: string | null } | null>(null);
  // Artifact-only: text cut by the daemon at 1 MiB, and the panel for a failed/absent read — both keyed to
  // `bodyKey` so a tab switch never shows the previous file's banner or panel.
  const [truncated, setTruncated] = useState<{ key: string; total: number } | null>(null);
  const [artifactFailure, setArtifactFailure] = useState<{ key: string; state: ArtifactPanelState } | null>(null);
  // Cache the last 10 file bodies so switching back to a tab shows content
  // immediately without a loading flash. Without this, bodyKey mismatches
  // loaded.key while the refetch is in flight, fileBody becomes null, the
  // body div shows "Loading…" (tiny scrollHeight), and any scrollTop restore
  // gets clamped to 0 before the real content arrives.
  const contentCacheRef = useRef<Map<string, { fileBody: string | null; diffBody: string | null }>>(new Map());
  const cached = bodyKey ? contentCacheRef.current.get(bodyKey) : undefined;
  const fileBody = loaded?.key === bodyKey ? loaded.fileBody : (cached?.fileBody ?? null);
  const diffBody = loaded?.key === bodyKey ? loaded.diffBody : (cached?.diffBody ?? null);
  // Blob URL for binary image files — fetched separately since images aren't
  // text; rendered via ZoomableMedia instead of CodeView. Stored together with
  // the key it was fetched for (mirrors `bodyKey` above) so a watcher-triggered
  // refetch keeps the current blob on screen until the fresh one lands.
  const imageKey =
    worktreeId && path && isImagePath(path) ? `${fileScope}\0${worktreeId}\0${path}\0${submodule ?? ""}` : null;
  const [imageBlob, setImageBlob] = useState<{ key: string; url: string } | null>(null);
  const imageBlobUrl = imageBlob && imageBlob.key === imageKey ? imageBlob.url : null;
  const [imageFullscreen, setImageFullscreen] = useState(false);
  const gutterSigRef = useRef<string | null>(null);
  const [gutterMarks, setGutterMarks] = useState<Map<number, ReadonlySet<GutterMarkKind>> | null>(null);
  const { lastChanged } = useFileWatch(api, worktreeId, isExternalPeek || artifactSourced ? null : path, fileScope);
  // Cheap insurance for directory-level rename-replace events (Phase 1's
  // watchFile() watches the parent dir): a tree-level change to this
  // worktree also nudges the fetch effect, even if the per-file watcher
  // missed the exact rename. Additive only — does not change either hook's
  // contract (Phase 7, Requirement 5).
  const { lastChanged: treeLastChanged } = useTreeWatch(api, artifactSourced ? null : worktreeId, fileScope);

  // Catch-up refetch on a WS reconnect (Phase 4 of the file-watch leak fix):
  // while a file is open and the user doesn't navigate away, the ONLY thing
  // that refreshes it is a `file:changed` push — and that watcher (and the
  // whole daemon-side per-connection watch state) is lost on a socket drop.
  // The client replays the watch on reconnect, but that only resumes LIVE
  // updates going forward; it never fetches what changed DURING the
  // disconnected window.
  //
  // Listens for `ws:open` (client.ts's own dedicated "a fresh handshake
  // landed, refetch anything that might have drifted" event —
  // `useServerSync.ts`/`modesStore.ts` already use it the same way) rather
  // than raw connection-state transitions: `ws:open` is emitted only AFTER
  // client.ts has already replayed `file:watch`/`tree:watch` for this
  // connection (`client.ts`'s `onopen` handler sends the replay, THEN emits
  // `ws:open`). Subscribing to the raw "online" transition instead (the
  // first version of this fix did) races ahead of that replay — the daemon
  // hasn't re-established its watch yet when the catch-up fetch fires, so an
  // edit landing in that narrow window is missed by both the fetch and the
  // not-yet-live watch.
  //
  // `ws:open` also fires on the very first connect, not just reconnects —
  // skip that one (`seenFirstOpen`) since the mount-time fetch below already
  // covers it. A pane mounted while already online has no first connect to
  // skip: its next open is a real reconnect.
  const [reconnectTick, setReconnectTick] = useState(0);
  const seenFirstOpenRef = useRef(api.getConnectionState() === "online");
  useEffect(() => {
    return api.on("ws:open", () => {
      if (!seenFirstOpenRef.current) {
        seenFirstOpenRef.current = true;
        return;
      }
      setReconnectTick((t) => t + 1);
    });
  }, [api]);

  // Bug 7: gutter marks must follow `git add`/`git commit`/`git checkout` run in
  // a terminal. .git is hard-ignored by the file watcher and no WS event fires
  // for those operations (vcs:status / worktree:updated only fire on worktree
  // CRUD), so poll while the plain file view is visible. The fetch effect skips
  // the state update when the marks are unchanged, so an idle poll is inert.
  const [vcsTick, setVcsTick] = useState(0);
  // The marks follow the Files header's Local/Branch option (`treeScope`):
  // HEAD-relative for local, base-branch-fork-relative for branch. Project
  // (direct-session) scope has no base branch, so it is always local.
  const treeScopeRaw = useWorkspaceStore((s) => (worktreeId ? s.treeScopeByWorktree[worktreeId] : undefined));
  const gutterScope: "local" | "branch" = fileScope === "worktree" && treeScopeRaw === "branch" ? "branch" : "local";
  const gutterBase = gutterScope === "branch" ? compareBase : "base";
  // `fileScope:worktreeId:path:gutterScope:gutterBase` whose gutter fetch 404'd (or 422'd:
  // no resolvable branch base) — the file doesn't
  // exist in this context, so stop polling it until the path changes (L7).
  const [gutterMissingKey, setGutterMissingKey] = useState<string | null>(null);
  const gutterKey = worktreeId && path ? `${fileScope}:${worktreeId}:${path}:${gutterScope}:${gutterBase}` : null;
  const gutterMissing = gutterKey != null && gutterMissingKey === gutterKey;
  useEffect(() => {
    if (!shown || !worktreeId || !path || scope !== "none" || gutterMissing || artifactSourced || isVibe || isVideoPath(path)) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") setVcsTick((t) => t + 1);
    }, GUTTER_POLL_MS);
    return () => clearInterval(id);
  }, [shown, worktreeId, path, scope, gutterMissing, artifactSourced]);

  // Keyed to `bodyKey` like `loaded`: a refetch of the SAME file (watcher, reconnect) must not blank the
  // error while it is in flight, and a failed refetch must not replace content that is on screen. Clearing
  // on every refetch start and setting the raw browser error on every failure made the pane strobe between
  // the file and "Failed to fetch" whenever refetches failed in a row (worktree churn, a flaky link).
  const [errorState, setError] = useState<{ key: string; text: string } | null>(null);
  const error = errorState && errorState.key === bodyKey ? errorState.text : null;
  // Keyed for the same reason: an unkeyed flag reset on every refetch start showed the cached body between
  // two 422s of the same file, and leaked the previous file's "too large" into the next file's first render.
  const [tooLargeKey, setTooLargeKey] = useState<string | null>(null);
  const tooLarge = bodyKey != null && tooLargeKey === bodyKey;
  // Whether `bodyKey` has a body (fresh or cached) — read by the fetch effect's failure path.
  const shownKeyRef = useRef<string | null>(null);
  shownKeyRef.current = bodyKey && (loaded?.key === bodyKey || cached) ? bodyKey : null;
  const [artifactRemoveError, setArtifactRemoveError] = useState<{ path: string; text: string } | null>(null);

  useEffect(() => {
    // An artifact path whose row is not (yet) known fetches nothing: `loading` waits for the list, `evicted`
    // renders its panel. Images are fetched by the blob effect below.
    if (!bodyKey || !worktreeId || !path || isImagePath(path) || isVideoPath(path) || artifactSource.kind === "loading" || artifactSource.kind === "evicted" || artifactSource.kind === "error") {
      setLoaded(null);
      setError(null);
      setTooLargeKey(null);
      return;
    }
    // `getFile` has no `submodule` query param, so a submodule-relative path
    // must be root-joined against the worktree root; `getDiff` takes
    // `submodule` separately and keeps the submodule-relative path.
    const rootedPath = submodule && path ? `${submodule}/${path}` : path;
    let cancelled = false;
    const fail = (text: string) => setError({ key: bodyKey, text });
    void (async () => {
      try {
        if (artifactRowId) {
          // Artifact branch (before the scope branches): the one hardened read path. A refetch keeps the same
          // `bodyKey`, so the old body stays on screen until the fresh one lands (no Loading flash).
          const content = await api.getArtifactContent(artifactRowId);
          if (cancelled) return;
          if (content.kind === "text") {
            setLoaded({ key: bodyKey, fileBody: content.body, diffBody: null });
            setTruncated(content.truncatedTotal != null ? { key: bodyKey, total: content.truncatedTotal } : null);
            setArtifactFailure(null);
          } else {
            fail("Unexpected image content for a text file");
            return;
          }
        } else if (isExternalPeek && externalToken) {
          const text = await getExternalFile(api, fileScope, worktreeId, externalToken);
          if (!cancelled) setLoaded({ key: bodyKey, fileBody: text, diffBody: null });
        } else if (scope === "none") {
          // Decision 4: plain preview also fetches the local diff (best-effort
          // — an untracked/non-git file must not block the plain preview) so
          // it can show the same diff-stat + scope toggle diff mode has.
          // `GET /projects/:id/diff/*path?scope=local` exists for project
          // scope too (same as worktree scope) — no reason to skip it here;
          // without this fetch, diffStats fell back to
          // syntheticUntrackedHunks(fileBody), which shows every file as if
          // it were entirely new ("+N −0") regardless of its real git status.
          const [text, d] = await Promise.all([
            api.getFile(worktreeId, rootedPath, fileScope),
            isVibe ? null : api.getDiff(worktreeId, path, "local", undefined, fileScope, submodule).catch(() => null),
          ]);
          if (!cancelled) setLoaded({ key: bodyKey, fileBody: text, diffBody: d });
        } else if (scope === "local") {
          const [text, d] = await Promise.all([
            api.getFile(worktreeId, rootedPath, fileScope),
            api.getDiff(worktreeId, path, "local", undefined, fileScope, submodule),
          ]);
          if (!cancelled) setLoaded({ key: bodyKey, fileBody: text, diffBody: d });
        } else if (scope === "branch") {
          // Decision 7: `git diff <baseSha> -- <path>` already diffs the base
          // SHA against the working tree, i.e. the same content `getFile`
          // serves from disk — so branch scope can fetch file content
          // unconditionally, exactly like local scope, no new endpoint.
          const [text, d] = await Promise.all([
            api.getFile(worktreeId, rootedPath, fileScope),
            api.getDiff(worktreeId, path, "branch", undefined, fileScope, submodule, compareBase),
          ]);
          if (!cancelled) setLoaded({ key: bodyKey, fileBody: text, diffBody: d });
        } else {
          // scope === "commit" — a single commit's diff against its parent
          // (or the empty tree for a root commit). No plain file content:
          // the commit view is diff-only, same as branch scope used to be.
          // A full-length commit SHA is immutable: its per-file diff is reused from the per-sha cache.
          const shaKey = vcsKey(fileScope, worktreeId, submodule);
          const cachedDiff = commitSha ? getShaDiff(shaKey, commitSha, path) : undefined;
          const d = cachedDiff ?? (await api.getDiff(worktreeId, path, "commit", commitSha, fileScope, submodule));
          if (commitSha && cachedDiff === undefined) setShaDiff(shaKey, commitSha, path, d);
          if (!cancelled) setLoaded({ key: bodyKey, fileBody: null, diffBody: d });
        }
        if (!cancelled) {
          setError(null);
          setTooLargeKey(null);
        }
      } catch (e) {
        const panel = artifactRowId ? panelForReadError(e) : null;
        if (panel) {
          if (!cancelled) {
            setArtifactFailure({ key: bodyKey, state: panel });
            setLoaded(null);
          }
        } else if (e instanceof ApiError && e.status === 422) {
          if (!cancelled) {
            setTooLargeKey(bodyKey);
            setLoaded(null);
          }
        } else if (e instanceof ApiError && e.status === 404) {
          // A comment's file can be gone (deleted, renamed): say so plainly instead of the daemon's raw text.
          if (!cancelled) fail("File not found");
        } else if (!cancelled) {
          if (shownKeyRef.current === bodyKey) {
            // A transient failure (network, proxy, 5xx) of a REFETCH: keep the last good content. The next
            // watcher event or `ws:open` refetches; a gone file still reports 404 above. Leaves `error` alone:
            // a "File not found" already on screen must not flip back to the stale body.
            console.warn(`[vst] preview refetch failed, keeping last content: ${e instanceof Error ? e.message : String(e)}`);
          } else {
            fail(e instanceof Error ? e.message : "Failed to load");
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, bodyKey, worktreeId, path, scope, compareBase, fileScope, lastChanged, treeLastChanged, commitSha, reconnectTick, submodule, artifactSource.kind, artifactRowId, artifactStamp]);

  // Populate the content cache whenever a fresh load completes.
  useEffect(() => {
    if (!loaded || !bodyKey || loaded.key !== bodyKey) return;
    const cache = contentCacheRef.current;
    // Delete before re-inserting so Map insertion order stays LRU (most-recently
    // used at the end) rather than always FIFO from first-seen.
    cache.delete(bodyKey);
    cache.set(bodyKey, { fileBody: loaded.fileBody, diffBody: loaded.diffBody });
    if (cache.size > 10) {
      const oldest = cache.keys().next().value;
      if (oldest != null) cache.delete(oldest);
    }
  }, [loaded, bodyKey]);

  // Binary image files: fetch as a blob (not text) for ZoomableMedia. Gated on
  // the path being an image + a context id existing. The blob is keyed by
  // (fileScope, worktreeId, path); a watcher-triggered refetch keeps the same
  // key, so the current blob stays on screen and any open fullscreen overlay
  // stays open until the fresh blob lands (mirrors `bodyKey` for text).
  const imageKeyRef = useRef<string | null>(imageKey);
  useEffect(() => {
    if (imageKeyRef.current === imageKey) return;
    // Only when the image identity changes (switching files) do we revoke the
    // old blob and close any open fullscreen overlay.
    setImageFullscreen(false);
    setImageBlob((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
    imageKeyRef.current = imageKey;
  }, [imageKey]);

  useEffect(() => {
    if (!worktreeId || !path || !imageKey || artifactSource.kind === "loading" || artifactSource.kind === "evicted" || artifactSource.kind === "error") return;
    // Image blobs have no `submodule` param — root-join against the worktree
    // root so a submodule-relative image path resolves (see the fetch effect).
    const rootedPath = submodule && path ? `${submodule}/${path}` : path;
    let cancelled = false;
    const blobPromise = artifactRowId
      ? api.getArtifactContent(artifactRowId).then((c) => {
          if (c.kind !== "image") throw new Error("Unexpected text content for an image");
          return c.blob;
        })
      : api.getFileBlob(worktreeId, rootedPath, fileScope);
    blobPromise
      .then((blob) => {
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        setImageBlob((prev) => {
          if (prev && prev.key === imageKey) URL.revokeObjectURL(prev.url);
          return { key: imageKey, url };
        });
        if (artifactRowId && bodyKey) setArtifactFailure((f) => (f?.key === bodyKey ? null : f));
      })
      .catch((e: unknown) => {
        // image not found — render the loading/empty state; an artifact image shows its state panel instead
        const panel = artifactRowId ? panelForReadError(e) : null;
        if (!cancelled && panel && bodyKey) setArtifactFailure({ key: bodyKey, state: panel });
      });
    return () => {
      cancelled = true;
    };
  }, [api, worktreeId, path, fileScope, imageKey, bodyKey, lastChanged, treeLastChanged, reconnectTick, submodule, artifactSource.kind, artifactRowId, artifactStamp]);

  // Fetch gutter marks (git add/modify/delete annotations) when viewing a plain
  // file in working-tree scope. Only scope="none" supports gutter marks; other
  // scopes show a diff view which already has its own add/remove line coloring.
  useEffect(() => {
    if (!worktreeId || !path || scope !== "none" || artifactSourced || isVibe || isVideoPath(path)) {
      gutterSigRef.current = null;
      setGutterMarks(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.getGutter(worktreeId, path, undefined, fileScope, gutterScope, gutterBase);
        if (cancelled) return;
        const marks = new Map<number, Set<GutterMarkKind>>();
        const addMark = (lineNum: number, kind: GutterMarkKind) => {
          let set = marks.get(lineNum);
          if (!set) {
            set = new Set();
            marks.set(lineNum, set);
          }
          set.add(kind);
        };
        // Added lines: directly map each line number
        for (const lineNum of result.added) {
          addMark(lineNum, "added");
        }
        // Modified lines: directly map each line number
        for (const lineNum of result.modified) {
          addMark(lineNum, "modified");
        }
        // Deleted lines: map each line number to the "deleted" wedge. `0` is
        // the backend's sentinel for "deletion occurred before line 1" (see
        // Decision 3) — CodeView renders lines 1..N, so map `0` to line 1 with
        // the "deleted-top" variant to render at the top edge of line 1.
        for (const lineNum of result.deleted) {
          if (lineNum === 0) {
            addMark(1, "deleted-top");
          } else {
            addMark(lineNum, "deleted");
          }
        }
        // Keep the previous Map when nothing changed so polling doesn't
        // re-render / re-decorate the code view every tick.
        const sig = JSON.stringify([result.added, result.modified, result.deleted]);
        if (sig === gutterSigRef.current) return;
        gutterSigRef.current = sig;
        setGutterMarks(marks);
      } catch (e) {
        // Silently ignore errors (e.g., file not tracked, permission denied)
        gutterSigRef.current = null;
        setGutterMarks(null);
        if (!cancelled && e instanceof ApiError && (e.status === 404 || e.status === 422)) {
          setGutterMissingKey(`${fileScope}:${worktreeId}:${path}:${gutterScope}:${gutterBase}`);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, worktreeId, path, scope, fileScope, lastChanged, treeLastChanged, reconnectTick, vcsTick, commitSha, gutterScope, gutterBase, artifactSourced]);

  // ── Scroll persistence ────────────────────────────────────────────────
  // Why a callback ref instead of useEffect: fullscreen toggling moves the
  // pane between two parents in the layout tree (Panel ↔ fullscreenOverlay),
  // which remounts FilePreviewPane. We need to restore the scrollTop the
  // moment the new body element attaches, before the user perceives a jump.
  // Effect-based restore relied on RAF + content load timing and was racy.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollKey = worktreeId && path ? `${worktreeId}:${path}` : null;
  const pinchCleanupRef = useRef<(() => void) | null>(null);

  // Phase 3 — virtual-mode scroll element + CodeView imperative handle.
  // `scrollEl` is held in STATE (not a ref) so that when the body element
  // attaches, FilePreviewPane re-renders and CodeView re-initialises its
  // virtualizer with a non-null scroller immediately (Decision 9). The
  // `scrollElRef` object identity changes with the element, which is what
  // triggers CodeView's re-render.
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const scrollElRef = useMemo(() => ({ current: scrollEl }), [scrollEl]);
  const codeViewRef = useRef<CodeViewHandle | null>(null);
  // Bumped by CodeView's `onRevealReady` once a jump-to-line target row is
  // mounted + scrolled in virtual mode, so the jump effect below re-runs and
  // finds (and highlights) the row that is now guaranteed in the DOM.
  const [revealKey, setRevealKey] = useState(0);
  const virtualRevealedKeyRef = useRef<string | null>(null);

  // Line-jump highlight: briefly marks the target row so a jump to a line
  // already on screen (no visible scroll) still reads as "something
  // happened", and a jump that does scroll still shows exactly which row is
  // the target once it stops moving.
  const HIGHLIGHT_MS = 5_000;
  const highlightedElRef = useRef<HTMLElement | null>(null);
  /** The other rows/blocks of a line range flashed with the start row. */
  const rangeElsRef = useRef<HTMLElement[]>([]);
  const [flashRange, setFlashRange] = useState<{ line: number; endLine: number } | null>(null);
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearHighlight = useCallback(() => {
    if (highlightTimeoutRef.current != null) {
      clearTimeout(highlightTimeoutRef.current);
      highlightTimeoutRef.current = null;
    }
    setFlashRange(null);
    highlightedElRef.current?.classList.remove("workspace-line-highlight");
    highlightedElRef.current = null;
    for (const el of rangeElsRef.current) el.classList.remove("workspace-line-highlight");
    rangeElsRef.current = [];
  }, []);
  useEffect(() => clearHighlight, [clearHighlight]);

  // ── One effectiveLine / consumed-tracking mechanism for scroll-to-line (B2) ──
  // A line-jump can come from EITHER `pendingLineTarget` (a committed open via
  // setActiveFilePathAtLine) OR `peekFile` (a live peek while arrowing through
  // search results) — both now carry their OWN `worktreeId`/`path`, so "does
  // this target still apply to the file on screen" is a direct field
  // comparison, same shape for both sources. (Previously only `peekFile` had
  // this; `pendingFileLine` was a bare number with the path tracked
  // separately via a ref that had to be captured/compared by hand — see the
  // git history of this block for that older, more error-prone version.)
  //
  // `lastScrolledKeyRef` holds ONLY the single last `path#line` actually
  // scrolled to (an accumulating Set would never forget a visited line and so
  // break the ordinary "arrow back UP to an already-visited line" case — the
  // Set would still hold `path#10` so re-visiting it would never re-scroll).
  // A line is "already handled, don't re-fire" only when the current request
  // key EXACTLY equals the last key we scrolled to: an unrelated re-render
  // that leaves the request key unchanged (raw-markdown toggle, watcher
  // refetch) is suppressed, but a request whose key changed away and came
  // back (cursor moved off the line and back) re-scrolls.
  //
  // Neither source is nulled once consumed (scroll-once is enforced purely by
  // `lastScrolledKeyRef`, not by clearing the store) — so the target/match
  // highlight below stays visible for as long as the user is looking at that
  // exact file, not just for the instant of the scroll.
  const lastScrolledKeyRef = useRef<string | null>(null);
  // Bumped by the interactive `DiffView` child's `onRevealReady` once it has
  // finished auto-expanding a collapsed hunk for a jump-to-line target
  // (diff-view-shortcuts CUJ 1, plan-review addition) — added to the
  // scroll-to-line effect's dependency array below so that effect re-runs,
  // and actually finds the now-rendered row, only AFTER the expand commits
  // instead of racing the DOM with an immediate `querySelector`.
  const [hunksVersion, setHunksVersion] = useState(0);
  const peekActive =
    !!peekFile && peekFile.worktreeId === worktreeId && peekFile.path === path;
  const pendingActive =
    !!pendingLineTarget && pendingLineTarget.worktreeId === worktreeId && pendingLineTarget.path === path;
  const effectiveTarget = peekActive ? peekFile : pendingActive ? pendingLineTarget : null;
  // A line past EOF clamps to the last line (else the jump would stay pending forever).
  const fileLineCount = useMemo(() => {
    if (fileBody == null) return null;
    let count = 1;
    for (let i = 0; i < fileBody.length; i++) {
      if (fileBody.charCodeAt(i) === 10) count++;
    }
    return count;
  }, [fileBody]);
  const clampLine = (n: number) => (fileLineCount != null ? Math.max(1, Math.min(n, fileLineCount)) : n);
  const effectiveLine = effectiveTarget ? clampLine(effectiveTarget.line) : null;
  const effectiveEndLine =
    effectiveTarget?.endLine != null && effectiveLine != null && clampLine(effectiveTarget.endLine) > effectiveLine
      ? clampLine(effectiveTarget.endLine)
      : null;
  const effectiveMatchText = effectiveTarget ? effectiveTarget.matchText : null;
  const effectiveColumn = effectiveTarget?.column ?? null;
  const effectiveEndColumn = effectiveTarget?.endColumn ?? null;
  // The jump nonce (`seq`) is part of the key: re-clicking the same
  // reference/outline row after manually scrolling away is a new jump and
  // must scroll back, even though path+line are unchanged (L5).
  const effectiveLineKey =
    effectiveLine != null ? `${path}#${effectiveLine}${effectiveEndLine != null ? `-${effectiveEndLine}` : ""}#${effectiveTarget?.seq ?? ""}` : null;
  // Decision 11 — a search/LSP line-jump on an HTML file defaults to Source;
  // clicking Rendered sets the override so the user stays in control.
  const [renderOverrideKey, setRenderOverrideKey] = useState<string | null>(null);
  const lineIsConsumed = effectiveLineKey == null || lastScrolledKeyRef.current === effectiveLineKey;

  // An agent opening this report asks for Rendered without forcing Source.
  const renderRequest =
    pendingRender && worktreeId && pendingRender.scopeId === worktreeId && pendingRender.path === path
      ? pendingRender
      : null;
  /** The last open of this report, kept after the request is consumed. */
  const [openSeq, setOpenSeq] = useState<number | undefined>(undefined);
  const htmlForcedSource =
    effectiveLineKey != null && renderOverrideKey !== effectiveLineKey && !(isHtml && renderRequest);
  const htmlRendered = isHtml && htmlMode === "rendered" && !htmlForcedSource;
  useEffect(() => {
    if (!isHtml || !renderRequest) return;
    setHtmlMode("rendered");
    setRenderOverrideKey(effectiveLineKey);
    setOpenSeq(renderRequest.seq);
    clearPendingRender(renderRequest.seq);
  }, [isHtml, renderRequest, effectiveLineKey, setHtmlMode, clearPendingRender]);

  // In-app browser target for a live Rendered HTML file: loaded from the separate listener origin.
  const browserTargetKey =
    htmlRendered && worktreeId && path && !isExternalPeek && !isVibe
      ? `${fileScope}\0${worktreeId}\0${path}\0${browserPathKind}`
      : null;
  const report = useReportTarget({
    api,
    targetKey: browserTargetKey,
    scopeKind: fileScope,
    scopeId: worktreeId,
    path,
    pathKind: browserPathKind,
    changeSignal: `${String(lastChanged)}\0${String(treeLastChanged)}\0${artifactStamp ?? ""}`,
  });
  const frameTarget = report.target;
  // A Vibe report renders in the script-less view, as a fallback does but without the notice.
  const htmlFallbackShown = isHtml && htmlRendered && (isVibe || report.createFailed || report.unreachable);
  /** The live report frame has its own Comment button and list. */
  const frameCommenting = htmlRendered && !!frameTarget && !htmlFallbackShown;
  useEffect(() => {
    if (!tabId || !frameCommenting) return undefined;
    useBrowserLayerStore.getState().setFramed(tabId, true);
    return () => useBrowserLayerStore.getState().setFramed(tabId, false);
  }, [tabId, frameCommenting]);

  // Restore scroll the instant the body element mounts. Stored value comes
  // from the global store, kept fresh by the rAF-throttled onScroll handler.
  // Skip restore while an *unconsumed* line-jump (from either source) is
  // pending — that takes precedence.
  //
  // Also (re)attaches two-finger-pinch-to-zoom (touch + trackpad) on the same
  // element — native listeners, not JSX props, because they need
  // `{ passive: false }` to preventDefault() the browser/OS's own pinch-zoom
  // (see `lib/pinchZoom.ts`).
  const setBodyRef = useCallback(
    (el: HTMLDivElement | null) => {
      pinchCleanupRef.current?.();
      pinchCleanupRef.current = null;
      bodyRef.current = el;
      setScrollEl(el);
      if (el && scrollKey && lineIsConsumed) {
        const saved = useWorkspaceStore.getState().fileScrollByKey[scrollKey];
        // Virtual mode restores via scrollToLine ({lineIndex,offsetInRow}); the
        // content-load effect below handles it after rows are measured.
        const isVirtual = codeViewRef.current?.isVirtualized?.() ?? false;
        if (saved != null && !isVirtual && typeof saved === "number") el.scrollTop = saved;
      }
      if (el) {
        pinchCleanupRef.current = attachPinchZoom(el, (delta) => {
          if (worktreeId) bumpPreviewFontForWorktree(worktreeId, delta);
          else bumpPreviewFont(delta);
        });
      }
    },
    [scrollKey, lineIsConsumed, worktreeId, bumpPreviewFontForWorktree, bumpPreviewFont],
  );

  useEffect(() => () => pinchCleanupRef.current?.(), []);

  // rAF-throttle persistence so a fast scroll doesn't fire setFileScroll
  // (and the persist middleware's localStorage write) hundreds of times.
  const scrollRafRef = useRef<number | null>(null);
  const handleScroll = useCallback(() => {
    if (scrollRafRef.current != null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (worktreeId && path && bodyRef.current) {
        const cv = codeViewRef.current;
        // In virtual mode, persist {lineIndex, offsetInRow} so sub-row scroll
        // precision survives a remount (Decision 8 / B6).
        const firstVisible = cv?.getFirstVisibleLine?.();
        const value = firstVisible ?? bodyRef.current.scrollTop;
        useWorkspaceStore.getState().setFileScroll(worktreeId, path, value);
      }
    });
  }, [worktreeId, path]);

  useEffect(
    () => () => {
      if (scrollRafRef.current != null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    },
    [],
  );

  // Re-apply scroll when content loads on the same body node (switching files
  // doesn't remount the div; only the children change). Without this, the
  // pre-content-load scrollTop assignment in setBodyRef gets clamped against
  // the OLD content's scrollHeight.
  useEffect(() => {
    if (!bodyRef.current || !scrollKey || !lineIsConsumed) return;
    const saved = useWorkspaceStore.getState().fileScrollByKey[scrollKey];
    if (saved == null) return;
    const cv = codeViewRef.current;
    if (cv?.isVirtualized?.()) {
      // Virtual mode: saved is {lineIndex, offsetInRow}; fall back to line 0 for
      // old persisted plain-number values.
      if (typeof saved === "object") {
        cv.scrollToLine(saved.lineIndex, saved.offsetInRow);
      } else {
        cv.scrollToLine(0, 0);
      }
    } else if (typeof saved === "number") {
      bodyRef.current.scrollTop = saved;
    }
  // `scrollEl` so a virtual CodeView mounted from a cached body (scroller not
  // yet resolved when this first ran) gets its restore once the scroller exists.
  }, [fileBody, diffBody, scrollKey, lineIsConsumed, scrollEl]);

  // Scroll to the effective line once its target line element exists, then
  // mark it consumed. Deliberately does NOT clear on a "not found YET"
  // outcome — only records the scroll once it actually happens. `scope` is a
  // dependency so switching into a different renderer gives this effect
  // another chance instead of the jump-to-line intent being silently and
  // permanently dropped. No stale-path handling needed here — both
  // `peekActive`/`pendingActive` already gate `effectiveLine` on the target's
  // own path matching the current `path`, so a target for a different file
  // simply resolves `effectiveLine` to `null` and this effect no-ops.
  //
  // Both CodeView and DiffView tag their per-line row with `data-line`
  // (CodeView: the file's own line number; DiffView: the NEW-side line
  // number, i.e. the line as it exists now — a removed-only line has none).
  // Matching on that attribute instead of parsing gutter text works
  // regardless of which renderer is on screen — a plain `.workspace-code-line`
  // gutter-text match only ever matched CodeView, so any file with diff mode
  // on (DiffView's `.diff-line`/`.diff-gutter` markup) never scrolled at all.
  useEffect(() => {
    if (effectiveLine === null || effectiveLineKey == null || !bodyRef.current) return;
    // Already scrolled to this exact key — don't re-fire and yank the user's
    // scroll on an unrelated re-render (watcher refetch, etc.) (B2). Re-arming
    // to the SAME key away-and-back re-scrolls only when the key itself
    // changed in between (B-2).
    if (lineIsConsumed) return;
    if (!fileBody) return; // still loading this file's content
    const isVirtual = codeViewRef.current?.isVirtualized?.() ?? false;
    if (isVirtual && virtualRevealedKeyRef.current !== effectiveLineKey) return;
    let targetElement = bodyRef.current.querySelector<HTMLElement>(`[data-line="${effectiveLine}"]`);
    // Rendered markdown has no `data-line`, only `data-sl`/`data-el` blocks: flash the
    // innermost blocks overlapping the range (block granularity), scroll to the first.
    let blockEls: HTMLElement[] = [];
    if (!targetElement) {
      const hi = effectiveEndLine ?? effectiveLine;
      const overlapping = Array.from(bodyRef.current.querySelectorAll<HTMLElement>("[data-sl]")).filter((el) => {
        const sl = Number(el.dataset.sl);
        const el2 = Number(el.dataset.el);
        return sl <= hi && el2 >= effectiveLine;
      });
      blockEls = overlapping.filter((el) => !overlapping.some((o) => o !== el && el.contains(o)));
      targetElement = blockEls[0] ?? null;
    }
    if (targetElement) {
      // Virtual mode: CodeView's `onRevealReady`/`scrollToIndex` is the sole
      // scroller (pixels are meaningless before rows are measured), so this
      // effect only adds the highlight class and persists position — it does
      // NOT call `scrollIntoView`. `revealKey` re-runs this effect after the
      // target row is mounted and scrolled into view.
      if (!isVirtual) {
        // `block: "center"` measures against the pane's own current scroll
        // container, so it already centers relative to whatever height is
        // available right now (a resized pane, a collapsed panel, etc. all
        // just work — no fixed pixel math needed here).
        targetElement.scrollIntoView({ block: "center" });
      }
      // A column-pinned jump marks the exact token (CodeView renders the
      // mark in the same commit as the target row, in virtual mode too) — bring THAT into view horizontally too, so
      // a reference far right on a long line isn't left off-screen.
      const tokenMark = targetElement.querySelector<HTMLElement>(".workspace-code-match");
      tokenMark?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      clearHighlight();
      if (codeViewRef.current) {
        setFlashRange({ line: effectiveLine, endLine: effectiveEndLine ?? effectiveLine });
      } else {
        targetElement.classList.add("workspace-line-highlight");
        highlightedElRef.current = targetElement;
        // The rest of the range: DiffView rows or the other overlapping markdown blocks.
        const rest: HTMLElement[] = blockEls.slice(1);
        if (blockEls.length === 0 && effectiveEndLine != null) {
          for (let l = effectiveLine + 1; l <= effectiveEndLine; l++) {
            const row = bodyRef.current.querySelector<HTMLElement>(`[data-line="${l}"]`);
            if (row) rest.push(row);
          }
        }
        for (const el of rest) el.classList.add("workspace-line-highlight");
        rangeElsRef.current = rest;
      }
      highlightTimeoutRef.current = setTimeout(clearHighlight, HIGHLIGHT_MS);
      // Persist the NEW position immediately, synchronously. Without this,
      // marking the key consumed below re-renders with `lineIsConsumed` true,
      // which makes the "re-apply scroll on content load" effect just above
      // stop skipping itself and restore `scrollTop` from the STALE value it
      // last saved (from before this jump) — visibly snapping straight back
      // to wherever the file was scrolled before, as if the jump never
      // happened. `handleScroll`'s own rAF-throttled save would fix this too,
      // but only a frame late — after that effect has already stomped it.
      if (worktreeId && scrollKey && path) {
        const value = isVirtual
          ? { lineIndex: effectiveLine - 1, offsetInRow: -Math.round(bodyRef.current.clientHeight / 2) }
          : (bodyRef.current.scrollTop as number);
        useWorkspaceStore.getState().setFileScroll(worktreeId, path, value);
      }
      lastScrolledKeyRef.current = effectiveLineKey;
    }
    // else: leave effectiveLine pending — no matching line element exists in
    // the CURRENT render (e.g. rendered Markdown, or a line outside every
    // diff hunk while diff mode is on), but one may appear on a later render
    // of this same file (diff mode toggled off, etc.).
    // `lineIsConsumed` (read above) is derived from `lastScrolledKeyRef` (a
    // ref, not state/props) fresh on every render; it can't itself trigger a
    // re-render, so listing it below would not change when this effect
    // fires — only `effectiveLineKey` changing (already listed) can.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveLine, effectiveEndLine, effectiveLineKey, fileBody, scope, worktreeId, scrollKey, clearHighlight, hunksVersion, revealKey]);
  // ─────────────────────────────────────────────────────────────────────

  // One derivation of the diff hunks (DiffView's rule), shared by the diff-stat
  // and the scroll map.
  // A Vibe's folder has no git: no diff, and so no whole-file-added counter.
  const previewHunks = useMemo(() => (isVibe ? [] : previewDiffHunks(diffBody ?? "", fileBody ?? undefined)), [isVibe, diffBody, fileBody]);

  const diffStats = useMemo(() => {
    // Decision 4 (9.4): plain mode (`"none"`) also computes a diff-stat from
    // the same local-diff fetch diff/branch mode already use. `DiffScope` is
    // `"local" | "branch" | "none" | "commit"` — every value is handled here,
    // so there is no scope left to early-return `null` for.
    if (previewHunks.length === 0) return null;
    return summarizeDiffLines(previewHunks);
  }, [previewHunks]);

  // Memoized so the 2s gutter poll's re-renders don't give CodeView a new
  // `lspFileRef` object identity every tick — CodeView's file-switch effect
  // is keyed on it, and a fresh identity every 2s cancels in-flight
  // go-to-def/hover requests and closes pickers/tooltips every poll.
  // No LSP at all for an artifact-sourced path: an absolute path is not a workspace path (the daemon would
  // refuse it) and the artifact reader serves bytes only.
  const lspFileRef: LspFileRef | undefined = useMemo(
    () =>
      artifactSourced || isVibe
        ? undefined
        : external
          ? { kind: "external", token: external.token }
          : { kind: "workspace", path: path! },
    [external, path, artifactSourced, isVibe]
  );

  // No worktree context (e.g. nothing selected yet). The dashboard has its own
  // route now, so this is a plain empty state — never dashboard/kanban content.
  if (!worktreeId) {
    return (
      <div className="pane pane-stack">
        <div className="empty-state">No worktree selected</div>
      </div>
    );
  }

  // Rendered markdown is always Sans (`.preview-body` isolates it from the
  // interface font), so it uses the fixed 14px sans body size; code and other
  // previews (and markdown shown as a diff) keep the 13px UI base.
  // Diff scopes make no sense for artifact-sourced paths (no git baseline): render them as a plain view.
  const previewBaseSize =
    path?.endsWith(".md") && !(viewScope === "local" || viewScope === "branch" || viewScope === "commit")
      ? "var(--fs-body-sans)"
      : "var(--font-size-base)";
  const previewScaleStyle: CSSProperties = {
    fontSize: `calc(${previewBaseSize} * ${previewFontScale})`,
  };

  if (!path) {
    return (
      <div className="pane pane-stack">
        <div className="empty-state">Select a file from the tree</div>
      </div>
    );
  }

  // HTML file preview: Rendered is the live PageFrame (listener origin, no 1 MiB cap); Source via
  // toggle. `htmlMode` is the user's persisted preference; a line-jump forces Source until the user
  // clicks Rendered (`renderOverrideKey`).
  const truncatedTotal = truncated?.key === bodyKey ? truncated.total : null;
  const copyPath = () => void copyText(artifactRow?.path ?? path);
  const showTruncatedBanner = truncatedTotal != null && !(isHtml && htmlRendered && !htmlFallbackShown);

  // Review comments (R41): not on commits, images, binaries or LSP peeks of files outside the workspace.
  const commentDisabledReason: string | null =
    viewScope === "commit" || controlled
      ? "Comments aren’t available on commits"
      : isImagePath(path)
        ? "Comments aren’t available on images"
        : isVideoPath(path)
          ? "Comments aren’t available on videos"
        : isExternalPeek
          ? "Comments aren’t available on this file"
          : null;
  const commentPathKind = browserPathKind;

  const htmlToggle = isHtml ? (
    <HtmlModeToggle
      mode={htmlForcedSource ? "source" : htmlMode}
      onChange={(m) => {
        // Re-clicking the mode already shown (forced Source) must not overwrite the saved preference.
        if (m === (htmlForcedSource ? "source" : htmlMode)) return;
        setHtmlMode(m);
        if (m === "rendered") setRenderOverrideKey(effectiveLineKey);
      }}
    />
  ) : null;

  // Artifact state panels (ArtifactStates frame 7). Evicted and missing follow the live row; the rest come from
  // the failed read. A row flipped to `missing` by `artifact:upserted` swaps in without waiting for a refetch.
  const artifactPanel: ArtifactPanelState | null =
    artifactSource.kind === "evicted"
      ? { kind: "evicted" }
      : artifactSource.kind === "error"
        ? { kind: "listError", message: artifactSource.message }
        : artifactRow?.state === "missing"
        ? { kind: "missing" }
        : artifactFailure?.key === bodyKey
          ? artifactFailure.state
          : null;
  const bump = (delta: number) => {
    if (worktreeId) bumpPreviewFontForWorktree(worktreeId, delta);
    else bumpPreviewFont(delta);
  };
  // One strip for Files, commit files and artifacts (tools-pane-rework board 2). Counts are measured against the
  // scope the list header names; the directory is the muted part; the view switch and the one menu sit at the end.
  const shownPath = path ?? "";
  const stripVariant: FileStripProps["variant"] = viewScope === "commit" ? "commit" : artifactSourced ? "artifact" : "file";
  const statsTitle =
    viewScope === "branch"
      ? compareBase === "default" && defaultBranch
        ? `Compared to ${defaultBranch} fork point`
        : "Compared to fork base"
      : viewScope === "commit"
        ? "Commit diff"
        : "Compared to HEAD";
  const pinRow = artifactRow ?? stripRow ?? null;
  // A submodule file's `path` is submodule-relative; stat/copy targets resolve against the worktree root.
  const rootedShownPath = submodule && path ? `${submodule}/${path}` : path;
  const detailsTarget: DetailsTarget | null = path
    ? {
        scope: fileScope,
        scopeId: worktreeId,
        path: artifactRow ? artifactRow.path : (rootedShownPath ?? path),
        name: baseNameOf(artifactRow?.displayPath ?? path),
        artifact: artifactRow,
      }
    : null;
  const openInFiles = () => {
    setDiffScopeForWorktree(worktreeId, "none");
    openFileTabNew(worktreeId, shownPath);
    showFilesTool();
  };
  const diffLayoutSwitch =
    !artifactPanel && previewHunks.length > 0 && !isImagePath(shownPath) && (viewScope === "local" || viewScope === "branch" || viewScope === "commit") ? (
      <DiffLayoutSwitch />
    ) : null;
  const strip = (
    <FileStrip
      variant={stripVariant}
      path={artifactRow?.displayPath ?? shownPath}
      displayDir={dirOfPath(artifactRow?.displayPath ?? shownPath)}
      copyValue={artifactRow?.path ?? (rootedShownPath ?? shownPath)}
      stats={artifactSourced ? null : diffStats}
      statsTitle={statsTitle}
      nav={
        stripVariant === "commit" || target
          ? null
          : { canGoBack, canGoForward, onBack: () => navigateBack(layoutKey), onForward: () => navigateForward(layoutKey) }
      }
      view={artifactPanel ? null : videoComments ? <span ref={setVideoBarSlot} className="video-comments__slot" /> : isHtml ? htmlToggle : diffLayoutSwitch}
      trailing={frameCommenting || isVibe ? null : <CommentsToggleSlot />}
      menu={{
        api,
        target: detailsTarget,
        variant: stripVariant,
        onOpenInFiles: stripVariant === "commit" && shownPath && !submodule && !controlled?.deleted ? openInFiles : undefined,
        pin:
          pinRow && !artifactPanel
            ? { pinned: pinRow.pinned, onToggle: () => toggleArtifactPin(api, worktreeId, pinRow) }
            : null,
        font: {
          scale: previewFontScale,
          bump,
          reset: () => (worktreeId ? resetPreviewFontForWorktree(worktreeId) : resetPreviewFont()),
        },
        scrollMap: artifactPanel ? null : scrollMapDisplay,
      }}
    />
  );

  // A comment's thread opens here too when there is no content to put it on.
  const threadDock =
    !controlled && !isVibe && typeof api.listCommentThreads === "function" ? (
      <DockedThread
        api={api}
        scopeKind={fileScope}
        scopeId={worktreeId}
        path={path}
        viewScope={viewScope}
      />
    ) : null;

  if (artifactSourced && artifactPanel) {
    const closeTab = () => {
      const st = useWorkspaceStore.getState();
      const idx = (st.openFileTabsByWorktree[worktreeId] ?? []).indexOf(path);
      if (idx >= 0) st.closeFileTab(worktreeId, idx);
    };
    const removeRow = () => {
      if (!artifactRow) return;
      setArtifactRemoveError(null);
      void removeArtifactRow(api, worktreeId, artifactRow).then((r) => {
        if (r === "failed") setArtifactRemoveError({ path, text: "Couldn’t remove this artifact" });
      });
    };
    return (
      <div className="pane pane-stack">
        {strip}
        {artifactRemoveError?.path === path ? (
          <Banner tone="error">
            {artifactRemoveError.text}
          </Banner>
        ) : null}
        <ArtifactStatePanel state={artifactPanel} onCopyPath={copyPath} onCloseTab={closeTab} onRemove={artifactRow ? removeRow : undefined} onRetry={() => void fetchArtifactScope(api, fileScope, worktreeId)} />
        {threadDock}
      </div>
    );
  }

  if (tooLarge) {
    return (
      <div className="pane pane-stack">
        {strip}
        <div className="empty-state">File too large to preview</div>
        {threadDock}
      </div>
    );
  }

  if (error) {
    return (
      <div className="pane pane-stack">
        {strip}
        <div className="empty-state">{error}</div>
        {threadDock}
      </div>
    );
  }

  const isMd = path.endsWith(".md");
  const isImage = isImagePath(path);
  const isVideo = isVideoPath(path);

  const body = (() => {
    if (isVideo) {
      // Video streams from the byte-range file route (never text, never an iframe); no diff scope applies.
      // An absolute tab path is an artifact outside the root.
      const location = videoLocation(path, { submodule });
      if (videoComments && worktreeId) {
        // A card's "show me this comment" goes to the plain file view, which `jumpToComment` opens.
        const takesFocus = !target || target.scope === "none";
        return <CommentableVideo key={location.key} variant="tab" barSlot={videoBarSlot} takesFocus={takesFocus} api={api} scope={fileScope} scopeId={worktreeId} location={location} />;
      }
      return (
        <div className="preview-video">
          <VideoPlayer
            api={api}
            scopeId={worktreeId}
            scope={fileScope}
            path={location.path}
            absolute={location.absolute}
          />
        </div>
      );
    }
    if (isImage) {
      // Binary image — render the actual image (zoomable), not raw text.
      // Images bypass the diff scope entirely: getDiff returns 422 for binary
      // files, and there is no meaningful text diff to show for an image.
      return imageBlobUrl ? (
        <ZoomableMedia
          src={imageBlobUrl}
          alt={path}
          className="preview-image"
          onOpenFullscreen={() => setImageFullscreen(true)}
        />
      ) : (
        <div className="empty-state">Loading image…</div>
      );
    }
    if (viewScope === "local" || viewScope === "branch" || viewScope === "commit") {
      const diffText = diffBody ?? "";
      const fallback = fileBody ?? undefined;
      return (
        <DiffView
          diffText={diffText}
          fileContentFallback={fallback}
          filePath={path}
          themeMode={themeMode}
          api={api}
          worktreeId={worktreeId}
          scope={fileScope}
          interactive
          revealLine={effectiveLine ?? undefined}
          highlightEndLine={effectiveEndLine ?? undefined}
          onRevealReady={() => setHunksVersion((v) => v + 1)}
        />
      );
    }
    if (isHtml && htmlRendered) {
      // A report outside the repo has no file route to read its images through.
      const images =
        worktreeId && !artifactSourced && !isExternalPeek
          ? {
              dir: dirOfPath(submodule ? `${submodule}/${path}` : path),
              load: (p: string) => api.getFileBlob(worktreeId, p, fileScope),
            }
          : undefined;
      const fallback =
        htmlFallbackShown && fileBody != null ? (
          <HtmlView source={fileBody} variant="file" title={path} {...(images ? { images } : {})} />
        ) : null;
      // The frame stays mounted behind the fallback, so a page that turns up late comes back.
      if (frameTarget) {
        return (
          <>
            <ReportFrame
              api={api}
              report={report}
              target={frameTarget}
              scopeKind={fileScope}
              scopeId={worktreeId}
              path={path}
              pathKind={browserPathKind}
              openSeq={openSeq}
            />
            {fallback}
          </>
        );
      }
      if (fallback) return fallback;
      return <div className="empty-state">Loading…</div>;
    }
    if (!fileBody) {
      return <div className="empty-state">Loading…</div>;
    }
    if (isMd) {
      const segments = segmentMarkdownWithLines(fileBody);
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-4)" }}>
          {segments.map((seg, i) =>
            seg.type === "markdown" ? (
              <MarkdownView key={i} source={seg.content} api={api} worktreeId={worktreeId} scope={fileScope} filePath={submodule && path ? `${submodule}/${path}` : path} external={artifactSourced && !artifactRow?.inRepo} commentSource={{ startLine: seg.startLine }} />
            ) : (
              <MermaidView key={i} chart={seg.content} theme={themeMode} />
            ),
          )}
        </div>
      );
    }
    return (
      <CodeView
        ref={codeViewRef}
        api={api}
        worktreeId={worktreeId}
        scope={fileScope}
        lspFileRef={lspFileRef}
        code={fileBody}
        language={languageForFilePath(path)}
        filePath={path}
        themeMode={themeMode}
        gutterMarks={gutterMarks ?? undefined}
        highlightLine={effectiveLine}
        highlightEndLine={effectiveEndLine}
        flashLine={flashRange?.line ?? null}
        flashEndLine={flashRange?.endLine ?? null}
        highlightMatchText={effectiveMatchText}
        scrollElRef={scrollElRef}
        revealToken={effectiveLineKey}
        onRevealReady={(tok) => {
          virtualRevealedKeyRef.current = tok;
          setRevealKey((k) => k + 1);
        }}
        highlightColumn={effectiveColumn}
        highlightEndColumn={effectiveEndColumn}
      />
    );
  })();

  const useCodeChrome = viewScope === "local" || viewScope === "branch" || viewScope === "commit" || (!isMd && !isImage && !isVideo && viewScope === "none");


  return (
    <TextCommentsProvider
      api={api}
      scopeKind={fileScope}
      // A video brings its own toggle, frame surface and list (`CommentableVideo`): no text comment surface then.
      scopeId={videoComments || isVibe ? null : worktreeId}
      path={path}
      pathKind={commentPathKind}
      rootEl={scrollEl}
      disabledReason={commentDisabledReason}
      diffScope={viewScope}
      // The worktree's `baseSha` is not the old side of a default-branch diff, so none is recorded there.
      baseSha={viewScope === "branch" && compareBase === "default" ? undefined : baseSha}
      contentReady={fileBody != null || diffBody != null}
      fileText={fileBody}
      onCommentStart={onCommentStart}
    >
    <div
      className="pane pane-stack preview-pane"
      data-video-fullscreen={isVideo ? "" : undefined}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      style={{ position: "relative" }}
    >
      {strip}
      {htmlFallbackShown && !isVibe ? (
        <Banner
          tone="info"
          actions={
            <button type="button" className="cm-btn" onClick={() => setHtmlMode("source")}>
              Switch to source to comment
            </button>
          }
        >
          Scripts are off here. Rendered HTML runs in a sandbox with no script access, so selections can’t be read.
        </Banner>
      ) : null}
      {showTruncatedBanner && truncatedTotal != null ? <TruncatedBanner total={truncatedTotal} onCopyPath={copyPath} /> : null}
      {/* No frame to show a report comment in: its thread docks above the script-less fallback. */}
      {htmlFallbackShown ? threadDock : null}
      <CommentsSplit>
        <div className="preview-body-container">
          <div
            ref={setBodyRef}
            onScroll={handleScroll}
            data-comment-surface={commentDisabledReason || htmlRendered ? undefined : ""}
            tabIndex={-1}
            className={`preview-body${useCodeChrome ? " preview-body--code" : ""}${htmlRendered ? " preview-body--html" : ""}`}
            style={previewScaleStyle}
          >
            {body}
          </div>
          <PreviewScrollMap
            scrollEl={scrollEl}
            path={path}
            viewScope={viewScope}
            diffBody={diffBody}
            previewHunks={previewHunks}
            fileBody={fileBody}
            showHtmlRendered={htmlRendered}
            isMd={isMd}
            isImage={isImage}
            gutterMarks={gutterMarks}
            effectiveLine={effectiveLine}
            codeViewRef={codeViewRef}
            onDisplayChange={setScrollMapDisplay}
          />
        </div>
      </CommentsSplit>
      <ImageZoomOverlay
        src={imageFullscreen ? imageBlobUrl : null}
        alt={path}
        onClose={() => setImageFullscreen(false)}
      />
    </div>
    </TextCommentsProvider>
  );
}
