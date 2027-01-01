/**
 * Everything that does not travel: what Tabs shows and the map's chrome fade where they are, main draws out from the
 * place you were in, and the branches trace after it. Only opacity, scale and stroke dashes; never a pane host.
 */
import { aim, branchWait, clamp01, restingSpring, sceneTiming, stepSpring, type ScenePart, type Spring } from "./fly";
import { ownOpacity } from "./opacity";

interface SceneItem {
  part: ScenePart;
  onWait: number;
  spring: Spring;
}

type Styled = HTMLElement | SVGElement;

export interface Scene {
  to: 0 | 1;
  items: Map<string, SceneItem>;
  /** Where each main line starts drawing from, in map coordinates. */
  origins: Map<string, number>;
  /** Every element given an inline style, to give it back. */
  touched: Set<Styled>;
}

export const createScene = (to: 0 | 1): Scene => ({ to, items: new Map(), origins: new Map(), touched: new Set() });

function launchItem(item: SceneItem, to: 0 | 1, now: number): void {
  const t = sceneTiming(item.part, to, item.onWait);
  aim(item.spring, to, t.w, t.wait, now);
}

export function turnScene(scene: Scene, to: 0 | 1, now: number): void {
  scene.to = to;
  scene.items.forEach((item) => launchItem(item, to, now));
}

/** False once every part has arrived. */
export function stepScene(scene: Scene, now: number, dt: number): boolean {
  let moving = false;
  scene.items.forEach((item) => {
    if (stepSpring(item.spring, now, dt)) moving = true;
  });
  return moving;
}

/** Progress of one part, which joins in when first seen. */
function progress(scene: Scene, key: string, part: ScenePart, now: number, onWait = 0): number {
  let item = scene.items.get(key);
  if (!item) {
    item = { part, onWait, spring: restingSpring(scene.to === 1 ? 0 : 1) };
    scene.items.set(key, item);
    launchItem(item, scene.to, now);
  }
  return item.spring.k;
}

function set(scene: Scene, el: Styled, prop: "opacity" | "scale" | "strokeDasharray" | "strokeDashoffset", value: string): void {
  el.style[prop] = value;
  scene.touched.add(el);
}

/** `value` of the element's own opacity. */
function fade(scene: Scene, el: Styled, value: number): void {
  set(scene, el, "opacity", value >= 0.999 ? "" : String(clamp01(value) * ownOpacity(el)));
}

/** Show the stretch `from..to` (shares of the path) of a `pathLength="1"` path. */
function stretch(scene: Scene, el: Styled, from: number, to: number): void {
  const len = to - from;
  const whole = len >= 0.999;
  set(scene, el, "strokeDasharray", whole ? "" : `${Math.max(0, len)} 2`);
  set(scene, el, "strokeDashoffset", whole ? "" : String(-from));
  set(scene, el, "opacity", len < 0.003 ? "0" : "");
}

interface Main {
  id: string;
  from: number;
  to: number;
  el: SVGElement;
}

const num = (el: Element, name: string) => Number(el.getAttribute(name));

