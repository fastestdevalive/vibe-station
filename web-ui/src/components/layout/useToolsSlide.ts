import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { ImperativePanelHandle } from "react-resizable-panels";
import { cubicBezier, motionTokens, prefersReducedMotion } from "@/components/chat/motion/motionTokens";
import { settledLengths, slideBox, slideFrame, type SlideLengths, type SlidePlan } from "./toolsSlide";
import {
  initialToolsPane,
  toolsCause,
  toolsMotionView,
  toolsPaneReducer,
  toolsShape,
  type ToolsIntent,
  type ToolsMotionView,
  type ToolsPaneEvent,
  type ToolsPaneInputs,
  type ToolsPaneState,
} from "./toolsPaneMachine";

/**
 * Tools pane slide (MINIMAL-UI M12): runs the tools pane machine (`toolsPaneMachine.ts`) and is the ONE place that
 * applies its motion to the DOM.
 *
 * The machine runs during render, so a hold (the closing pane, the leaving list, the leaving content column) is in
 * the same commit as the change itself and nothing disappears for a frame. A size motion ("pane", "content") sets
 * `data-tools-slide` ("h" / "v") plus three px vars (`--ts-px` Panel, `--ts-handle` split handle, `--ts-box` the
 * content's fixed size) on the top PanelGroup and `--ts-rail` on the window rail; `workspace.css` turns them into
 * `!important` sizes, so the library's own layout (and the fit's flex-basis) underneath are never rewritten: nothing
 * is autosaved, and dropping the overrides at the end lands on the same pixels. The content box keeps one size and is
 * clipped by the Panel: anchored to the edge facing the agent for "pane" (it slides in / out), to the far edge for
 * "content" (`data-tools-anchor="far"`: the docked list stays put, the content column is revealed / covered). The
 * "list" motion only times the list's own CSS slide (DockedListLayout). A change mid-motion starts the next one from
 * the current lengths.
 */

export interface ToolsSlideElements {
  group: HTMLElement;
  panel: HTMLElement;
  handle: HTMLElement | null;
  rail: HTMLElement | null;
}

/** Whether a slide may run at all (no reduced motion, a frame clock to drive it). */
function canSlide(): boolean {
  return !prefersReducedMotion() && typeof requestAnimationFrame === "function";
}

export interface ToolsSlideParams {
  /** The tools pane is in the split (the size motion's end state). */
  inSplit: boolean;
  /** The fit (`ToolsFitContext`) in px, or null for the user's split. */
  fitPx: number | null;
  /** The window rail is shown at the end state. */
  rail: boolean;
  vertical: boolean;
  /** A map is on screen and wants to know where the slide ends. */
  map: boolean;
}

export interface ToolsPaneHandle {
  state: ToolsPaneState;
  motion: ToolsMotionView;
  dispatch: (e: ToolsPaneEvent) => void;
}

/**
 * Runs the machine on `inputs` (what the pane shows) under `intent` (the store's pending toggle,
 * `layoutTransitionHint`) during render: derived state, so the change and its hold land in one commit.
 */
export function useToolsPaneMachine(inputs: ToolsPaneInputs, intent: ToolsIntent): ToolsPaneHandle {
  const shapeOf = (i: ToolsPaneInputs) => toolsShape(i.open, i.list, i.content);
  const [st, setSt] = useState<{ m: ToolsPaneState; seen: ToolsPaneInputs }>(() => ({
    m: initialToolsPane(shapeOf(inputs)),
    seen: inputs,
  }));
  let { m } = st;
  const cause = toolsCause(st.seen, inputs, intent);
  if (cause) {
    m = toolsPaneReducer(m, { type: "VIEW", shape: shapeOf(inputs), cause: canSlide() ? cause : "snap" });
    setSt({ m, seen: inputs });
  }
  const dispatch = useCallback((e: ToolsPaneEvent) => setSt((s) => ({ ...s, m: toolsPaneReducer(s.m, e) })), []);
  return { state: m, motion: toolsMotionView(m), dispatch };
}

