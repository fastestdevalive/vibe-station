import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { canAnimate, reducedMotion, settleRows } from "./motion";

/** Longer than the pane's width transition (`--transition-fast`), in case `transitionend` never comes. */
const PANE_FALLBACK_MS = 250;

/**
 * Collapsing the desktop sidebar: the panel keeps its expanded width and stays mounted while the pane's width
 * transition clips it away, so only the panel moves and the rail stays put. `moving` = fix the panel's width.
 */
export function useSidebarPanelMotion(panelRef: RefObject<HTMLDivElement | null>, collapsed: boolean) {
  const [state, setState] = useState({ collapsed, moving: false });
  const animates = canAnimate() && !reducedMotion();
  if (state.collapsed !== collapsed) setState({ collapsed, moving: animates });
  const moving = state.collapsed === collapsed ? state.moving : animates;
  const first = useRef(true);

  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return undefined;
    }
    const panel = panelRef.current;
    panel?.toggleAttribute("inert", collapsed);
    if (!moving) return undefined;
    const pane = panel?.closest(".pane-left");
    const done = () => setState((s) => ({ ...s, moving: false }));
    if (!panel || !pane) {
      done();
      return undefined;
    }
    if (!collapsed) settleRows(panel);
    const onEnd = (e: Event) => {
      if (e.target === pane && (e as TransitionEvent).propertyName === "width") done();
    };
    pane.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(done, PANE_FALLBACK_MS);
    return () => {
      pane.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
    // Keyed on the toggle: `moving` is settled by the render that flipped it.
  }, [collapsed]);

  return { mounted: !collapsed || moving, moving };
}
