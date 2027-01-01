/*
 * What reacts to the pointer and the camera around the reporting lines: the highlighted chain, the words for
 * what you point at, and the signs at the window's edge for leads that are out of view. All of it writes the
 * DOM directly, so hovering and panning never re-render the map.
 */
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from "react";
import type { MapCamera } from "@/store/mapViewStore";
import type { MapLayout } from "../model/types";
import { casing, lineD, type ArrowLink, type LeadSign, type Point, type Relation } from "../routing/arrows";
import { reportsText } from "../routing/leadWords";
import { computeRim, headTransform } from "../routing/rim";

/** Signs on the map for leads it does not draw; the lines start at them. */
export function MapStubs({ signs, onOpen }: { signs: LeadSign[]; onOpen: (leadId: string) => void }) {
  return (
    <>
      {signs.map((s) => (
        <button
          key={s.childIds.join(" ")}
          type="button"
          className="map-sign"
          data-of={s.childIds.join(" ")}
          style={{ left: s.x, top: s.y, width: s.w }}
          disabled={!s.leadId}
          title={s.text}
          onClick={() => s.leadId && onOpen(s.leadId)}
        >
          {s.text}
        </button>
      ))}
    </>
  );
}

const list = (names: string[]): string => {
  const shown = names.slice(0, 3);
  const more = names.length - shown.length;
  if (more) return `${shown.join(", ")} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : (shown[0] ?? "");
};

const focusVisible = (el: Element): boolean => {
  try {
    return el.matches(":focus-visible");
  } catch {
    return true;
  }
};

interface MapSignsProps {
  cvRef: RefObject<HTMLDivElement | null>;
  getCamera: () => MapCamera;
  layout: MapLayout;
  links: ArrowLink[];
  relations: Relation[];
  selectedId: string | null;
  showLinks: boolean;
  viewport: { w: number; h: number };
  onGoTo: (leadId: string) => void;
  /** Call when the camera moved. */
  moved: MutableRefObject<(() => void) | null>;
}

export function MapSigns(props: MapSignsProps) {
  const rimRef = useRef<HTMLDivElement>(null);
  const sayRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const state = useRef({
    hover: null as string | null,
    say: 0 as ReturnType<typeof setTimeout> | 0,
    frame: 0,
    memory: new Map<string, string>(),
    cut: new Set<string>(),
    signs: "",
  }).current;

  /** The agent whose chain is bright: the hovered or focused one, else the selected one. */
  const chain = () => {
    const { relations, selectedId, layout } = latest.current;
    const id = state.hover && layout.nodes[state.hover] ? state.hover : selectedId;
    if (!id || !layout.nodes[id]) return null;
    const own = relations.find((r) => r.childId === id);
    const kids = relations.filter((r) => r.lead.id === id).map((r) => r.childId);
    if (!own && !kids.length) return null;
    const ids = new Set([id, ...kids, ...(own?.lead.id ? [own.lead.id] : [])]);
    const lines = new Set([...(own ? [id] : []), ...kids]);
    return { id, ids, lines, hovered: id === state.hover };
  };

  const hideSay = () => {
    clearTimeout(state.say);
    if (sayRef.current) sayRef.current.hidden = true;
  };

  const place = (x: number, y: number, above: number) => {
    const say = sayRef.current!;
    const cv = latest.current.cvRef.current!;
    say.hidden = false;
    const w = say.offsetWidth;
    const h = say.offsetHeight;
    const top = y + h > cv.clientHeight - 8 ? above - h : y;
    say.style.left = `${Math.max(8, Math.min(x - w / 2, cv.clientWidth - w - 8))}px`;
    say.style.top = `${Math.max(8, top)}px`;
  };

  const words = (strong: string, muted?: string) => {
    const say = sayRef.current!;
    const b = document.createElement("b");
    b.textContent = strong;
    say.replaceChildren(b);
    if (muted) {
      const span = document.createElement("span");
      span.textContent = muted;
      say.append(span);
    }
  };

  /** "X reports to Y", under the tile, or by the pointer on a line. */
  const sayAgent = (id: string, el: Element, at: [number, number] | null) => {
    const { relations, cvRef } = latest.current;
    const cv = cvRef.current;
    if (!cv || !sayRef.current) return;
    const own = relations.find((r) => r.childId === id);
    const name = own?.childName ?? el.querySelector(".map-stop__nm")?.textContent ?? "";
    const kids = relations.filter((r) => r.lead.id === id).map((r) => r.childName);
    words(reportsText(name, own?.lead ?? null), kids.length ? `Leads ${list(kids)}` : undefined);
    const r = cv.getBoundingClientRect();
    if (at) return place(at[0] - r.left, at[1] - r.top + 16, at[1] - r.top - 12);
    const tile = el.getBoundingClientRect();
    const lab = el.querySelector(".map-stop__lab")?.getBoundingClientRect();
    place(tile.left + tile.width / 2 - r.left, Math.max(tile.bottom, lab?.bottom ?? 0) - r.top + 6, tile.top - r.top - 12);
  };

  const sayGap = (el: Element) => {
    const cv = latest.current.cvRef.current;
    if (!cv || !sayRef.current) return;
    words(el.getAttribute("data-gap")!);
    const r = cv.getBoundingClientRect();
    const g = (el.querySelector(".map-gt") ?? el).getBoundingClientRect();
    place(g.left + g.width / 2 - r.left, g.bottom - r.top + 6, g.top - r.top - 6);
  };

  /** The window's edge: signs for the leads out of view, and their lines cut to them. */
  const rim = () => {
    const { cvRef, getCamera, layout, links, showLinks, viewport } = latest.current;
    const cv = cvRef.current;
    const host = rimRef.current;
    if (!cv || !host) return;
    const on = chain();
    const shown = showLinks ? links : links.filter((l) => on?.lines.has(l.childId));
    const { signs, cuts } = computeRim({
      links: shown,
      layout,
      cam: getCamera(),
      view: { w: cv.clientWidth || viewport.w, h: cv.clientHeight || viewport.h },
      narrow: layout.vertical,
      memory: state.memory,
    });

    for (const l of links) {
      const cut = cuts.get(l.childId);
      if (!cut && !state.cut.has(l.childId)) continue;
      const g = [...cv.querySelectorAll(".map-link")].find((e) => e.getAttribute("data-link") === l.childId);
      if (g) draw(g, cut ?? l.pts, cut ? lineD(cut) : casing(l));
    }
    state.cut = new Set(cuts.keys());

    const key = JSON.stringify(signs.map((s) => [s.leadId, s.text, Math.round(s.x), Math.round(s.y), Math.round(s.w)]));
    if (key === state.signs) return;
    state.signs = key;
    host.replaceChildren(
      ...signs.map((s) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `map-sign map-sign--rim${on && (on.id === s.leadId || on.ids.has(s.leadId)) ? " is-on" : ""}`;
        b.dataset.goto = s.leadId;
        b.title = `Go to ${s.text.slice("Lead: ".length)}`;
        Object.assign(b.style, { left: `${s.x}px`, top: `${s.y}px`, width: `${s.w}px` });
        b.textContent = s.text;
        return b;
      }),
    );
  };

  const schedule = () => {
    if (!state.frame)
      state.frame = requestAnimationFrame(() => {
        state.frame = 0;
        rim();
      });
  };

  /** Brightens the chain. */
  const paint = () => {
    const cv = latest.current.cvRef.current;
    if (!cv) return;
    const on = chain();
    cv.classList.toggle("is-lit", !!on);
    cv.classList.toggle("is-hush", !!on?.hovered);
    for (const e of cv.querySelectorAll<HTMLElement>(".map-stop[data-agent]")) e.classList.toggle("is-chain", !!on?.ids.has(e.dataset.agent!));
    for (const e of cv.querySelectorAll(".map-link")) e.classList.toggle("is-on", !!on?.lines.has(e.getAttribute("data-link")!));
    for (const e of cv.querySelectorAll<HTMLElement>(".map-sign[data-of]"))
      e.classList.toggle("is-on", !!on && e.dataset.of!.split(" ").some((id) => on.lines.has(id)));
    state.signs = "";
  };

  useImperativeHandle(props.moved, () => () => {
    hideSay();
    schedule();
  });

  useLayoutEffect(() => {
    paint();
    rim();
  });

  // Passive: the canvas is this component's parent, whose ref is not set yet in a child's layout effect.
  useEffect(() => {
    const cv = latest.current.cvRef.current;
    if (!cv) return undefined;
    paint();
    rim();
    const hover = (id: string | null) => {
      if (id === state.hover) return false;
      state.hover = id;
      paint();
      rim();
      return true;
    };
    const target = (e: Event) => {
      const el = e.target as Element;
      const tile = el.closest("[data-agent]");
      const line = el.closest(".map-link");
      return { el, tile, line, id: tile?.getAttribute("data-agent") ?? line?.getAttribute("data-link") ?? null };
    };
    const onOver = (e: PointerEvent) => {
      // While dragging an agent only the new relation has words.
      if (e.pointerType === "touch" || cv.classList.contains("is-linking")) return void (hover(null), hideSay());
      const { el, tile, line, id } = target(e);
      const changed = hover(id);
      if (!id) {
        const gap = el.closest("[data-gap]");
        hideSay();
        if (gap) sayGap(gap);
        return;
      }
      if (!changed) return;
      hideSay();
      const at: [number, number] | null = tile ? null : [e.clientX, e.clientY];
      state.say = setTimeout(() => sayAgent(id, (tile ?? line)!, at), 140);
    };
    const onLeave = () => {
      hover(null);
      hideSay();
    };
    const onFocus = (e: FocusEvent) => {
      const { el, tile, line, id } = target(e);
      if (!id || !focusVisible(el)) return;
      hover(id);
      hideSay();
      const box = (tile ?? line)!.getBoundingClientRect();
      const at: [number, number] | null = tile ? null : [box.left + box.width / 2, box.top + box.height / 2];
      state.say = setTimeout(() => sayAgent(id, (tile ?? line)!, at), tile ? 380 : 0);
    };
    cv.addEventListener("pointerover", onOver);
    cv.addEventListener("pointerleave", onLeave);
    cv.addEventListener("focusin", onFocus);
    cv.addEventListener("focusout", onLeave);
    return () => {
      cv.removeEventListener("pointerover", onOver);
      cv.removeEventListener("pointerleave", onLeave);
      cv.removeEventListener("focusin", onFocus);
      cv.removeEventListener("focusout", onLeave);
      clearTimeout(state.say);
      cancelAnimationFrame(state.frame);
      state.frame = 0;
    };
  }, []);

  return (
    <>
      <div
        ref={rimRef}
        className="map-rim"
        onClick={(e) => {
          const id = (e.target as Element).closest<HTMLElement>("[data-goto]")?.dataset.goto;
          if (id) props.onGoTo(id);
        }}
      />
      <div ref={sayRef} className="map-say" role="tooltip" hidden />
    </>
  );
}

/** Give a drawn line another path: `casingD` is the gap it cuts into what it crosses. */
function draw(g: Element, pts: Point[], casingD: string): void {
  const d = lineD(pts);
  g.querySelector(".map-link__casing")?.setAttribute("d", casingD);
  g.querySelector(".map-link__hit")?.setAttribute("d", d);
  g.querySelector(".map-link__line")?.setAttribute("d", d);
  g.querySelector(".map-link__head")?.setAttribute("transform", headTransform(pts));
}
