import { useEffect, useRef, type ReactNode } from "react";
import "./scrollRegion.css";

/**
 * The ONE horizontal scroller for wide chat content (tool output, chat diffs; board WideContent): the content keeps
 * its natural width and scrolls INSIDE the column, a fade marks each edge that has more content, and the scroller is
 * a named region that is keyboard-focusable while it overflows so arrow keys scroll it. The fade state is written as `data-fade-start` /
 * `data-fade-end` on the outer box (no re-render per scroll); `--scroll-fade-bg` (CSS) is the colour it fades to.
 */
export function ScrollRegion({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  const outer = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const box = outer.current;
    const el = scroller.current;
    if (!box || !el) return;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      box.dataset.fadeStart = String(el.scrollLeft > 1);
      box.dataset.fadeEnd = String(max > 1 && el.scrollLeft < max - 1);
      // A tab stop only while there is something to scroll (a fitting region is not a keyboard trap).
      el.tabIndex = max > 1 ? 0 : -1;
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", update);
      ro?.disconnect();
    };
  }, []);

  return (
    <div ref={outer} className={`scroll-region${className ? ` ${className}` : ""}`} data-fade-start="false" data-fade-end="false">
      <div ref={scroller} className="scroll-region__scroller" role="region" aria-label={label} tabIndex={0}>
        {children}
      </div>
      <span className="scroll-region__fade scroll-region__fade--start" aria-hidden />
      <span className="scroll-region__fade scroll-region__fade--end" aria-hidden />
    </div>
  );
}
