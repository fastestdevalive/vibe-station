import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * How much of the main column the tools pane covers, as `--map-tools-w` (beside) or `--map-tools-h` (above) on
 * `.main-stack`; `map.css` keeps the map layer clear of it. Written from a ResizeObserver, so the map narrows with the
 * tools pane's own slide and drag, frame for frame. Only while a map is on screen (`shown`): without one nothing is
 * watched or written, since every pane below would inherit the variables.
 */
export function useMapToolsInset(layoutRef: RefObject<HTMLElement | null>, shown: boolean): void {
  const watched = useRef<{ els: Element[]; ro: ResizeObserver | null }>({ els: [], ro: null });

  // After every commit: the Panel and the stack are only replaced by one.
  useLayoutEffect(() => {
    if (!shown) {
      const [stack] = watched.current.els;
      watched.current.ro?.disconnect();
      watched.current = { els: [], ro: null };
      (stack as HTMLElement | undefined)?.style.removeProperty("--map-tools-w");
      (stack as HTMLElement | undefined)?.style.removeProperty("--map-tools-h");
      return;
    }
    const layout = layoutRef.current;
    const stack = layout?.querySelector<HTMLElement>(".main-stack") ?? null;
    const panel = stack?.querySelector<HTMLElement>(".tools-split-panel") ?? null;
    const measure = () => {
      if (!stack) return;
      let w = 0;
      let h = 0;
      const p = panel?.getBoundingClientRect();
      if (panel && p && p.width > 0 && p.height > 0) {
        const s = stack.getBoundingClientRect();
        const handle = panel.parentElement?.querySelector<HTMLElement>(":scope > .tools-split-handle");
        const hr = handle?.getBoundingClientRect();
        if (panel.parentElement?.getAttribute("data-panel-group-direction") === "vertical") {
          h = p.bottom - s.top + (hr?.height ?? 0);
        } else {
          w = s.right - p.left + (hr?.width ?? 0);
        }
      }
      stack.style.setProperty("--map-tools-w", `${Math.max(0, w)}px`);
      stack.style.setProperty("--map-tools-h", `${Math.max(0, h)}px`);
    };
    measure();
    const els = [stack, panel].filter((el): el is HTMLElement => !!el);
    const prev = watched.current;
    if (typeof ResizeObserver === "undefined") {
      watched.current = { els, ro: null };
      return;
    }
    if (prev.ro && prev.els.length === els.length && els.every((el, i) => prev.els[i] === el)) return;
    prev.ro?.disconnect();
    const ro = new ResizeObserver(measure);
    els.forEach((el) => ro.observe(el));
    watched.current = { els, ro };
  });

  useLayoutEffect(
    () => () => {
      watched.current.ro?.disconnect();
      watched.current = { els: [], ro: null };
    },
    [],
  );
}
