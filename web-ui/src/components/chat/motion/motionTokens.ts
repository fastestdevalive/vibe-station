/**
 * Composer motion (MINIMAL-UI item 7) — the one reader of the `--vs-*` motion tokens (`styles/tokens.css`) for
 * the JS-driven parts (draft collapse, scroll tween, sent bubble / reply rise), plus the shared environment checks. CSS reads the same tokens
 * directly, so a tuned value changes both sides at once.
 */

export interface MotionTokens {
  easeOut: string;
  easeMove: string;
  durCollapse: number;
  durMove: number;
  durSent: number;
  /** A CSS length, e.g. "8px". */
  riseSent: string;
  durScroll: number;
  anchor: number;
  durReply: number;
  riseReply: string;
  durReduced: number;
  /** Streaming reply (M11): base reveal pace in words per second, and the most the display may trail. */
  revealWps: number;
  revealMaxLag: number;
  /** Soft fade of each newly revealed word (ms, ease-out, opacity 0 -> 1) and the blur that clears with it (a CSS length). */
  streamFade: number;
  streamBlur: string;
  /** Smooth line scroll: time constant (ms) of the eased follow toward a reply that grew by a line. */
  followTau: number;
}

/** Fallbacks = the approved starting values (used when the tokens are unreadable, e.g. jsdom). */
export const DEFAULT_MOTION: MotionTokens = {
  easeOut: "cubic-bezier(0.2, 0.8, 0.2, 1)",
  easeMove: "cubic-bezier(0.32, 0.72, 0, 1)",
  durCollapse: 220,
  durMove: 380,
  durSent: 260,
  riseSent: "8px",
  durScroll: 420,
  anchor: 0.5,
  durReply: 180,
  riseReply: "6px",
  durReduced: 120,
  revealWps: 40,
  revealMaxLag: 300,
  streamFade: 200,
  streamBlur: "3px",
  followTau: 130,
};

function ms(raw: string, fallback: number): number {
  const v = raw.trim();
  if (!v) return fallback;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return v.endsWith("ms") ? n : v.endsWith("s") ? n * 1000 : n;
}

function num(raw: string, fallback: number): number {
  const n = parseFloat(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

/** Current token values (read live, so tuning `tokens.css` in the sandbox takes effect without a reload). */
export function motionTokens(el: Element = document.documentElement): MotionTokens {
  if (typeof getComputedStyle === "undefined") return DEFAULT_MOTION;
  const cs = getComputedStyle(el);
  const get = (name: string) => cs.getPropertyValue(name);
  const d = DEFAULT_MOTION;
  return {
    easeOut: get("--vs-ease-out").trim() || d.easeOut,
    easeMove: get("--vs-ease-move").trim() || d.easeMove,
    durCollapse: ms(get("--vs-dur-collapse"), d.durCollapse),
    durMove: ms(get("--vs-dur-move"), d.durMove),
    durSent: ms(get("--vs-dur-sent"), d.durSent),
    riseSent: get("--vs-rise-sent").trim() || d.riseSent,
    durScroll: ms(get("--vs-dur-scroll"), d.durScroll),
    anchor: num(get("--vs-anchor"), d.anchor),
    durReply: ms(get("--vs-dur-reply"), d.durReply),
    riseReply: get("--vs-rise-reply").trim() || d.riseReply,
    durReduced: ms(get("--vs-dur-reduced"), d.durReduced),
    revealWps: num(get("--vs-reveal-wps"), d.revealWps),
    revealMaxLag: ms(get("--vs-reveal-max-lag"), d.revealMaxLag),
    streamFade: ms(get("--vs-stream-fade"), d.streamFade),
    streamBlur: get("--vs-stream-blur").trim() || d.streamBlur,
    followTau: ms(get("--vs-follow-tau"), d.followTau),
  };
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** `cubic-bezier(x1, y1, x2, y2)` -> an easing function on [0, 1] (Newton iterations on x). */
export function cubicBezier(css: string): (t: number) => number {
  const m = /cubic-bezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\)/.exec(css);
  if (!m) return (t) => t;
  const [x1, y1, x2, y2] = m.slice(1, 5).map(Number) as [number, number, number, number];
  const at = (a: number, b: number, s: number) => 3 * (1 - s) * (1 - s) * s * a + 3 * (1 - s) * s * s * b + s * s * s;
  const slope = (a: number, b: number, s: number) => 3 * (1 - s) * (1 - s) * a + 6 * (1 - s) * s * (b - a) + 3 * s * s * (1 - b);
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let s = t;
    for (let i = 0; i < 10; i++) {
      const x = at(x1, x2, s) - t;
      const dx = slope(x1, x2, s);
      if (Math.abs(x) < 1e-5 || !dx) break;
      s -= x / dx;
    }
    return at(y1, y2, Math.min(1, Math.max(0, s)));
  };
}

/**
 * The time (ms) at which a `dur`-long tween on `easeCss` has covered `fraction` of its distance. The sent bubble
 * waits this long so it appears where it stays instead of travelling with the anchor scroll.
 */
export function settleTime(easeCss: string, dur: number, fraction = 0.98): number {
  if (dur <= 0) return 0;
  const ease = cubicBezier(easeCss);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (ease(mid) >= fraction) hi = mid;
    else lo = mid;
  }
  return Math.round(hi * dur);
}

