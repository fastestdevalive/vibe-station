import { useEffect, type RefObject } from "react";
import type { MessageNav } from "@/components/chat/messageNav";
import type { NormalizedEvent } from "@/api/types";
import { useTurnJumpStore } from "../data/turnJump";

/** A request nobody took this long ago is not what the user is looking for any more. */
const STALE_MS = 30_000;
/** As transcript find: a row this close above the window is prepended, anything else swaps the window. */
const PREPEND_ROWS = 250;

/** Show the turn a comment's "Answered in chat" points at, loading it first when needed. */
export function useTurnJump(
  sessionId: string | null | undefined,
  navRef: RefObject<MessageNav | null>,
  events: readonly NormalizedEvent[],
  loadEarlierTo: (seq: number) => Promise<void>,
  viewAround: (seq: number) => Promise<unknown>,
): void {
  const request = useTurnJumpStore((s) => (s.request && s.request.sessionId === sessionId ? s.request : null));
  const oldest = events[0]?.logSeq;
  const ready = events.length > 0;
  useEffect(() => {
    if (!request || !ready) return;
    useTurnJumpStore.setState({ request: null });
    if (Date.now() - request.at > STALE_MS) return;
    const anchor = `u:${request.turnId}`;
    void (async () => {
      if (!navRef.current?.hasAnchor?.(anchor)) {
        const above = (oldest ?? request.seq) - request.seq;
        if (above > 0 && above <= PREPEND_ROWS) await loadEarlierTo(request.seq);
        if (!navRef.current?.hasAnchor?.(anchor)) await viewAround(request.seq);
      }
      const nav = navRef.current;
      await nav?.scrollToAnchor(anchor);
      nav?.flashAnchor(anchor);
    })().catch(() => {
      // The turn could not be loaded: the chat is on screen, which is as far as this goes.
    });
    // `oldest` is read once, when the request is taken.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, ready]);
}
