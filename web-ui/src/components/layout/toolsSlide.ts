/**
 * Tools pane slide (MINIMAL-UI item M12): the pure half of `useToolsSlide`. A programmatic open / close of the tools
 * pane (or a fit change of a content-less pane) moves three lengths along the split axis together, on one eased
 * progress: the tools Panel, the split handle beside it and the desktop window rail. Each frame re-reads the target
 * (the fit report, the user's split or the rail can land a commit later), so the slide always ends exactly where the
 * library's / the fit's own layout puts the pane once the overrides drop.
 */

/** The three animated lengths, in px. */
export interface SlideLengths {
  /** The tools Panel along the split axis. */
  px: number;
  /** The split handle along the split axis (0 when it is hidden at that end). */
  handle: number;
  /** The desktop window rail's width (0 when it is not shown at that end). */
  rail: number;
}

export const ZERO_LENGTHS: SlideLengths = { px: 0, handle: 0, rail: 0 };

/** What decides the tools Panel's settled size. */
export interface SlideGeometry {
  /** Is the tools pane in the split at this end? */
  open: boolean;
  /** The PanelGroup's current size along the split axis. */
  groupMain: number;
  /** The rail's current width (it sits beside the group, so a rail that grows takes from the group). */
  railNow: number;
  /** The rail width at this end (0 when it is hidden). */
  railTarget: number;
  /** Horizontal split (the rail shares the group's axis); vertical (phones, stacked) it does not. */
  horizontal: boolean;
  /** The handle's natural size along the axis. */
  handleNatural: number;
  /** The fit (`ToolsFitContext`) in px, or null for the user's split. */
  fitPx: number | null;
  /** The library's size of the tools Panel in percent (the user's split). */
  sizePct: number;
  /** The fit cap: the agent keeps this share of the group (`maxWidth/maxHeight: 80%`). */
  fitCap?: number;
}

/** Where the three lengths settle for `g`: the same arithmetic the library (flex-grow) and the fit (flex-basis) do. */
export function settledLengths(g: SlideGeometry): SlideLengths {
  if (!g.open) return ZERO_LENGTHS;
  const rail = g.railTarget;
  // The group's size once the rail has its end width.
  const groupFinal = Math.max(0, g.groupMain + (g.horizontal ? g.railNow - rail : 0));
  if (g.fitPx != null) {
    return { px: Math.max(0, Math.min(g.fitPx, (g.fitCap ?? 0.8) * groupFinal)), handle: 0, rail };
  }
  const handle = g.handleNatural;
  return { px: Math.max(0, ((groupFinal - handle) * g.sizePct) / 100), handle, rail };
}

/** One slide: where it started, when, and how long it runs. */
export interface SlidePlan {
  from: SlideLengths;
  start: number;
  dur: number;
  ease: (t: number) => number;
}

/** The frame at `now` toward `target`: `done` once the progress reaches 1, which lands exactly on `target`. */
export function slideFrame(plan: SlidePlan, now: number, target: SlideLengths): { at: SlideLengths; done: boolean } {
  const t = plan.dur > 0 ? Math.min(1, Math.max(0, (now - plan.start) / plan.dur)) : 1;
  if (t >= 1) return { at: target, done: true };
  const e = plan.ease(t);
  const mix = (a: number, b: number) => a + (b - a) * e;
  return {
    at: { px: mix(plan.from.px, target.px), handle: mix(plan.from.handle, target.handle), rail: mix(plan.from.rail, target.rail) },
    done: false,
  };
}

/**
 * The content box during a slide: the larger end, so the pane's content keeps its final (opening) or its starting
 * (closing) size and is clipped by the Panel instead of reflowing every frame.
 */
export function slideBox(from: SlideLengths, target: SlideLengths): number {
  return Math.max(from.px, target.px);
}