/** Writes a scroll position. The chat list passes its single scroll writer so every frame is recorded as its own. */
export type ScrollWrite = (top: number) => void;

const INTERRUPTS = ["wheel", "touchstart", "keydown", "mousedown"] as const;

/**
 * The frame loop both scroll animators share. `onDone(arrived)` runs once. A wheel / touch / key / press from the reader
 * cancels, and so does another writer moving the view (a find or outline jump). The browser clamping the view to the
 * end (the viewport grew as a send's composer collapsed, or the content shrank) is not a move: that frame writes
 * nothing, so the owner's resize pass can put the view back before paint (writing would clamp again and record the
 * clamp as ours); still clamped a frame later, `frame` is told the clamped position and goes on from it.
 * `frame` returns the position to write (if any) and whether it arrived. Returns a cancel function.
 */
function scrollLoop(
  el: HTMLElement,
  write: ScrollWrite,
  onDone: ((arrived: boolean) => void) | undefined,
  frame: (now: number, clampedTo: number | null) => { top?: number; arrived?: boolean },
): () => void {
  let finished = false;
  let raf = 0;
  const done = (arrived: boolean) => {
    if (finished) return;
    finished = true;
    for (const ev of INTERRUPTS) el.removeEventListener(ev, cancel);
    onDone?.(arrived);
  };
  const cancel = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    done(false);
  };
  let wrote = el.scrollTop;
  let skipped = false;
  const step = (now: number) => {
    let clampedTo: number | null = null;
    if (Math.abs(el.scrollTop - wrote) > 2) {
      const end = el.scrollHeight - el.clientHeight;
      if (!(el.scrollTop < wrote && end > 0 && Math.abs(el.scrollTop - end) <= 1)) return cancel(); // another writer
      if (!skipped) {
        skipped = true;
        raf = requestAnimationFrame(step);
        return;
      }
      clampedTo = wrote = el.scrollTop;
    }
    skipped = false;
    const r = frame(now, clampedTo);
    if (r.top != null) {
      write(r.top);
      wrote = el.scrollTop;
    }
    if (r.arrived) {
      raf = 0;
      done(true);
    } else raf = requestAnimationFrame(step);
  };
  for (const ev of INTERRUPTS) el.addEventListener(ev, cancel, { passive: true, once: true });
  raf = requestAnimationFrame(step);
  return cancel;
}

/**
 * Tween `el.scrollTop` to `target` with `--vs-ease-move` (never a transform: `.chat-message-list` must stay
 * untransformed, the jump-to-bottom button is positioned against `.chat-pane__viewport`). Reduced motion jumps.
 * A getter target is read every frame, so a target that moves mid-tween (the viewport resized) is steered to.
 * Cancelled as `scrollLoop` describes. Returns a cancel function; `onDone(arrived)` runs once.
 */
export function animateScrollTop(
  el: HTMLElement,
  to: number | (() => number),
  onDone?: (arrived: boolean) => void,
  write: ScrollWrite = (top) => {
    el.scrollTop = top;
  },
): () => void {
  const t = motionTokens();
  const start = el.scrollTop;
  const targetNow = typeof to === "function" ? to : () => to;
  const target = targetNow();
  if (prefersReducedMotion() || t.durScroll <= 0 || Math.abs(target - start) < 1 || typeof requestAnimationFrame !== "function") {
    write(target);
    onDone?.(true);
    return () => {};
  }
  const ease = cubicBezier(t.easeMove);
  const t0 = performance.now();
  return scrollLoop(el, write, onDone, (now) => {
    const k = Math.min(1, (now - t0) / t.durScroll);
    const end = targetNow();
    return { top: start + (end - start) * ease(k), arrived: k >= 1 };
  });
}