export function paintScene(root: Element, scene: Scene, flown: ReadonlySet<string>, now: number): void {
  const layer = root.querySelector<HTMLElement>(".map-layer");
  const panes = progress(scene, "panes", "panes", now);
  root.querySelectorAll<HTMLElement>(".map-under").forEach((el) => set(scene, el, "opacity", String(1 - panes)));
  if (!layer) return;
  // Its own background would hide what is fading underneath.
  layer.setAttribute("data-flying", "");

  const chrome = progress(scene, "chrome", "chrome", now);
  layer.querySelectorAll<HTMLElement>(".map-topbar, .map-tools, .map-find, .map-pane").forEach((el) => fade(scene, el, chrome));
  const cv = layer.querySelector<HTMLElement>(".map-cv");
  if (!cv) return;
  cv.style.setProperty("--gd", String(chrome));
  scene.touched.add(cv);
  const vertical = cv.classList.contains("is-narrow");
  const along = vertical ? "y" : "x";

  const mains: Main[] = [...layer.querySelectorAll<SVGElement>(".map-main[data-main]")].map((el) => ({
    id: el.getAttribute("data-main")!,
    from: num(el, "data-from"),
    to: num(el, "data-to"),
    el,
  }));
  const stops = [...layer.querySelectorAll<HTMLElement>(".map-stop[data-agent]")];

  const trks = [...layer.querySelectorAll<SVGElement>(".map-track[data-place-of]")];
  const trkOf = new Map(trks.map((t) => [t.getAttribute("data-place-of")!, t]));
  /** Where a branch leaves its main; a stacked one, where the branch under it does. */
  const forkAt = (trk: SVGElement) => num(trkOf.get(trk.getAttribute("data-base") ?? "") ?? trk, `data-${along}`);
  const focused = layer.querySelector<HTMLElement>(".map-label.is-on[data-place]")?.dataset.place;

  for (const m of mains) {
    let origin = scene.origins.get(m.id);
    if (origin === undefined) {
      // From the place you were in: the first agent that travels to this line (at its fork, unless it is on main
      // itself), else the focused branch, else main's newest end.
      let at: number | undefined;
      for (const id of flown) {
        const stop = stops.find((s) => s.dataset.agent === id);
        const place = stop?.dataset.placeOf ?? "";
        const trk = trkOf.get(place);
        if (stop && place === m.id) at = parseFloat(vertical ? stop.style.top : stop.style.left);
        else if (trk?.getAttribute("data-main") === m.id) at = forkAt(trk);
        if (at !== undefined) break;
      }
      const lit = focused ? trkOf.get(focused) : undefined;
      if (at === undefined && lit?.getAttribute("data-main") === m.id) at = forkAt(lit);
      origin = Math.max(m.from, Math.min(m.to, at ?? (vertical ? m.from : m.to)));
      scene.origins.set(m.id, origin);
    }
    const v = progress(scene, `main:${m.id}`, "main", now);
    const span = Math.max(1, m.to - m.from);
    const o = (origin - m.from) / span;
    stretch(scene, m.el, o * (1 - v), o + (1 - o) * v);
    // What sits on the line follows once it is mostly there; the faded old end only when the line has reached it.
    // The ground under a line comes once the line is all there.
    m.el.parentElement?.querySelectorAll<SVGElement>(":scope > .map-halo").forEach((el) => fade(scene, el, (v - 0.9) / 0.1));
    m.el.parentElement?.querySelectorAll<SVGElement>(".map-older").forEach((el) => fade(scene, el, (v - 0.9) / 0.1));
    m.el.parentElement?.querySelectorAll<SVGElement>(".map-fork").forEach((el) => fade(scene, el, (v - 0.45) / 0.45));
  }

  const mainProgress = mains.length ? progress(scene, `main:${mains[0]!.id}`, "main", now) : panes;
  layer
    .querySelectorAll<Styled>(".map-gap, .map-label.on-plate, .map-mainlb, .map-linehd, .map-vhead, .map-plat")
    .forEach((el) => fade(scene, el, (mainProgress - 0.45) / 0.45));

  const waits = new Map<string, number>();
  const branches = new Map<string, number>();
  trks.forEach((trk) => {
    const id = trk.getAttribute("data-place-of")!;
    const base = trk.getAttribute("data-base");
    const x = num(trk, `data-${along}`);
    const main = mains.find((m) => m.id === trk.getAttribute("data-main")) ;
    let wait = 30;
    if (main) {
      const o = scene.origins.get(main.id)!;
      const side = x < o ? o - main.from : main.to - o;
      wait = branchWait(side > 1 ? Math.abs(x - o) / side : 0);
    }
    // A stacked branch comes after the one it grows out of.
    if (base) wait = Math.min(450, (waits.get(base) ?? wait) + 70);
    // One an agent is flying to is there early.
    if (stops.some((s) => s.dataset.placeOf === id && flown.has(s.dataset.agent!))) wait = Math.min(90, wait);
    waits.set(id, wait);
    const k = progress(scene, `branch:${id}`, "branch", now, wait);
    branches.set(id, k);
    trk.querySelectorAll<SVGElement>(".map-track__sol").forEach((p) => stretch(scene, p, 0, k));
    // The dashed part and the commits keep their own dashes, so they fade in at the end of the trace.
    trk.querySelectorAll<SVGElement>(".map-halo, .map-track__ahead, circle").forEach((el) => fade(scene, el, (k - 0.8) / 0.2));
    trk.parentElement?.querySelectorAll<SVGElement>(":scope > .map-fork").forEach((el) => fade(scene, el, k * 7));
  });

  layer.querySelectorAll<HTMLElement>(".map-label:not(.on-plate), .map-fold, .map-stop--ghost").forEach((el) => {
    const id = el.dataset.place ?? (el.dataset.fold ?? el.dataset.foldbox)?.split("|")[0];
    const k = id === undefined ? undefined : branches.get(id);
    fade(scene, el, k === undefined ? progress(scene, "extra", "extra", now) : (k - 0.5) / 0.42);
  });

  for (const stop of stops) {
    const id = stop.dataset.agent!;
    if (flown.has(id)) continue;
    const v = progress(scene, `stop:${id}`, "stop", now, waits.get(stop.dataset.placeOf ?? "") ?? 140);
    fade(scene, stop, v * 1.5);
    set(scene, stop, "scale", v >= 0.998 ? "" : String(0.55 + 0.45 * v));
  }

  layer
    .querySelectorAll<Styled>(".map-outb, g.map-track:not([data-place-of]), .map-svg-over, .map-sign")
    .forEach((el) => fade(scene, el, progress(scene, "extra", "extra", now)));
}

/** Give every element its own styles back. */
export function clearScene(root: Element, scene: Scene): void {
  scene.touched.forEach((el) => {
    for (const prop of ["opacity", "scale", "strokeDasharray", "strokeDashoffset"] as const) el.style[prop] = "";
    el.style.removeProperty("--gd");
  });
  scene.touched.clear();
  root.querySelector(".map-layer")?.removeAttribute("data-flying");
}
