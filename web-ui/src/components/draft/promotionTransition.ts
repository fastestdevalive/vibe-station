import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { prefersReducedMotion } from "@/components/chat/motion/motionTokens";
import { armSend } from "@/components/chat/motion/sendRise";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { startCollapse, type Collapse } from "./promotionCollapse";

/**
 * Draft -> live promotion motion (MINIMAL-UI item 7, M3): it reads as ONE composer, and the rows above it collapse
 * while it moves (owner: "instead of first collapsing the cards and then moving the composer down, how about doing
 * them together?").
 *
 *   Phase 1, at Start press (`armPromotion`): `promotionCollapse.ts` grows the composer over the card's side and
 *   bottom gutters (the card itself keeps its whole look), so it is already the chat composer's width. It runs while
 *   the start request is in flight. Nothing collapses yet.
 *   Phase 2, at the first navigation (`navigateWithPromotion`): one View Transition, one gesture, every group on the
 *   same duration and curve (`--vs-dur-move`, `--vs-ease-move`):
 *     - `vs-composer`: the composer shell (the draft's `.chat-composer__shell`, then the chat pane's), a move of one
 *       same-width box with its chrome (attach, toolbar, Start/Send, placeholder);
 *     - `vs-composer-hint`: the shortcut bar under it (the draft's `.draft-composer__hint`, then the chat composer's
 *       hint row);
 *     - `vs-composer-card`: the card above the composer (summary, rows, error). Exit-only. It collapses INTO the
 *       composer (owner: the cards keep their background and border until they collapse; no separate
 *       background-loss step): its bottom edge is the composer's top edge on every frame and its height goes to 0
 *       on the move's own frames; its snapshot is top-anchored and clipped by the group, never faded (`bandCss`);
 *     - `vs-composer-band`: the logo and caption above the card. Exit-only; they ride on the card's top edge and
 *       fade out (motion.css).
 *   No cross-fade, ever (owner: "it shouldn't feel like a cross fade ever happens"): only the LIVE chat composer's
 *   image is shown, at full opacity from frame 0 (the draft's image never is), and the page does not cross-fade
 *   (`PROMOTE_CLASS`, motion.css). Phase 1 left the draft composer pixel-identical to the chat composer except for
 *   the controls that really differ (Rich Chat/mode chips vs model chip, Schedule, Stop; Start vs Send; the hint
 *   text), so the hand-over at frame 0 is a discrete swap of exactly those elements. A shortcut bar with no
 *   counterpart shows or hides late (that bar only). The first message is not part of the transition: the session's
 *   send is armed, and `MessageList` rises the bubble in place like any own send (M4).
 *
 * Contract with "Draft promotion" (docs/API-CONTRACT.md): every store write and the first-turn send already happened before
 * `navigate` is called; it runs exactly once and in the same order, inside the transition's update callback (which
 * the browser always invokes, even when it skips the animation). The one hold: if the start response beats phase 1,
 * the navigation waits until it has finished (at most its remaining time, `--vs-dur-collapse` from Start press,
 * capped at +`COLLAPSE_SLACK_MS`) so phase 2 never captures a half-widened composer (the move would then change
 * width). Without View Transitions or under reduced motion nothing animates (M7, M8; under reduced motion the first
 * message still fades in): `navigate` runs once the chat composer can render (`navigateWhenComposerReady`, at most
 * `WAIT_MS` while the session is still spawning; a tab draft is held on screen meanwhile). A Terminal agent (no chat
 * composer to land in) navigates at once.
 *
 * Names are set inline on exactly one element each side (a duplicate name aborts the transition) and cleared
 * afterwards, with the injected band keyframes.
 */

const WAIT_MS = 300;
/** How long past its nominal end a collapse may hold the navigation (its animations start a frame late). */
const COLLAPSE_SLACK_MS = 50;

type StartViewTransition = (cb: () => Promise<void> | void) => {
  finished: Promise<void>;
  ready?: Promise<void>;
};

function startVT(): StartViewTransition | null {
  const d = document as Document & { startViewTransition?: StartViewTransition };
  return typeof d.startViewTransition === "function" ? d.startViewTransition.bind(document) : null;
}

/**
 * A short timer tick. Never `requestAnimationFrame` here: rendering (and so rAF) is paused while a View
 * Transition's update callback is pending, so a rAF wait would hang until the browser's DOM-update timeout.
 */
function tick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 16));
}

