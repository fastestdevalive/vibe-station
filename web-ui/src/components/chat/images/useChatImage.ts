import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { FileScope } from "@/api/types";
import { ensureArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { resolveImagePath } from "@/lib/imageFile";
import { isVideoPath } from "@/lib/videoFile";
import { classifyChatSrc } from "./chatImageSrc";
import { getCachedChatImage, putCachedChatImage } from "./chatImageCache";

export type ChatImageReason = "notArtifact" | "notFound" | "forbidden" | "tooLarge" | "unsupported" | "decode" | "network";

export type ChatImageState =
  | { state: "loading" }
  | { state: "ready"; url: string; w?: number; h?: number; /** Cache key of a local image (undefined for remote). */ key?: string; /** For `pinChatImage`: names this exact `url` in the cache (local images only). */ pinKey?: string }
  | { state: "failed"; reason: ChatImageReason };

/** The body cannot be shown (not an image, or over `CHAT_IMAGE_MAX_BYTES`): never a network problem, so no auto retry. */
class UnshowableBodyError extends Error {}

/**
 * Largest image body the chat keeps. The daemon serves in-root files up to its 50 MB file cap; the
 * cache holds up to 48 entries, so anything bigger is refused before it becomes an object / `data:` URL.
 */
export const CHAT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Automatic re-fetches of one failed image per mount. Every artifact event of the scope changes the
 * rows, so without a budget N failed images re-fetch on each of them. The Retry button refills it.
 */
export const CHAT_IMAGE_AUTO_RETRIES = 3;

/** `rowsAtFetch` of a request that started before the scope's list was loaded and failed after it was: never equal to any rows. */
const LOADED_DURING_REQUEST = Object.freeze({});

/** Requests in flight, by cache key. */
const inflight = new Map<string, { promise: Promise<{ url: string; pinKey: string }>; /** The scope's loaded artifact rows when the request started (null: not loaded yet). */ rowsAtStart: unknown }>();

/** 403/404 on a local path may heal when the agent registers the file as an artifact afterwards. */
const RETRYABLE: ReadonlySet<ChatImageReason> = new Set(["notArtifact", "notFound", "forbidden"]);

function reasonFor(e: unknown, absolute: boolean): ChatImageReason {
  if (!(e instanceof ApiError)) return "network";
  if (e.status === 403) return absolute ? "notArtifact" : "forbidden";
  if (e.status === 404 || e.status === 410) return "notFound";
  if (e.status === 415 || e.status === 422) return "tooLarge";
  return "network";
}

/** SVG never becomes a `blob:` URL (same-origin with the app): read it as a `data:` URL instead. */
function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export interface UseChatImageArgs {
  src?: string;
  api: ApiInstance | null;
  /** Worktree id, or the project id for a direct session. */
  scopeId: string | null;
  scope: FileScope;
}

/**
 * Load one chat image. Local bytes come only from `getFileBlob` (the daemon's read gate); a 403/404
 * placeholder re-fetches when the scope's artifact rows change or on `retry()`.
 */
export function useChatImage({ src, api, scopeId, scope }: UseChatImageArgs): ChatImageState & { retry: () => void; /** Cache key of a local source (any state). */ cacheKey: string | null } {
  const parsed = classifyChatSrc(src);
  const local = parsed.kind === "local" ? parsed : null;
  const remoteUrl = parsed.kind === "remote" ? parsed.url : null;
  const path = local ? (local.absolute ? local.path : resolveImagePath(local.path, null)) : null;
  const absolute = local?.absolute ?? false;
  // A video is never fetched as an image (it would be downloaded whole).
  const isVideo = path !== null && isVideoPath(path);
  const key = path !== null && !isVideo && scopeId ? `${scope}:${scopeId}:${absolute ? "a" : "r"}:${path}` : null;

  // The attempt count belongs to one key: a new src / scope starts again at 0 (and so reads the cache).
  const [attempts, setAttempts] = useState<{ key: string | null; n: number }>({ key, n: 0 });
  // Reset (during render) as soon as the key changes, so A -> B -> A does not bring A's old count back.
  if (attempts.key !== key) setAttempts({ key, n: 0 });
  const attempt = attempts.key === key ? attempts.n : 0;
  const bumpAttempt = useCallback(() => setAttempts((a) => ({ key, n: (a.key === key ? a.n : 0) + 1 })), [key]);
  /** `rowsAtFetch`: the loaded artifact rows the answer was computed against; null when the scope was not loaded then. */
  const [result, setResult] = useState<{ key: string; attempt: number; rowsAtFetch: unknown; state: ChatImageState } | null>(null);

  // A cache hit is read during render (not in an effect) so a remounted row paints at its final size at once.
  const cached = key !== null && attempt === 0 ? getCachedChatImage(key) : null;
  const fromState = key !== null && result?.key === key && result.attempt === attempt ? result : null;
  const current: ChatImageState | null = fromState?.state ?? (cached && key ? { state: "ready", ...cached, key } : null);
  const failedRetryable = current?.state === "failed" && RETRYABLE.has(current.reason);
  const rows = useArtifactsStore((s) => {
    const st = failedRetryable && scopeId ? s.byScope[scopeId] : undefined;
    // Only a loaded list can differ from what the fetch saw (no retry storm while it is still loading).
    return st?.status === "ready" ? st.rows : undefined;
  });

  useEffect(() => {
    if (!key || path === null || !scopeId || !api) return;
    const hit = attempt === 0 ? getCachedChatImage(key) : null;
    if (hit) {
      // Latch the hit: the cache entry expires after the TTL, the mounted image must not.
      setResult({ key, attempt, rowsAtFetch: null, state: { state: "ready", ...hit, key } });
      return;
    }
    let cancelled = false;
    const rootRelative = () => api.getFileBlob(scopeId, resolveImagePath(path, null).split("/").map(encodeURIComponent).join("/"), scope);
    const startFetch = () => absolute
      ? // `/docs/a.png` was root-relative before chat images existed: if the absolute form is refused, try it under the root.
        api.getFileBlob(scopeId, path, scope, { absolute: true }).catch((e: unknown) => {
          if (e instanceof ApiError && (e.status === 403 || e.status === 404)) return rootRelative().catch(() => Promise.reject(e));
          return Promise.reject(e);
        })
      : api.getFileBlob(scopeId, path.split("/").map(encodeURIComponent).join("/"), scope);
    // One request per key at a time (StrictMode double mount, several rows showing the same image).
    let shared = inflight.get(key);
    if (!shared) {
      const promise = startFetch().then(async (blob) => {
        if (!blob.type.startsWith("image/") || blob.size > CHAT_IMAGE_MAX_BYTES) throw new UnshowableBodyError();
        return putCachedChatImage(key, blob.type === "image/svg+xml" ? await toDataUrl(blob) : blob);
      });
      const sc = useArtifactsStore.getState().byScope[scopeId];
      shared = { promise, rowsAtStart: sc?.status === "ready" ? sc.rows : null };
      inflight.set(key, shared);
      const done = () => inflight.delete(key);
      promise.then(done, done);
    }
    // The artifact rows the REQUEST ran against (a hook that joins it late must not record newer rows):
    // a later change of the rows (not of the failure) triggers a retry.
    const rowsAtFetch = shared.rowsAtStart;
    shared.promise
      .then((stored) => {
        if (!cancelled) setResult({ key, attempt, rowsAtFetch, state: { state: "ready", ...stored, key } });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        const reason = e instanceof UnshowableBodyError ? "tooLarge" : reasonFor(e, absolute);
        // Unloaded at the start but loaded by now: a registration made during the request is already in those
        // rows, so they cannot serve as the baseline; mark the answer as older than any loaded rows (one retry).
        const loadedNow = useArtifactsStore.getState().byScope[scopeId]?.status === "ready";
        setResult({ key, attempt, rowsAtFetch: rowsAtFetch ?? (loadedNow ? LOADED_DURING_REQUEST : null), state: { state: "failed", reason } });
      });
    return () => {
      cancelled = true;
    };
  }, [key, path, absolute, scopeId, scope, api, attempt]);

  // A failed local image needs the scope's rows loaded (events are ignored for unloaded scopes) …
  useEffect(() => {
    if (failedRetryable && api && scopeId && typeof api.listArtifacts === "function") {
      ensureArtifactScope(api, scope === "project" ? "project" : "worktree", scopeId);
    }
  }, [failedRetryable, api, scopeId, scope]);

  // … and re-fetches when they differ from the rows that fetch ran against (e.g. `vst artifact add` ran after the reply).
  // Bounded per image (key): once spent, only the Retry button fetches again.
  const rowsAtFetch = fromState?.rowsAtFetch;
  const autoRetries = useRef<{ key: string | null; used: number }>({ key, used: 0 });
  useEffect(() => {
    if (!(failedRetryable && rows && rows !== rowsAtFetch)) return;
    if (rowsAtFetch == null) {
      // The list was still not loaded when that fetch failed: its first loaded rows are the baseline, not a change.
      setResult((r) => (r && r.key === key && r.attempt === attempt ? { ...r, rowsAtFetch: rows } : r));
      return;
    }
    if (autoRetries.current.key !== key) autoRetries.current = { key, used: 0 };
    if (autoRetries.current.used >= CHAT_IMAGE_AUTO_RETRIES) return;
    autoRetries.current.used += 1;
    bumpAttempt();
  }, [failedRetryable, rows, rowsAtFetch, key, attempt, bumpAttempt]);

  const retry = useCallback(() => {
    autoRetries.current = { key, used: 0 };
    bumpAttempt();
  }, [key, bumpAttempt]);

  if (remoteUrl) return { state: "ready", url: remoteUrl, retry, cacheKey: null };
  if (isVideo) return { state: "failed", reason: "tooLarge", retry, cacheKey: null };
  if (!local || !api || !scopeId) return { state: "failed", reason: "unsupported", retry, cacheKey: null };
  return { ...(current ?? { state: "loading" as const }), retry, cacheKey: key };
}
