/**
 * The one clock and curve for what moves on the map: the curve of a split finding its new size (`PANE_MOVE`), and its
 * duration unless the caller asks for a shorter one (the pane slide). Time is counted per painted frame, never more
 * than 17 ms at once, so a slow frame (a chat mounting) delays the motion and does not make it jump.
 */
import { cubicBezier, prefersReducedMotion } from "@/components/chat/motion/motionTokens";
import { PANE_MOVE } from "@/lib/paneGlide";

const MAX_STEP_MS = 17;

export function canAnimate(): boolean {
  return !prefersReducedMotion() && typeof requestAnimationFrame === "function";
}

/** `onStep` gets the eased progress, ending on exactly 1. Returns a cancel. Reduced motion: at once. */
export function tween(onStep: (e: number) => void, onDone?: () => void, duration = PANE_MOVE.duration): () => void {
  if (!canAnimate()) {
    onStep(1);
    onDone?.();
    return () => {};
  }
  const ease = cubicBezier(PANE_MOVE.easing);
  let elapsed = 0;
  let last = performance.now();
  let raf = 0;
  // The first frame already moves: one frame's worth at least.
  let least = 16;
  const frame = (now: number) => {
    elapsed += Math.min(MAX_STEP_MS, Math.max(least, now - last));
    least = 0;
    last = now;
    const k = Math.min(1, elapsed / duration);
    onStep(k < 1 ? ease(k) : 1);
    if (k < 1) raf = requestAnimationFrame(frame);
    else onDone?.();
  };
  raf = requestAnimationFrame(frame);
  return () => cancelAnimationFrame(raf);
}