/**
 * Whether the session is still spawning, resolved like every pane (docs/STATUS-INDICATORS.md: `sessionStates[id] ?? session.state`).
 * The chat pane shows "Starting…" and no composer until it is not (ChatPane's spawning guard).
 */
function spawning(sessionId: string): boolean {
  const live =
    useWorkspaceStore.getState().sessionStates[sessionId] ??
    useServerStore.getState().sessions.find((s) => s.id === sessionId)?.state;
  return live === "not_started";
}

/**
 * Without a transition (no View Transitions, reduced motion): navigate once the chat pane can render its composer, so
 * no frame shows neither composer (the draft's stays until then). Timers only, bounded by `WAIT_MS`; a session that
 * is not spawning navigates synchronously, as before.
 */
function navigateWhenComposerReady(sessionId: string, navigate: () => void): void {
  if (!spawning(sessionId)) {
    navigate();
    return;
  }
  const deadline = performance.now() + WAIT_MS;
  const poll = () => {
    if (!spawning(sessionId) || performance.now() >= deadline) navigate();
    else setTimeout(poll, 16);
  };
  setTimeout(poll, 16);
}

/** At most this long a transition's first frames are held at their start for a settled frame (`playOnSettledFrame`). */
const SETTLE_MAX_MS = 120;
/** A frame this close to the previous one means the main thread is no longer stalled. */
const SETTLED_FRAME_MS = 25;

/**
 * Start the move on a settled frame. The transition's first frames can be stalled by the new page's own work (a phone
 * "+" draft jumped 58% of the move in its first frame after a 108ms stall), so its animations are held at their
 * first frame (which looks exactly like the page before) until two frames arrive less than `SETTLED_FRAME_MS` apart,
 * at most `SETTLE_MAX_MS` (a timer, so a hidden tab never leaves the transition paused).
 */
