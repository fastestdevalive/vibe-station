import { motionTokens } from "@/components/chat/motion/motionTokens";
import { CHAT_COMPOSER_PLACEHOLDER } from "@/components/chat/composerCopy";

/**
 * Draft -> live, phase 1 (MINIMAL-UI item 7, M3): at Start press the composer grows over the draft card's gutters so the
 * composer is already the chat composer's width and look when the move starts; the composer itself stays exactly
 * where it is. The card above it does NOT change here: it collapses into the composer during the move, together
 * with it, in the View Transition (`promotionTransition.ts`, group `vs-composer-card`).
 *
 * Plain WAAPI on the still-mounted draft, started at Start press, so it runs while the start request is in flight:
 *   - fade: the quote line and the Discard x (they are not part of the composer);
 *   - the editor: the typed prompt (or the draft's own placeholder) fades out and the CHAT composer's placeholder
 *     fades in where its placeholder renders, so the composer ends looking like the chat composer it becomes (the
 *     prompt reappears as the first bubble). The composer's chrome stays: attach, toolbar, Start, and the shortcut
 *     bar under the box (owner: the transition feels natural only if the composer keeps its own chrome);
 *   - the card is NOT touched (owner: the cards keep their background and border until they collapse, and they
 *     collapse into the composer during the move, phase 2). Only the composer grows over the card's side and bottom
 *     gutters (its 14px inset -> 0 there, and over the card's 1px border), so the shell is the box's outer width,
 *     which is the chat composer's width (M2), and the move keeps a constant width; the card's bottom corners take
 *     the shell's radius under it. The gutter above the shell stays: it is part of the card;
 *   - pin: `.draft-composer__stage-inner` (held `position: relative`) animates `top` so the shell's top stays put.
 *     Every changing value runs the same duration and easing and the shell's offset is linear in them, so an offset
 *     to the measured end value on that same curve cancels the reflow. It is `top`, NOT `translate`, on purpose:
 *     heights only animate on the main thread while a `translate` runs on the compositor, and under main-thread
 *     load the two drifted apart (the shell wobbled by up to ~25px); `top` is sampled on the same main-thread frame
 *     as the layout it cancels.
 *
 * `restore()` (Start failed or was diverted) plays it all back and removes every inline style it added.
 */

export interface Collapse {
  /** `performance.now()` by which phase 1 should have finished (its duration from Start press). */
  endsAt: number;
  /** Settles when every phase-1 animation has actually finished; phase 2 must not capture a half-widened composer. */
  done: Promise<void>;
  restore(): void;
}

const FADE_SEL = [".draft-quote-line", ".draft-composer__discard"];
/** Marks the chat placeholder shown in the draft editor during the collapse (removed on restore). */
const GHOST_ATTR = "data-vs-placeholder";
/** On the draft root while a promotion runs: its controls are `disabled` (submitting) but must look exactly like the
 *  chat composer's they hand over to (motion.css), never dimmed (M3). Removed on restore. */
const PROMOTING_ATTR = "data-vs-promoting";

const STAGE_HOLD: Partial<CSSStyleDeclaration> = { position: "relative" };
/** The pin's offset adds to the body's scrollable overflow; a scrollbar appearing would narrow the shell (M2). */
const BODY_HOLD: Partial<CSSStyleDeclaration> = { overflowY: "hidden" };

function setInline(el: HTMLElement, style: Partial<CSSStyleDeclaration> | Keyframe): void {
  for (const [k, v] of Object.entries(style)) {
    if (k === "offset" || k === "easing" || k === "composite") continue;
    (el.style as unknown as Record<string, string>)[k] = String(v);
  }
}

function clearInline(el: HTMLElement, style: Partial<CSSStyleDeclaration> | Keyframe): void {
  for (const k of Object.keys(style)) (el.style as unknown as Record<string, string>)[k] = "";
}