function findElements(layout: HTMLElement | null): ToolsSlideElements | null {
  const panel = layout?.querySelector<HTMLElement>(".tools-split-panel") ?? null;
  const group = panel?.parentElement ?? null;
  if (!layout || !panel || !group) return null;
  return {
    group,
    panel,
    handle: group.querySelector<HTMLElement>(":scope > .resize-handle"),
    rail: layout.querySelector<HTMLElement>(":scope > .tools-rail"),
  };
}

function clearElements(els: ToolsSlideElements | null): void {
  if (!els) return;
  els.group.removeAttribute("data-tools-slide");
  els.group.removeAttribute("data-tools-anchor");
  for (const v of ["--ts-px", "--ts-handle", "--ts-box"]) els.group.style.removeProperty(v);
  els.rail?.removeAttribute("data-tools-slide");
  els.rail?.style.removeProperty("--ts-rail");
}

/**
 * How wide the main column will be beside the tools pane once the slide ends, on `.main-stack`: the map frames itself
 * for it while the pane moves (MapView). A stacked split changes no width.
 */
function publishEndWidth(els: ToolsSlideElements, target: SlideLengths, vertical: boolean): void {
  const stack = els.group.closest<HTMLElement>(".main-stack");
  if (!stack || vertical) return;
  const railNow = els.rail?.getBoundingClientRect().width ?? 0;
  const end = stack.getBoundingClientRect().width + railNow - target.rail - target.px - target.handle;
  stack.dataset.mapEndW = String(Math.round(end));
}

type SplitEnd = { open: boolean; fitPx: number | null; rail: boolean };