function playOnSettledFrame(): void {
  if (typeof document.getAnimations !== "function") return;
  const anims = document
    .getAnimations()
    .filter((a) => (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith("::view-transition"));
  if (!anims.length) return;
  for (const a of anims) a.pause();
  let played = false;
  const play = () => {
    if (played) return;
    played = true;
    for (const a of anims) a.play();
  };
  setTimeout(play, SETTLE_MAX_MS);
  let last = -1;
  const frame = (t: number) => {
    if (played) return;
    if (last >= 0 && t - last < SETTLED_FRAME_MS) return play();
    last = t;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function name(el: HTMLElement | null | undefined, n: string, named: HTMLElement[]): void {
  if (!el) return;
  el.style.viewTransitionName = n;
  named.push(el);
}

/**
 * The draft on screen. The caller's ref can be stale: `/draft/new` is keyed by `location.key`, so the composer may
 * have remounted while Start was awaiting. Then fall back to the draft in the document, only when it is unambiguous.
 */
function liveDraftRoot(ref: HTMLElement | null): HTMLElement | null {
  if (ref?.isConnected) return ref;
  const all = document.querySelectorAll<HTMLElement>(".draft-composer:not(.draft-composer--loading)");
  return all.length === 1 ? all[0]! : null;
}

const DRAFT_SHELL = ".draft-composer__composer .chat-composer__shell";
/** The card above the composer (summary, rows, error): it collapses into the composer during the move. */
const DRAFT_CARD = ".draft-composer__box";
/** What is above the card (logo, caption): the stage's snapshot minus the named card, shell and hint. */
const DRAFT_BAND = ".draft-composer__stage-inner";
const BAND_STYLE_ATTR = "data-vs-band";
/** On `<html>` while a promotion transition runs (motion.css: only the live composer's image, no page cross-fade). */
export const PROMOTE_CLASS = "vs-promote";

type Rect = Pick<DOMRect, "left" | "top" | "width" | "bottom">;

/** The card's own paint that a snapshot cannot carry: its backdrop blur (clipped to its top corners). */
export interface CardLook {
  backdropFilter: string;
  radius: string;
}

/**
 * The per-run keyframes of the card and the band above it (pure, tested). One eased progress p drives every edge
 * (the composer group's own move runs on the same duration and curve):
 *   - card (`vs-composer-card`): top lerps card top -> new composer top, bottom IS the composer's top edge
 *     (old composer top -> new composer top), so its height goes from "card top -> composer top" to 0 on exactly the
 *     frames the composer moves. The snapshot is TOP-anchored and clipped by the group, so the card keeps its
 *     background, border, radius and text and slides into the composer, never fading;
 *   - band (`vs-composer-band`, logo + caption): rides on the card's top edge, same height, and fades (motion.css).
 * Both shift by the composer's own x move.
 */
export function bandCss(stage: Rect, card: Rect, oldShell: Rect, newShell: Rect, look?: CardLook): string {
  const r = (n: number) => Math.round(n * 100) / 100;
  const dx = newShell.left - oldShell.left;
  const hCard = r(Math.max(0, oldShell.top - card.top));
  const hBand = r(Math.max(0, card.top - stage.top));
  const cw = r(card.width);
  const sw = r(stage.width);
  const out = [
    `@keyframes vs-card-move{from{transform:translate(${r(card.left)}px,${r(card.top)}px);width:${cw}px;height:${hCard}px}` +
      `to{transform:translate(${r(card.left + dx)}px,${r(newShell.top)}px);width:${cw}px;height:0px}}`,
    `::view-transition-group(vs-composer-card){animation-name:vs-card-move}`,
    `@keyframes vs-band-move{from{transform:translate(${r(stage.left)}px,${r(stage.top)}px);width:${sw}px;height:${hBand}px}` +
      `to{transform:translate(${r(stage.left + dx)}px,${r(newShell.top - hBand)}px);width:${sw}px;height:${hBand}px}}`,
    `::view-transition-group(vs-composer-band){animation-name:vs-band-move}`,
  ];
  if (look && look.backdropFilter && look.backdropFilter !== "none") {
    out.push(
      `::view-transition-group(vs-composer-card){backdrop-filter:${look.backdropFilter};border-radius:${look.radius} ${look.radius} 0 0}`,
    );
  }
  return out.join("\n");
}
/** The x/y translation of a computed `transform` keyframe value (`matrix(...)`, `matrix3d(...)` or `none`). */
export function translateOf(transform: string | undefined): { x: number; y: number } | null {
  if (!transform) return null;
  if (transform === "none") return { x: 0, y: 0 };
  const m = /^matrix(3d)?\(([^)]*)\)$/.exec(transform.trim());
  if (!m) return null;
  const v = m[2]!.split(",").map((n) => Number(n));
  const [x, y] = m[1] ? [v[12], v[13]] : [v[4], v[5]];
  return Number.isFinite(x) && Number.isFinite(y) ? { x: x!, y: y! } : null;
}

/**
 * The composer group's real start and end tops, read from the UA's own keyframes once the transition is ready. The
 * browser places the group where it will paint it (whole pixels, e.g. 568.6 -> 569), not at the fractional rect
 * measured before, and the card's bottom must be that very edge or a hairline shows between them.
 */
function composerGroupEnds(): { from: { x: number; y: number }; to: { x: number; y: number } } | null {
  if (typeof document.getAnimations !== "function") return null;
  const a = document
    .getAnimations()
    .find((x) => (x.effect as KeyframeEffect | null)?.pseudoElement === "::view-transition-group(vs-composer)");
  const frames = (a?.effect as KeyframeEffect | null)?.getKeyframes?.() ?? [];
  if (frames.length < 2) return null;
  const from = translateOf(frames[0]!.transform as string | undefined);
  const to = translateOf(frames[frames.length - 1]!.transform as string | undefined);
  return from && to ? { from, to } : null;
}

const DRAFT_HINT = ".draft-composer__hint";
/** The chat composer's own hint row (a direct child of `.chat-composer`, under the shell). */
const CHAT_HINT = ".chat-composer > .chat-composer__hint";

export function promoteWithTransition(opts: {
  navigate: () => void;
  sessionId: string | undefined;
  rich: boolean;
  draftRoot: HTMLElement | null;
}): void {
  const { navigate, sessionId, rich } = opts;
  const start = startVT();
  const draftRoot = liveDraftRoot(opts.draftRoot);
  if (!rich || !sessionId || !draftRoot) {
    navigate();
    return;
  }
  if (!start) {
    navigateWhenComposerReady(sessionId, navigate);
    return;
  }
  // The first message rises in place once MessageList shows it (under reduced motion it only fades in, M7).
  armSend(sessionId);
  // Reduced motion: an instant swap. A page cross-fade (the only motion left without names) would blend the draft
  // composer into the chat composer, which the owner rules out ("it shouldn't feel like a cross fade ever happens").
  if (prefersReducedMotion()) {
    navigateWhenComposerReady(sessionId, navigate);
    return;
  }
  const named: HTMLElement[] = [];
  let band: { stage: Rect; card: Rect; shell: Rect; look: CardLook } | null = null;
  {
    const draftShell = draftRoot.querySelector<HTMLElement>(DRAFT_SHELL);
    const stage = draftRoot.querySelector<HTMLElement>(DRAFT_BAND);
    const card = draftRoot.querySelector<HTMLElement>(DRAFT_CARD);
    // Paint order = group order: band (stage) under card under composer, so the card slides in under the composer.
    if (draftShell && stage && card) {
      name(stage, "vs-composer-band", named);
      name(card, "vs-composer-card", named);
      const cs = getComputedStyle(card);
      band = {
        stage: stage.getBoundingClientRect(),
        card: card.getBoundingClientRect(),
        shell: draftShell.getBoundingClientRect(),
        look: { backdropFilter: cs.backdropFilter, radius: cs.borderTopLeftRadius },
      };
    }
    name(draftShell, "vs-composer", named);
    name(draftRoot.querySelector<HTMLElement>(DRAFT_HINT), "vs-composer-hint", named);
  }
  // Scopes motion.css's "one composer image, no cross-fade" rules to this transition.
  document.documentElement.classList.add(PROMOTE_CLASS);
  let bandStyle: HTMLStyleElement | null = null;
  let newShell: Rect | null = null;
  const clear = () => {
    for (const el of named) el.style.viewTransitionName = "";
    named.length = 0;
  };
  const clearAll = () => {
    clear();
    bandStyle?.remove();
    bandStyle = null;
    document.documentElement.classList.remove(PROMOTE_CLASS);
  };
  let navigated = false;
  const go = () => {
    if (navigated) return;
    navigated = true;
    flushSync(navigate);
  };
  try {
    const vt = start(async () => {
      clear(); // the old snapshot is taken; the draft may stay mounted under the new view
      go();
      // The chat pane mounts after navigation; wait briefly (timers only) for its composer.
      const paneSel = `.chat-pane[data-session-id="${CSS.escape(sessionId)}"]`;
      const deadline = performance.now() + WAIT_MS;
      let shell: HTMLElement | null = null;
      while (performance.now() < deadline) {
        shell = document.querySelector<HTMLElement>(paneSel)?.querySelector<HTMLElement>(".chat-composer__shell") ?? null;
        if (shell) break;
        await tick();
      }
      if (shell) {
        newShell = shell.getBoundingClientRect();
        name(shell, "vs-composer", named);
        name(shell.closest<HTMLElement>(".chat-composer")?.querySelector<HTMLElement>(CHAT_HINT), "vs-composer-hint", named);
        if (band) {
          bandStyle = document.createElement("style");
          bandStyle.setAttribute(BAND_STYLE_ATTR, "");
          bandStyle.textContent = bandCss(band.stage, band.card, band.shell, newShell, band.look);
          document.head.appendChild(bandStyle);
        }
      }
    });
    // A skipped transition rejects `ready`; that is not an error here.
    vt.ready?.then(() => {
      // Re-anchor the card's bottom edge on the composer group's real (painted) start and end tops.
      const ends = band && bandStyle && newShell ? composerGroupEnds() : null;
      if (ends && band && bandStyle && newShell) {
        const at = (r: Rect, p: { x: number; y: number }): Rect => ({ ...r, left: p.x, top: p.y });
        bandStyle.textContent = bandCss(band.stage, band.card, at(band.shell, ends.from), at(newShell, ends.to), band.look);
      }
      playOnSettledFrame();
    }, () => {});
    vt.finished.catch(() => {}).finally(clearAll);
  } catch {
    clearAll();
    go();
  }
}

/** Whether phase 1 can run: the same conditions under which phase 2 animates the composer. */
function canCollapse(rich: boolean, draftRoot: HTMLElement | null): draftRoot is HTMLElement {
  return rich && !!draftRoot && !!startVT() && !prefersReducedMotion();
}

/**
 * The promotion a Start in progress expects. Three paths navigate a promoted draft, in a fixed order this module
 * never changes: Workspace's stale-draft redirect for `/draft/*` (it fires as soon as the start response flips the
 * session out of `drafting`), Workspace's view flip for a tab draft (same trigger, see `usePromotionHold`) and the
 * composer's own `onStarted`. Whichever runs first while armed plays the transition; the others that arrive while
 * it is in flight run right after it, in the order they came, inside the same update callback (a repeat from the
 * same source is dropped). One tab starts one draft at a time, so a single slot is enough.
 */
export type PromotionSource = "redirect" | "flip" | "started";

let armed: {
  rich: boolean;
  draftRoot: HTMLElement | null;
  at: number;
  inFlight: boolean;
  collapse: Collapse | null;
  playing: PromotionSource | null;
  queued: { source: PromotionSource; navigate: () => void }[];
} | null = null;
const ARM_TTL_MS = 30_000;

/**
 * Tab drafts (a worktree's or a project's "+"): the draft and the live pane share one slot, and Workspace switches
 * them on `session.state`, a store write, not a route change. While a promotion of that draft is armed, Workspace
 * keeps showing the draft (`usePromotionHold`); the switch happens when the hold is released, inside the transition's
 * update callback (or at once when anything disarms it). At most `--vs-dur-collapse` later than the store write.
 */
let held: string | null = null;
const holdListeners = new Set<() => void>();
function setHeld(id: string | null): void {
  if (held === id) return;
  held = id;
  for (const l of holdListeners) l();
}
function subscribeHold(l: () => void): () => void {
  holdListeners.add(l);
  return () => holdListeners.delete(l);
}

/** Whether Workspace should keep showing `sessionId`'s draft although the session already left `drafting`. */
export function usePromotionHold(sessionId: string | null | undefined): boolean {
  const h = useSyncExternalStore(subscribeHold, () => held, () => null);
  return !!sessionId && h === sessionId;
}

/** The session `usePromotionHold` is true for now, if any. */
export const useHeldDraft = (): string | null => useSyncExternalStore(subscribeHold, () => held, () => null);

/**
 * Start pressed: arm the promotion, hold a tab draft's view (`draftSessionId`) and begin phase 1 (the collapse)
 * while the request is in flight.
 */
export function armPromotion(rich: boolean, draftRoot: HTMLElement | null, draftSessionId?: string | null): void {
  armed?.collapse?.restore();
  const collapse = canCollapse(rich, draftRoot) ? startCollapse(draftRoot) : null;
  armed = { rich, draftRoot, at: Date.now(), inFlight: false, collapse, playing: null, queued: [] };
  // A Rich Chat draft is held until its navigation: with a transition, until the move starts; without one, until the
  // chat pane can render its composer (`navigateWhenComposerReady`), so a tab draft never shows neither composer.
  setHeld(rich && draftRoot && draftSessionId ? draftSessionId : null);
}

/** Start settled without navigating (failed, or diverted to a dialog): drop an unused arm and undo the collapse. */
export function disarmPromotion(): void {
  if (armed && !armed.inFlight) {
    armed.collapse?.restore();
    armed = null;
    setHeld(null);
  }
}

/**
 * Navigate a promoted draft. Armed: through `promoteWithTransition` (once), after the collapse's remaining time if
 * it is still running (bounded by `--vs-dur-collapse`); a call from another source while that is in flight is queued
 * behind it. Unarmed: `navigate()`.
 */
export function navigateWithPromotion(
  sessionId: string | undefined,
  navigate: () => void,
  source: PromotionSource = "started",
): void {
  const a = armed;
  if (!a || Date.now() - a.at > ARM_TTL_MS) {
    a?.collapse?.restore();
    armed = null;
    setHeld(null);
    navigate();
    return;
  }
  if (a.inFlight) {
    if (source !== a.playing && !a.queued.some((q) => q.source === source)) a.queued.push({ source, navigate });
    return;
  }
  a.inFlight = true;
  a.playing = source;
  const play = () =>
    promoteWithTransition({
      navigate: () => {
        if (armed === a) armed = null;
        setHeld(null);
        navigate();
        for (const q of a.queued.splice(0)) q.navigate();
      },
      sessionId,
      rich: a.rich,
      draftRoot: a.draftRoot,
    });
  const c = a.collapse;
  if (!c) {
    play();
    return;
  }
  // Wait for the collapse's animations to have finished (they start a frame after Start press), bounded: its
  // remaining time plus `COLLAPSE_SLACK_MS`, so a stalled animation can never hold the navigation.
  let played = false;
  const once = () => {
    if (played) return;
    played = true;
    play();
  };
  void c.done.then(once);
  setTimeout(once, Math.max(0, c.endsAt - performance.now()) + COLLAPSE_SLACK_MS);
}

/** Test seam. */
export function __resetPromotionForTests(): void {
  armed = null;
  setHeld(null);
}
