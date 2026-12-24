/**
 * Home ↔ focused project: the old list slides away as an inert clone, the new one unfolds, and the project's name
 * flies between its row and the breadcrumb. Self-contained (DOM only) so it can be dropped without touching rows.
 */
import { useLayoutEffect, useRef, type RefObject } from "react";
import { canAnimate, reducedMotion, sbEase, sbMs } from "./motion";

interface Snapshot {
  key: string;
  to: "focus" | "home";
  projectId: string;
  ghost: HTMLElement;
  rect: DOMRect;
  scrollTop: number;
  rowTop: number | null;
  label: { rect: DOMRect; font: string; text: string } | null;
}

const projectRow = (root: Element, id: string) =>
  root.querySelector<HTMLElement>(`.tree-row--project > a[href$="/project/${CSS.escape(id)}"]`)?.parentElement ?? null;

/** Everything up to the first divider (brand/crumb, New agent, search) does not move. */
function split(scroll: Element): { fixed: Element[]; moving: Element[] } {
  const kids = [...scroll.children];
  const at = kids.findIndex((k) => k.classList.contains("sidebar-section-divider"));
  return { fixed: kids.slice(0, at + 1), moving: kids.slice(at + 1) };
}

export function useSidebarNavMotion(scrollRef: RefObject<HTMLDivElement | null>, focusId: string | null, mode: string) {
  const key = `${mode}:${focusId ?? ""}`;
  const last = useRef({ key, mode, focusId });
  const pending = useRef<Snapshot | null>(null);

  // Read during render: the DOM still shows the sidebar being left. `last.current`
  // is committed in `useLayoutEffect` so StrictMode double-renders do not drop `pending.current`.
  if (last.current.key === key) {
    pending.current = null;
  } else if (pending.current?.key !== key) {
    const prev = last.current;
    pending.current = null;
    const to = prev.mode === "home" && mode === "focus" ? "focus" : prev.mode === "focus" && mode === "home" ? "home" : null;
    const projectId = to === "focus" ? focusId : prev.focusId;
    const scroll = scrollRef.current;
    if (to && projectId && scroll && canAnimate() && !reducedMotion()) {
      const row = to === "focus" ? projectRow(scroll, projectId) : null;
      const lbl = to === "focus" ? row?.querySelector(".tree-row__label") : scroll.querySelector(".sb-crumb__cur");
      const ghost = scroll.cloneNode(true) as HTMLElement;
      for (const el of ghost.querySelectorAll("[data-nav-row], [data-ren], [data-sb-list], [data-sb-source], [id]")) {
        for (const a of ["data-nav-row", "data-ren", "data-sb-list", "data-sb-source", "id"]) el.removeAttribute(a);
      }
      pending.current = {
        key,
        to,
        projectId,
        ghost,
        rect: scroll.getBoundingClientRect(),
        scrollTop: scroll.scrollTop,
        rowTop: row?.getBoundingClientRect().top ?? null,
        label: lbl ? { rect: lbl.getBoundingClientRect(), font: getComputedStyle(lbl).font, text: lbl.textContent ?? "" } : null,
      };
    }
  }

  useLayoutEffect(() => {
    last.current = { key, mode, focusId };
    const snap = pending.current;
    pending.current = null;
    const scroll = scrollRef.current;
    const host = scroll?.parentElement;
    if (!snap || snap.key !== key || !scroll || !host) return undefined;
    const { ghost, to, rect } = snap;
    const duration = sbMs(scroll, "--sb-dur-nav");
    const easing = sbEase(scroll);
    const box = host.getBoundingClientRect();
    ghost.classList.add("sb-ghost");
    ghost.setAttribute("aria-hidden", "true");
    ghost.setAttribute("inert", "");
    Object.assign(ghost.style, {
      left: `${rect.left - box.left}px`,
      top: `${rect.top - box.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    host.appendChild(ghost);
    ghost.scrollTop = snap.scrollTop;

    const dstRow = to === "home" ? projectRow(scroll, snap.projectId) : null;
    const dst = to === "focus" ? scroll.querySelector<HTMLElement>(".sb-crumb__cur") : (dstRow?.querySelector<HTMLElement>(".tree-row__label") ?? null);
    const anchor = (to === "focus" ? snap.rowTop : dstRow?.getBoundingClientRect().top) ?? rect.top;

    const old = split(ghost);
    old.fixed.forEach((el) => ((el as HTMLElement).style.visibility = "hidden"));
    for (const el of old.moving) {
      const top = el.getBoundingClientRect().top;
      el.animate(
        to === "focus"
          ? [{ opacity: 1 }, { opacity: 0, transform: `translateY(${top < anchor ? -18 : 28}px)` }]
          : [{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateY(${Math.max(anchor - top, -220) * 0.6}px) scaleY(.85)` }],
        { duration: duration * 0.7, easing, fill: "forwards" },
      );
    }
    split(scroll).moving.forEach((el, i) => {
      const top = el.getBoundingClientRect().top;
      const shift = to === "focus" ? Math.max(Math.min(anchor - top, 40), -260) : top < anchor ? -12 : 18;
      el.animate([{ opacity: 0, transform: `translateY(${shift}px)` }, { opacity: 1, transform: "none" }], {
        duration: duration + 40,
        delay: 80 + Math.min(i, 14) * 16,
        easing,
        fill: "backwards",
      });
    });

    let fly: HTMLElement | null = null;
    if (snap.label && dst) {
      const end = dst.getBoundingClientRect();
      fly = document.createElement("div");
      fly.className = "sb-flylabel";
      fly.setAttribute("aria-hidden", "true");
      fly.textContent = snap.label.text;
      Object.assign(fly.style, { font: snap.label.font, left: `${snap.label.rect.left}px`, top: `${snap.label.rect.top}px` });
      document.body.appendChild(fly);
      dst.style.opacity = "0";
      const flight = fly.animate(
        [{ transform: "none" }, { transform: `translate(${end.left - snap.label.rect.left}px, ${end.top - snap.label.rect.top}px)` }],
        { duration: duration + 60, easing, fill: "forwards" },
      );
      flight.onfinish = () => {
        dst.style.opacity = "";
        fly?.remove();
      };
    }

    const cleanup = () => {
      ghost.remove();
      fly?.remove();
      if (dst) dst.style.opacity = "";
    };
    const timer = window.setTimeout(cleanup, duration + 140);
    return () => {
      window.clearTimeout(timer);
      cleanup();
    };
  }, [key]);
}
