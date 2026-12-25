import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import { apiFetch, fileBase, tauriToken } from "@/api/client";
import { ApiError } from "@/api/errors";
import type { FileScope } from "@/api/types";
import { videoFilePath } from "@/lib/videoFile";

/**
 * - `direct`: cookie browser; the `<video>` points at the file route.
 * - `ticket`: a Bearer token can't ride on a `<video>` request (desktop), and the mock/demo API has no daemon;
 *   a URL is minted when the video is first needed.
 */
export type VideoSrcMode = "direct" | "ticket";

export interface VideoFailure {
  /** File size for the card, when the daemon told us. */
  size: number | null;
  /** Outside the root and not a registered artifact. */
  notArtifact: boolean;
  /** Trying again may work (mint or network failure). */
  retry: boolean;
}

/** `MediaError.MEDIA_ERR_DECODE`: the file itself is broken, a new ticket changes nothing. */
const DECODE_ERROR = 3;

export function videoSrcMode(): VideoSrcMode {
  if (tauriToken()) return "ticket";
  const mock = import.meta.env.VITE_USE_MOCK === "true" || (globalThis as { __VST_DEMO_API__?: unknown }).__VST_DEMO_API__ != null;
  return mock ? "ticket" : "direct";
}

export interface VideoSrcArgs {
  api: ApiInstance | null;
  scopeId: string | null;
  scope: FileScope;
  path: string;
  absolute: boolean;
}

export function useVideoSrc({ api, scopeId, scope, path, absolute }: VideoSrcArgs) {
  const mode = videoSrcMode();
  const directUrl = scopeId ? `${fileBase(scope, scopeId)}/files/${videoFilePath(path, absolute)}` : null;
  const [ticketUrl, setTicketUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<VideoFailure | null>(null);
  /** Key of the `<video>`: a new one for every re-mint and Retry. */
  const [generation, setGeneration] = useState(0);
  /** For answers that arrive after the element they were about was replaced. */
  const current = useRef(generation);
  current.current = generation;
  // The browser reuses a video it holds under the same URL, whatever the cache headers say: each player, and each
  // reload, asks under its own. (Ticket URLs are new with every mint.)
  const [version, setVersion] = useState(() => Date.now());
  const minting = useRef(false);
  /**
   * Where the last error that was silently re-minted happened (the ticket may have expired). Another one only
   * after playback gets past it, so a file that fails at one point can't re-mint forever.
   */
  const remintedAt = useRef<number | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const mint = useCallback(() => {
    if (!api || !scopeId || minting.current) return;
    minting.current = true;
    setLoading(true);
    api
      .createMediaTicket(scopeId, absolute ? path : path.replace(/^\/+/, ""), scope, { absolute })
      .then((ticket) => {
        if (alive.current) setTicketUrl(ticket.url);
      })
      .catch((e: unknown) => {
        // Outside the root the daemon answers 403 for anything but a live artifact: same rule as chat images.
        if (alive.current) setFailure({ size: null, notArtifact: absolute && e instanceof ApiError && e.status === 403, retry: true });
      })
      .finally(() => {
        minting.current = false;
        if (alive.current) setLoading(false);
      });
  }, [api, scopeId, scope, path, absolute]);

  const src = mode === "direct" ? directUrl && `${directUrl}?v=${version}` : ticketUrl;

  /** Give the `<video>` a source if it has none yet. */
  const load = useCallback(() => {
    if (mode === "ticket" && !ticketUrl) mint();
  }, [mode, ticketUrl, mint]);

  /** Playback reached `time`. */
  const handlePlayed = useCallback((time: number) => {
    if (remintedAt.current !== null && time > remintedAt.current) remintedAt.current = null;
  }, []);

  /** The `<video>` element failed at `time`: re-mint once, else show the card. */
  const handleError = useCallback((code: number | undefined, time: number) => {
    const fail = (retry: boolean, size: number | null = null, notArtifact = false) => setFailure({ size, notArtifact, retry });
    if (mode === "ticket") {
      if (!ticketUrl) return;
      if (code === DECODE_ERROR) return fail(false);
      if (remintedAt.current !== null) return fail(true);
      remintedAt.current = time;
      setTicketUrl(null);
      setGeneration((n) => n + 1);
      mint();
      return;
    }
    if (!directUrl) return fail(false);
    // The element can't say why; ask the route (best effort).
    const asked = current.current;
    apiFetch(directUrl, { method: "HEAD" })
      .then((res) => {
        if (current.current !== asked) return;
        if (res.status === 403 && absolute) return fail(true, null, true);
        const length = Number(res.headers.get("content-length"));
        fail(res.status >= 500, res.ok && Number.isFinite(length) && length > 0 ? length : null);
      })
      .catch(() => current.current === asked && fail(true));
  }, [mode, ticketUrl, directUrl, absolute, mint]);

  const retry = useCallback(() => {
    remintedAt.current = null;
    setFailure(null);
    setTicketUrl(null);
    setGeneration((n) => n + 1);
    if (mode === "ticket") mint();
  }, [mode, mint]);

  /** The file was replaced: drop what is held and fetch it again. */
  const reload = useCallback(() => {
    // Nothing was asked for yet.
    if (mode === "ticket" && !ticketUrl && !failure) return;
    setVersion((n) => n + 1);
    retry();
  }, [mode, ticketUrl, failure, retry]);

  return { reload, mode, src, directUrl, loading, failure, generation, load, retry, handleError, handlePlayed };
}
