import { motionTokens, prefersReducedMotion, settleTime } from "./motionTokens";

/**
 * The user's own just-sent message (MINIMAL-UI item 7, M4): the new bubble appears IN ITS FINAL PLACE and only
 * rises `--vs-rise-sent` while fading in (`--vs-dur-sent`, `--vs-ease-out`). It never travels from the composer.
 *
 * Two arms feed it: `ChatPane` arms a normal send just before it goes out, and the draft -> live promotion
 * (`draft/promotionTransition.ts`) arms the new session's first message. `MessageList` — the owner of the scroll —
 * recognises the armed send (as the optimistic bubble, or as the daemon's `user` event when that lands first),
 * anchors it (M5/M6) and plays the rise on the bubble once the anchor scroll has all but settled.
 */

/** One armed send per session (a pane sends one message at a time). */
const armed = new Map<string, number>();
/** An arm older than this is stale (the send failed, queued off-log, ...). */
const MAX_AGE_MS = 15_000;

/** Mark an own send for `sessionId`. */
export function armSend(sessionId: string): void {
  armed.set(sessionId, Date.now());
}

/** Drop an arm (the send threw). */
export function disarmSend(sessionId: string): void {
  armed.delete(sessionId);
}

/**
 * Whether this session has an own send in flight. MessageList uses it to recognise the user's own message when the
 * daemon's `user` event lands before the HTTP reply (so no optimistic bubble is ever added).
 */
export function hasArmedSend(sessionId: string): boolean {
  const at = armed.get(sessionId);
  if (at === undefined) return false;
  if (Date.now() - at > MAX_AGE_MS) {
    armed.delete(sessionId);
    return false;
  }
  return true;
}

/** The send was recognised: consume the arm so the same send is never anchored twice. */
export function consumeSend(sessionId: string): void {
  armed.delete(sessionId);
}

/**
 * Play the rise on `bubbleRow` (the new bubble's row). `scrollBy` is how far the anchor tween is about to scroll the
 * list; the bubble stays hidden (backwards fill) until that scroll has covered 98% of its way, so what the reader
 * sees move is the older content making room, then the bubble settling in place. `translate` (not `transform`)
 * keeps a virtualized row's own offset. Reduced motion: a short opacity fade, no delay (the scroll jumps).
 */
export function playSendRise(bubbleRow: HTMLElement, scrollBy: number): Animation | null {
  const bubble = bubbleRow.querySelector<HTMLElement>(".chat-bubble") ?? bubbleRow;
  if (typeof bubble.animate !== "function") return null;
  const t = motionTokens();
  if (prefersReducedMotion()) {
    return bubble.animate([{ opacity: 0 }, { opacity: 1 }], { duration: t.durReduced, easing: "linear" });
  }
  const delay = Math.abs(scrollBy) >= 1 ? settleTime(t.easeMove, t.durScroll) : 0;
  return bubble.animate(
    [
      { opacity: 0, translate: `0 ${t.riseSent}` },
      { opacity: 1, translate: "0 0" },
    ],
    { duration: t.durSent, delay, easing: t.easeOut, fill: "backwards" },
  );
}

/** Test seam. */
export function __resetSendForTests(): void {
  armed.clear();
}
