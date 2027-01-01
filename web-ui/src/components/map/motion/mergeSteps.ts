/** The merge's animation, step by step. `mergeEffect.ts` decides when there is one to play. */
import { useMapViewStore } from "@/store/mapViewStore";
import { BEND } from "../layout/geometry";
import { attr, clamp, find, inOut, ripple } from "./draw";
import type { MotionInput } from "./effects";
import { joinD, joinPath, MERGE_TIMES } from "./mergeEffect";
import type { Part } from "./springs";

/** How long after a merge lands a risen "behind" is put down to it. */
const BEHIND_AFTER_MS = 15000;

export interface MergeHost {
  input: () => MotionInput;
  parts: Map<string | Element, Part>;
  /** Projects a merge has just landed in, and when. */
  mergedAt: Map<string, number>;
  /** A group of shapes in the effects layer. */
  shapes: (html: string) => { els: Element[]; remove: () => void };
  add: (key: string, run: (u: number) => boolean, end: () => void) => void;
}

/** A merged branch flows back into main, lands, goes quiet and leaves. */
export function mergeBranch(host: MergeHost, world: HTMLElement, placeId: string): void {
  const fx = host.shapes('<path class="br mc"/><circle class="hh mc"/><circle class="hc mc"/><circle class="rp mc"/><circle class="rp mc"/>');
  const [join, hh, hc, rp, rq] = fx.els;
  const trk = () => find(world, ".map-track[data-place-of]", "data-place-of", placeId);
  const mark = () => find(world, ".map-merge", "data-mg", placeId) as HTMLElement | undefined;
  // It stays on the map when finished ones are shown, or an open branch stands on it.
  const keep =
    useMapViewStore.getState().showMerged ||
    host.input().scene.lines.some((l) => l.places.some((p) => p.baseId === placeId && !p.finished));
  /** The branch itself with its words, and the agents on it. */
  const branch = (): (HTMLElement | SVGElement)[] => {
    const folds = host.input().layout.folds.filter((f) => f.placeId === placeId).map((f) => find(world, "[data-fold]", "data-fold", f.key));
    const fork = trk()?.parentElement?.querySelector<SVGElement>(":scope > .map-fork");
    return [trk() as SVGElement | undefined, fork, find(world, ".map-label[data-place]", "data-place", placeId), ...folds].filter(
      (e): e is HTMLElement => !!e,
    );
  };
  const agents = () => [...world.querySelectorAll<HTMLElement>(".map-stop[data-agent]")].filter((e) => e.dataset.placeOf === placeId);
  let drawn = "";
  let len = 0;
  let landed = false;
  const touched = new Set<HTMLElement | SVGElement>();
  const dim = (els: (HTMLElement | SVGElement)[], v: number) => {
    for (const e of els) {
      e.style.opacity = v < 1 ? String(v) : "";
      touched.add(e);
    }
  };

  host.add(
    `mg:${placeId}`,
    (u) => {
      const { layout, scene } = host.input();
      const t = layout.tracks.find((x) => x.placeId === placeId);
      const main = scene.lines.find((l) => l.places.some((p) => p.id === placeId))?.mainPlaceId;
      const tip = main ? layout.tips[main] : undefined;
      if (!t || !tip) return false;
      const g = host.parts.get(`t:${placeId}`)?.cur ?? { x: t.x, y: t.y, h: t.h, tip: t.tip };
      const branchTip = { x: g.x!, y: g.y!, h: g.h!, tip: g.tip! };
      const d = joinD(joinPath(layout, branchTip, tip), layout.vertical);
      if (d !== drawn) {
        drawn = d;
        attr(join, { d });
        len = (join as SVGPathElement).getTotalLength?.() ?? 1000;
      }
      // The chip says it first.
      if (u === 0) return true;
      const j = inOut(clamp((u - MERGE_TIMES.join) / (MERGE_TIMES.joined - MERGE_TIMES.join)));
      const quiet = inOut(clamp((u - MERGE_TIMES.land - 150) / (MERGE_TIMES.quiet - MERGE_TIMES.land - 150)));
      const go = keep ? 0 : inOut(clamp((u - MERGE_TIMES.leave) / (MERGE_TIMES.end - MERGE_TIMES.leave)));
      const off = keep ? inOut(clamp((u - MERGE_TIMES.quiet) / 600)) : go;
      const endX = branchTip.x + Math.max(BEND, branchTip.tip);
      const endY = branchTip.y + branchTip.h;
      attr(join, { "stroke-dasharray": `${j * len} 9999`, opacity: j > 0 ? (1 - 0.5 * quiet) * (1 - off) : 0 });
      ripple(rq, endX, endY, (u - 60) / 700, 4, 26);
      // The pulse runs along the branch's last stretch, then down the way back.
      const q = clamp((u - MERGE_TIMES.pulse) / (MERGE_TIMES.land - MERGE_TIMES.pulse));
      const x = Math.max(0, branchTip.tip - 24);
      const s = inOut(q) * (len + x);
      const at = s < x ? { x: branchTip.x + 24 + s, y: endY } : (join as SVGPathElement).getPointAtLength?.(s - x);
      const on = q > 0 && q < 1 && at ? Math.min(1, q * 8) : 0;
      attr(hh, { cx: at?.x ?? 0, cy: at?.y ?? 0, r: 15, opacity: 0.3 * on });
      attr(hc, { cx: at?.x ?? 0, cy: at?.y ?? 0, r: 6.5, opacity: on });
      // The merge commit lands, and the others are one more behind.
      const dot = mark();
      if (dot) dot.style.opacity = u < MERGE_TIMES.land ? "0" : "";
      if (u >= MERGE_TIMES.land && !landed) {
        landed = true;
        dot?.querySelector("circle")?.animate?.([{ r: "0px" }, { r: "12px", offset: 0.55 }, { r: "7.5px" }], { duration: 480, easing: "ease-out" });
        const project = scene.lines.find((l) => l.places.some((p) => p.id === placeId))?.projectId;
        if (project) host.mergedAt.set(project, performance.now());
        host.input().onMergeLand?.(placeId);
      }
      ripple(rp, tip.x, tip.y, (u - MERGE_TIMES.land) / 850, 8, 46);
      if (u > MERGE_TIMES.land) {
        dim(branch(), (1 - 0.5 * quiet) * (1 - go));
        dim(agents(), 1 - 0.4 * quiet);
      }
      return u < (keep ? MERGE_TIMES.quiet + 620 : MERGE_TIMES.end);
    },
    () => {
      fx.remove();
      const dot = mark();
      if (dot) dot.style.opacity = "";
      host.input().onMergeEnd?.(placeId);
      // Once React has taken the branch off, so it does not show up again for a frame.
      requestAnimationFrame(() => {
        for (const e of touched) e.style.opacity = "";
      });
    },
  );
  // The PR chip turns merged with a bounce.
  find(world, ".map-label[data-place]", "data-place", placeId)
    ?.querySelector(".map-pr")
    ?.animate?.([{ scale: "1" }, { scale: "1.28", offset: 0.4 }, { scale: "1" }], { duration: 520, easing: "ease-out" });
}

/** One more behind, because of a merge just landed on the same line. */
export function flashBehind(host: MergeHost, world: HTMLElement, placeId: string): void {
  const project = host.input().scene.lines.find((l) => l.places.some((p) => p.id === placeId))?.projectId;
  if (performance.now() - (host.mergedAt.get(project ?? "") ?? -Infinity) > BEHIND_AFTER_MS) return;
  find(world, ".map-label[data-place]", "data-place", placeId)
    ?.querySelector(".map-label__status")
    ?.animate?.([{ color: "var(--fg-primary)", scale: "1.18" }, { color: "var(--fg-primary)", scale: "1", offset: 0.5 }, {}], {
      duration: 1500,
      easing: "ease-out",
    });
}