export function useToolsSlide(
  layoutRef: RefObject<HTMLElement | null>,
  toolsPanelRef: RefObject<ImperativePanelHandle | null>,
  openPanel: () => void,
  { state, motion, dispatch }: ToolsPaneHandle,
  params: ToolsSlideParams,
): void {
  const pRef = useRef(params);
  // `sized`: the motion moves the pane's lengths ("pane" / "content"); a "list" motion only runs its clock.
  const run = useRef<{ seq: number; plan: SlidePlan; raf: number; last: SlideLengths; sized: boolean } | null>(null);
  const prev = useRef<SplitEnd>({ open: params.inSplit, fitPx: params.fitPx, rail: params.rail });
  // The handle's and the rail's own sizes, read while no override is applied (a running slide reuses them).
  const natural = useRef({ handle: 0, rail: 0 });
  const anchorRef = useRef(motion.anchor);
  anchorRef.current = motion.anchor;

  // The lengths the pane settles at for an end state, measured from the live DOM.
  const settled = useCallback(
    (els: ToolsSlideElements, end: SplitEnd) => {
      const horizontal = !pRef.current.vertical;
      const rect = els.group.getBoundingClientRect();
      return settledLengths({
        open: end.open,
        groupMain: horizontal ? rect.width : rect.height,
        railNow: els.rail?.getBoundingClientRect().width ?? 0,
        railTarget: end.rail ? natural.current.rail : 0,
        horizontal,
        handleNatural: natural.current.handle,
        fitPx: end.fitPx,
        sizePct: toolsPanelRef.current?.getSize() ?? 0,
      });
    },
    [toolsPanelRef],
  );
  // A shape with content has no fit; known from the change itself, before the fit report catches up a commit later.
  const toRef = useRef(state.motion?.to);
  toRef.current = state.motion?.to;
  const endOf = (p: ToolsSlideParams): SplitEnd => ({
    open: p.inSplit,
    fitPx: toRef.current === "content" || toRef.current === "both" ? null : p.fitPx,
    rail: p.rail,
  });

  const stop = useCallback(() => {
    const r = run.current;
    run.current = null;
    if (r) cancelAnimationFrame(r.raf);
    clearElements(findElements(layoutRef.current));
    // Apart from the elements: a closed pane's Panel is already gone.
    layoutRef.current?.querySelector(".main-stack")?.removeAttribute("data-map-end-w");
  }, [layoutRef]);

  const frame = useCallback(
    (now: number) => {
      const r = run.current;
      if (!r) return;
      const els = findElements(layoutRef.current);
      const target = els ? settled(els, endOf(pRef.current)) : r.last;
      const { at, done } = slideFrame(r.plan, now, target);
      r.last = at;
      if (done || (r.sized && !els)) {
        // Every hold ends in the commit that drops the overrides, so no end state shows for a frame first.
        flushSync(() => dispatch({ type: "SLIDE_DONE", seq: r.seq }));
        stop();
        return;
      }
      if (r.sized && els) {
        if (pRef.current.map) publishEndWidth(els, target, pRef.current.vertical);
        applyLengths(els, at, slideBox(r.plan.from, target), pRef.current.vertical, anchorRef.current);
      }
      r.raf = requestAnimationFrame(frame);
    },
    [layoutRef, settled, stop, dispatch],
  );

  const m = state.motion;
  useLayoutEffect(() => {
    pRef.current = params;
    const before = prev.current;
    prev.current = endOf(params);
    const els = findElements(layoutRef.current);
    if (!m) {
      if (run.current) stop();
      return;
    }
    const r = run.current;
    if (r && r.seq === m.seq) {
      // Same motion, a later commit (the fit lands after the change): give the content box its real size before paint.
      if (r.sized && els) applyLengths(els, r.last, slideBox(r.plan.from, settled(els, prev.current)), params.vertical, motion.anchor);
      return;
    }
    const sized = motion.anchor != null && !!els;
    if (sized && els && !(r?.sized)) natural.current = measureNatural(els, params.vertical);
    const from = r?.sized ? r.last : sized && els ? settled(els, before) : { px: 0, handle: 0, rail: 0 };
    if (r) cancelAnimationFrame(r.raf);
    // Layout's own effect expands the Panel after paint; expanding here (idempotent) gives the first frame its
    // real target, so the content box never lays out at 0 for a frame.
    if (params.inSplit && !before.open) openPanel();
    const t = motionTokens();
    const plan: SlidePlan = { from, start: performance.now(), dur: t.durMove, ease: cubicBezier(t.easeMove) };
    if (sized && els) {
      // First painted frame = the start lengths (set before paint, in this layout effect).
      const target = settled(els, prev.current);
      if (params.map) publishEndWidth(els, target, params.vertical);
      applyLengths(els, from, slideBox(from, target), params.vertical, motion.anchor);
    } else if (r?.sized) {
      clearElements(els);
    }
    run.current = { seq: m.seq, plan, last: from, sized, raf: requestAnimationFrame(frame) };
  });

  useLayoutEffect(() => stop, [stop]);
}

/** The split handle's size along the axis (its declared size even while hidden) and the rail column's width token. */
function measureNatural(els: ToolsSlideElements, vertical: boolean): { handle: number; rail: number } {
  const hs = els.handle ? getComputedStyle(els.handle) : null;
  const rail = parseFloat(getComputedStyle(els.group).getPropertyValue("--tools-rail-col-w")) || 0;
  return { handle: hs ? parseFloat(vertical ? hs.height : hs.width) || 0 : 0, rail };
}

function applyLengths(
  els: ToolsSlideElements,
  at: SlideLengths,
  box: number,
  vertical: boolean,
  anchor: "near" | "far" | null,
): void {
  els.group.setAttribute("data-tools-slide", vertical ? "v" : "h");
  if (anchor === "far") els.group.setAttribute("data-tools-anchor", "far");
  else els.group.removeAttribute("data-tools-anchor");
  els.group.style.setProperty("--ts-px", `${at.px}px`);
  els.group.style.setProperty("--ts-handle", `${at.handle}px`);
  els.group.style.setProperty("--ts-box", `${box}px`);
  if (els.rail) {
    els.rail.setAttribute("data-tools-slide", "");
    els.rail.style.setProperty("--ts-rail", `${at.rail}px`);
  }
}
