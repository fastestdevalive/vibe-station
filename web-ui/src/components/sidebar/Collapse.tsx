import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { canAnimate, reducedMotion, SB_ROWS, sbEase, sbMs, settleRows } from "./motion";

/** True inside a group that is closing: its drop targets are off (the rows are only there to animate out). */
export const CollapseClosing = createContext(false);
export const useCollapseClosing = () => useContext(CollapseClosing);

/**
 * A group that grows open and shrinks shut. Children stay mounted while closing (inert), then unmount. No motion on
 * first mount or while `instant` (filtering); without WAAPI it unmounts in the same render.
 */
export function Collapse({ open, instant = false, children }: { open: boolean; instant?: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  const ref = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(open);
  // The render that clears a search is still "filtering": the groups it closes snap back.
  const wasInstant = useRef(instant);
  const running = useRef<Animation[]>([]);
  const animated = canAnimate() && !instant && !wasInstant.current;

  if (open && !mounted) setMounted(true);
  if (!open && mounted && !animated) setMounted(false);
  const closing = !open && mounted && animated;

  useLayoutEffect(() => {
    const el = ref.current;
    const changed = wasOpen.current !== open;
    wasOpen.current = open;
    if (!el || !changed) return;
    const from = el.getBoundingClientRect().height;
    running.current.forEach((a) => a.cancel());
    running.current = [];
    el.style.overflow = "";
    el.toggleAttribute("inert", !open);
    if (!animated) return;
    const rm = reducedMotion();
    el.style.overflow = "hidden";
    if (open) {
      const height = el.offsetHeight;
      // `from` is fractional and `height` rounded: within 1px of full means closed-to-start, not half open.
      const main = rm
        ? el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: sbMs(el, "--sb-dur-row") })
        : el.animate([{ height: `${from < height - 1 ? from : 0}px` }, { height: `${height}px` }], {
            duration: Math.min(170 + height / 4, sbMs(el, "--sb-dur-open")),
            easing: sbEase(el),
          });
      main.onfinish = () => {
        el.style.overflow = "";
      };
      running.current = [main, ...(rm ? [] : settleRows(el))];
      return;
    }
    const main = rm
      ? el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: sbMs(el, "--sb-dur-row"), fill: "forwards" })
      : el.animate([{ height: `${from}px` }, { height: "0px" }], {
          duration: Math.min(130 + from / 8, sbMs(el, "--sb-dur-close")),
          easing: sbEase(el, "--sb-ease-exit"),
          fill: "forwards",
        });
    main.onfinish = () => setMounted(false);
    // Last row goes first.
    const rows = rm ? [] : [...el.querySelectorAll(SB_ROWS)].reverse();
    running.current = [
      main,
      ...rows.map((row, i) =>
        row.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-3px)" }], {
          duration: sbMs(el, "--sb-dur-row-exit"),
          delay: Math.min(i, 5) * 15,
          easing: sbEase(el, "--sb-ease-exit"),
          fill: "both",
        }),
      ),
    ];
    // `animated` is read for the render that flipped `open` only.
  }, [open]);

  useLayoutEffect(() => {
    wasInstant.current = instant;
  });

  if (!open && !closing) return null;
  return (
    <CollapseClosing.Provider value={closing}>
      <div ref={ref} className="sb-collapse">
        {children}
      </div>
    </CollapseClosing.Provider>
  );
}

/** A glyph that cross-fades when `value` flips (open/closed folder). */
export function useGlyphFade<T extends HTMLElement>(value: boolean): RefObject<T | null> {
  const ref = useRef<T>(null);
  const last = useRef(value);
  useEffect(() => {
    if (last.current === value) return;
    last.current = value;
    if (!ref.current || !canAnimate() || reducedMotion()) return;
    ref.current.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: sbMs(ref.current, "--sb-dur-row"), easing: sbEase(ref.current) });
  }, [value]);
  return ref;
}