/** Follow glide (M11): the most a follow moves the view in one frame, how fast it speeds up, and the share of the
 *  remaining distance it may cover per frame (its ease-out). */
export const FOLLOW_MAX_STEP_PX = 48;
const FOLLOW_ACCEL_PX = 8;
const FOLLOW_APPROACH = 0.2;

/**
 * One frame of the eased follow (smooth line scroll, M11): move `pos` toward `target` by the share of the gap an
 * exponential approach with time constant `tauMs` covers in `dtMs` (`1 - exp(-dt/tau)`). Frame-rate independent:
 * two 8ms frames land where one 16ms frame does. Never overshoots, never moves away from the target.
 */
export function easeFollowStep(pos: number, target: number, dtMs: number, tauMs: number): number {
  if (tauMs <= 0 || dtMs <= 0) return dtMs > 0 ? target : pos;
  return pos + (target - pos) * (1 - Math.exp(-dtMs / tauMs));
}

/** A frame gap longer than this (a stall, a background tab) counts as this long for the eased follow. */
const FOLLOW_MAX_DT = 64;

/**
 * Glide `el.scrollTop` to a target that may still be moving (a diagram whose height lands a frame later), with a
 * capped speed instead of a fixed duration: each frame it speeds up by `FOLLOW_ACCEL_PX`, never exceeds
 * `FOLLOW_MAX_STEP_PX` or `FOLLOW_APPROACH` of what is left (ease-out), and re-reads the target, so late growth only
 * lengthens the glide and never lands in one frame. Reduced motion: one write. A wheel / touch / key from the
 * reader cancels it, and so does any other writer moving the view (a find or outline jump): it is never overridden.
 * A clamp to the end is not another writer (see `scrollLoop`).
 *
 * `easeTauMs` (smooth line scroll, M11): a small gap (a reply growing by a line) is followed with an exponential ease
 * (`easeFollowStep`, time constant `easeTauMs`) from a float position, so the reply reads as one steady drift instead
 * of a line-sized snap; a gap over `FOLLOW_MAX_STEP_PX` (a whole block landing) switches to the capped glide above
 * until it arrives. Still one follower: the caller's single tween slot owns it either way.
 * Returns a cancel function; `onDone(arrived)` runs once.
 */
export function followScrollTop(
  el: HTMLElement,
  to: () => number,
  onDone?: (arrived: boolean) => void,
  write: ScrollWrite = (top) => {
    el.scrollTop = top;
  },
  easeTauMs?: number,
): () => void {
  if (prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
    write(to());
    onDone?.(true);
    return () => {};
  }
  let glide = easeTauMs == null;
  let v = 0;
  let pos = el.scrollTop;
  let last = typeof performance !== "undefined" ? performance.now() : 0;
  return scrollLoop(el, write, onDone, (now, clampedTo) => {
    const t = typeof now === "number" ? now : performance.now();
    const dt = Math.min(FOLLOW_MAX_DT, Math.max(0, t - last));
    last = t;
    if (clampedTo != null) pos = clampedTo; // the content really ends there: go on from it
    const target = to();
    const left = target - pos;
    // Arrived (an eased follow never steps back toward a target behind it: that is a clamp, already applied).
    if (Math.abs(left) < 0.5 || (!glide && left < 0)) return { top: left > -0.5 ? target : undefined, arrived: true };
    if (!glide && left > FOLLOW_MAX_STEP_PX) glide = true; // a whole block landed: the capped glide takes it
    if (glide) {
      v = Math.min(v + FOLLOW_ACCEL_PX, FOLLOW_MAX_STEP_PX, Math.max(1, Math.abs(left) * FOLLOW_APPROACH));
      pos += Math.sign(left) * Math.min(v, Math.abs(left));
    } else {
      pos = easeFollowStep(pos, target, dt, easeTauMs!);
    }
    return { top: pos };
  });
}