export function startCollapse(draftRoot: HTMLElement): Collapse | null {
  const stage = draftRoot.querySelector<HTMLElement>(".draft-composer__stage-inner");
  const body = draftRoot.querySelector<HTMLElement>(".draft-composer__body");
  const box = draftRoot.querySelector<HTMLElement>(".draft-composer__box");
  const inset = draftRoot.querySelector<HTMLElement>(".draft-composer__composer");
  const shell = inset?.querySelector<HTMLElement>(".chat-composer__shell");
  if (!stage || !box || !inset || !shell || typeof shell.animate !== "function") return null;
  const t = motionTokens();
  const opts: KeyframeAnimationOptions = { duration: t.durCollapse, easing: t.easeMove, fill: "forwards" };

  const fade = FADE_SEL.flatMap((s) => [...draftRoot.querySelectorAll<HTMLElement>(s)]);
  // The editor: what it shows now (prompt text, or the draft's own placeholder) out, the chat's placeholder in.
  const content = shell.querySelector<HTMLElement>(".chat-skill-editor__content");
  const editorOut = content
    ? [content, ...(content.parentElement?.querySelectorAll<HTMLElement>(`:scope > .chat-skill-editor__placeholder`) ?? [])]
    : [];
  fade.push(...editorOut);
  let ghost: HTMLElement | null = null;
  if (content?.parentElement) {
    ghost = document.createElement("div");
    ghost.className = "chat-skill-editor__placeholder";
    ghost.setAttribute("aria-hidden", "true");
    ghost.setAttribute(GHOST_ATTR, "");
    ghost.textContent = CHAT_COMPOSER_PLACEHOLDER;
    content.parentElement.appendChild(ghost);
  }
  // The card keeps its whole look (background, border, blur, radius): only the composer grows over the card's side
  // and bottom gutters (and the card's border there, which its own border then covers), so it is the chat composer's
  // width (the box's outer width, M2). The card's bottom corners take the composer's radius so they stay under it.
  const boxCs = getComputedStyle(box);
  const insetCs = getComputedStyle(inset);
  const shellRadius = getComputedStyle(shell).borderBottomLeftRadius;
  const boxFrom: Keyframe = {
    borderBottomLeftRadius: boxCs.borderBottomLeftRadius,
    borderBottomRightRadius: boxCs.borderBottomRightRadius,
  };
  const boxTo: Keyframe = { borderBottomLeftRadius: shellRadius, borderBottomRightRadius: shellRadius };
  const insetFrom: Keyframe = {
    paddingRight: insetCs.paddingRight,
    paddingBottom: insetCs.paddingBottom,
    paddingLeft: insetCs.paddingLeft,
    marginRight: insetCs.marginRight,
    marginBottom: insetCs.marginBottom,
    marginLeft: insetCs.marginLeft,
  };
  const insetTo: Keyframe = {
    paddingRight: "0px",
    paddingBottom: "0px",
    paddingLeft: "0px",
    marginRight: `-${boxCs.borderRightWidth}`,
    marginBottom: `-${boxCs.borderBottomWidth}`,
    marginLeft: `-${boxCs.borderLeftWidth}`,
  };

  // Measure where the shell ends up: apply the end state inline, read, undo (one sync layout).
  const top0 = shell.getBoundingClientRect().top;
  setInline(box, boxTo);
  setInline(inset, insetTo);
  const top1 = shell.getBoundingClientRect().top;
  clearInline(box, boxTo);
  clearInline(inset, insetTo);
  const dy = Math.round((top0 - top1) * 100) / 100;

  const anims: Animation[] = [];
  for (const el of fade) anims.push(el.animate([{ opacity: getComputedStyle(el).opacity }, { opacity: 0 }], opts));
  anims.push(box.animate([boxFrom, boxTo], opts));
  anims.push(inset.animate([insetFrom, insetTo], opts));
  if (ghost) anims.push(ghost.animate([{ opacity: 0 }, { opacity: 1 }], opts));
  draftRoot.setAttribute(PROMOTING_ATTR, "");
  setInline(stage, STAGE_HOLD);
  // Only when it does not scroll already: hiding an existing scrollbar would widen the content instead.
  const holdBody = !!body && body.scrollHeight <= body.clientHeight;
  if (holdBody) setInline(body!, BODY_HOLD);
  anims.push(stage.animate([{ top: "0px" }, { top: `${dy}px` }], opts));

  // One clock for all of them, starting now: a new animation is otherwise "pending" until its first frame, which
  // Start's own re-render can delay by tens of ms, so it would end after `endsAt` (phase 2 then captured a not yet
  // settled draft). With an explicit start time a late frame just jumps ahead, and every value (heights, pin,
  // fades) is sampled at the same time on every frame.
  const now = document.timeline?.currentTime;
  if (typeof now === "number") for (const a of anims) a.startTime = now;

  let restored = false;
  return {
    endsAt: performance.now() + t.durCollapse,
    done: Promise.all(anims.map((a) => a.finished)).then(
      () => {},
      () => {},
    ),
    restore() {
      if (restored) return;
      restored = true;
      const undo = () => {
        for (const a of anims) a.cancel();
        clearInline(stage, STAGE_HOLD);
        draftRoot.removeAttribute(PROMOTING_ATTR);
        ghost?.remove();
        if (holdBody) clearInline(body!, BODY_HOLD);
      };
      if (!draftRoot.isConnected) return undo();
      let left = anims.length;
      for (const a of anims) {
        try {
          a.reverse();
        } catch {
          left = 0;
          break;
        }
        const one = () => {
          left -= 1;
          if (left === 0) undo();
        };
        a.finished.then(one, one);
      }
      if (left === 0) undo();
    },
  };
}
