/*
 * What moves on the map. React draws every part at its final place; this shows each one between where it was and
 * where it belongs: springs (parts glide on a new layout) and effects (a branch grows out of main, an agent
 * appears, a reporting line draws itself, a commit lands). Writes the DOM only, and runs no frames when nothing
 * moves.
 */
import { useEffect, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from "react";
import { useServerStore } from "@/hooks/useServerStore";
import { BEND, mainD, trackD } from "../layout/geometry";
import type { MapLayout, MapScene, Track } from "../model/types";
import { casing, lineD, type ArrowLink, type Point, type Relation } from "../routing/arrows";
import { headTransform } from "../routing/rim";
import { attr, clamp, find, inOut, out, over, ripple } from "./draw";
import { flashBehind, mergeBranch, type MergeHost } from "./mergeSteps";
import { sceneChanges, type Change, type SceneMemory } from "./sceneChanges";
import { PART_SPEED, settle, spring, type Part, type Pose } from "./springs";
import { canAnimate } from "./tween";
import { restingOpacity } from "./opacity";

/** Parts that come or go without a story of their own. */
const FADE_IN_MS = 200;
const FADE_OUT_MS = 150;
/** A new agent's reporting line follows it by this much. */
const LINE_AFTER_MS = 300;
const NS = "http://www.w3.org/2000/svg";

/* ---- the branch's shape, for growing it ---- */
const lens = (g: Pose) => {
  const r = Math.min(BEND, Math.abs(g.h!));
  const up = Math.abs(g.h!) - r;
  const arc = 1.6232 * r;
  const sol = up + arc + Math.max(0, g.tip! - r);
  return { r, up, arc, sol, all: sol + Math.max(0, g.end! - Math.max(r, g.tip!)) };
};
function pointOnBranch(g: Pose, s: number): Point {
  const L = lens(g);
  const n = g.h! < 0 ? -1 : 1;
  if (s < L.up) return [g.x!, g.y! + n * s];
  if (s < L.up + L.arc) {
    const q = (s - L.up) / L.arc;
    return [g.x! + q * q * L.r, g.y! + g.h! - n * L.r * (1 - q) * (1 - q)];
  }
  return [g.x! + L.r + s - L.up - L.arc, g.y! + g.h!];
}
const routeLen = (pts: Point[]) => pts.slice(1).reduce((n, p, i) => n + Math.hypot(p[0] - pts[i]![0], p[1] - pts[i]![1]), 0);
function along(pts: Point[], k: number): Point {
  let s = k * routeLen(pts);
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (s <= d || i === pts.length - 2) {
      const q = d ? clamp(s / d) : 1;
      return [a[0] + (b[0] - a[0]) * q, a[1] + (b[1] - a[1]) * q];
    }
    s -= d;
  }
  return pts[0]!;
}

/** One effect: `run` draws the moment `u` ms after its start and says whether there is more; `end` cleans up. */
interface Fx {
  t0: number;
  run: (u: number) => boolean;
  end: () => void;
}

export interface MotionInput {
  layout: MapLayout;
  links: ArrowLink[];
  scene: MapScene;
  relations: Relation[];
  mapKey: string;
  /** False until the map has its size and git data: what changes before that is loading, not news. */
  live: boolean;
  /** Branches held on the map until their merge has played. */
  merging?: ReadonlySet<string>;
  onMergeEnd?: (worktreeId: string) => void;
  landed?: ReadonlySet<string>;
  onMergeLand?: (worktreeId: string) => void;
  /** Parts moved: whatever is placed from them should look again. */
  onFrame?: () => void;
}

export class MapMotion {
  private input!: MotionInput;
  private parts = new Map<string | Element, Part>();
  private fx = new Map<string, Fx>();
  private memory: SceneMemory | null = null;
  private mapKey = "";
  private vertical = false;
  private raf = 0;
  private last = 0;
  /** What each part is drawn with, so one that goes can still be faded out. */
  private drawn = new Map<string | Element, Element>();
  /** When a growing branch arrives, and when a new agent appears. */
  private arrival = new Map<string, number>();
  private born = new Map<string, number>();
  /** Projects a merge has just landed in. */
  private mergedAt = new Map<string, number>();
  private ghosts = 0;
  /** What the merge steps (`mergeSteps.ts`) reach for. */
  private readonly mergeHost: MergeHost = {
    input: () => this.input,
    parts: this.parts,
    mergedAt: this.mergedAt,
    shapes: (html) => this.shapes(html),
    add: (key, run, end) => this.add(key, run, end),
  };

  constructor(
    private world: () => HTMLElement | null,
    private layer: () => SVGSVGElement | null,
  ) {}

  /** After every draw: give the parts their new goals, start what the news calls for, and show the first frame. */
  draw(input: MotionInput): void {
    const world = this.world();
    this.input = input;
    if (!world) return;
    const animate = canAnimate();
    const other = input.mapKey !== this.mapKey || input.layout.vertical !== this.vertical;
    if (other) {
      this.stop();
      this.parts.clear();
      this.drawn.clear();
      this.arrival.clear();
      this.born.clear();
      this.mergedAt.clear();
      this.memory = null;
      this.mapKey = input.mapKey;
      this.vertical = input.layout.vertical;
    }
    const snap = other || !animate || !input.live;

    // The first drawing with data is where the story starts: nothing in it comes or goes.
    const fades = !snap && !!this.memory;
    let changes: Change[] = [];
    if (input.live) {
      const { worktrees, sessions } = useServerStore.getState();
      const known = this.memory ? [] : [...worktrees.map((w) => w.id), ...sessions.map((s) => s.id)];
      const diff = sceneChanges(this.memory, input.scene, input.relations, known);
      this.memory = diff.memory;
      if (animate) changes = diff.changes;
    }
    if (!animate) this.stop();
    const before = this.parts;
    const drawn = this.drawn;
    this.settleAll(world, snap, changes);
    for (const c of changes) this.start(world, c);
    if (fades) this.fade(world, before, drawn, changes);
    // Held with nothing to play (no line to draw it with): let go.
    for (const id of input.merging ?? []) if (!this.fx.has(`mg:${id}`)) queueMicrotask(() => input.onMergeEnd?.(id));
    this.paint(world, 0);
    this.kick();
  }

  /** Puts everything where it belongs and stops the frames. */
  stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const f of this.fx.values()) f.end();
    this.fx.clear();
    for (const p of this.parts.values()) {
      if (!p.v) continue;
      p.cur = { ...p.to };
      p.v = null;
    }
    const world = this.world();
    if (world && this.input) this.paint(world, 0, true);
  }

  private moving(): boolean {
    return this.fx.size > 0 || [...this.parts.values()].some((p) => p.v);
  }

  private kick(): void {
    if (this.raf || !this.moving()) return;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (t: number) => {
    this.raf = 0;
    const world = this.world();
    if (!world) return;
    const dt = Math.min(0.25, Math.max(0, (t - this.last) / 1000));
    this.last = t;
    this.paint(world, dt);
    this.input.onFrame?.();
    if (this.moving()) this.raf = requestAnimationFrame(this.frame);
  };

  /* ---- springs ---- */

  /** Every HTML part has its place in `left`/`top`; it glides by way of `translate`. */
  private boxes(world: HTMLElement): HTMLElement[] {
    // A fading copy of one that has gone is not a part.
    return [...world.querySelectorAll<HTMLElement>(".map-items [style*='left']")].filter((e) => !e.closest("[data-ghost]"));
  }

  private settleAll(world: HTMLElement, snap: boolean, changes: Change[]): void {
    const { layout } = this.input;
    const next = new Map<string | Element, Part>();
    const put = (key: string | Element, to: Pose, from?: Pose) => next.set(key, settle(this.parts.get(key), to, snap, from));
    // A new agent with a lead on the map comes out of it.
    const born = new Map<string, string>();
    for (const c of changes) {
      if (c.kind !== "appear") continue;
      const lead = this.input.relations.find((r) => r.childId === c.agentId)?.lead.id;
      if (lead && layout.nodes[lead]) born.set(c.agentId, lead);
    }
    for (const [id, n] of Object.entries(layout.nodes)) {
      const lead = born.get(id);
      put(`n:${id}`, { x: n.x, y: n.y }, lead ? { x: layout.nodes[lead]!.x, y: layout.nodes[lead]!.y } : undefined);
    }
    for (const el of this.boxes(world)) {
      if (el.hasAttribute("data-agent")) continue;
      put(el, { x: parseFloat(el.style.left) || 0, y: parseFloat(el.style.top) || 0 });
    }
    for (const t of layout.tracks) put(`t:${t.placeId}`, { x: t.x, y: t.y, h: t.h, tip: t.tip, end: t.end });
    for (const m of layout.mains) put(`main:${m.placeId}`, { a: m.a, b: m.b, x: m.x, y: m.y });
    for (const g of layout.gaps) put(`g:${g.key}`, { x: g.x, y: g.y });
    for (const g of layout.groups) put(`o:${g.groupId}`, { x: g.x, y: g.cy });
    for (const g of world.querySelectorAll<SVGElement>(".map-merge[data-key]")) put(g.getAttribute("data-key")!, { x: Number(g.dataset.x), y: Number(g.dataset.y) });
    this.parts = next;
    this.drawn = new Map([...next.keys()].flatMap((key): [string | Element, Element][] => {
      const el = this.elementOf(world, key);
      return el ? [[key, el]] : [];
    }));
  }

  /** The element a part is drawn with: a branch's is the group that also holds its fork dot. */
  private elementOf(world: HTMLElement, key: string | Element): Element | undefined {
    if (typeof key !== "string") return key;
    if (key.startsWith("n:")) return find(world, ".map-stop[data-agent]", "data-agent", key.slice(2));
    if (key.startsWith("t:")) return find(world, ".map-track[data-place-of]", "data-place-of", key.slice(2))?.parentElement ?? undefined;
    if (key.startsWith("o:")) return find(world, "g[data-key]", "data-key", key);
    return undefined;
  }

  /* ---- coming and going ---- */

  /** New parts with no effect of their own fade in; gone ones leave a copy that fades out. */
  private fade(world: HTMLElement, before: Map<string | Element, Part>, drawn: Map<string | Element, Element>, changes: Change[]): void {
    const { layout } = this.input;
    const own = new Set<string>();
    const later = new Map<string, number>();
    for (const c of changes) {
      if (c.kind === "appear") own.add(`n:${c.agentId}`);
      if (c.kind !== "grow") continue;
      own.add(`t:${c.placeId}`);
      // Its words come with the growing line; its folder boxes once it is there.
      for (const f of layout.folds) if (f.placeId === c.placeId) later.set(f.key, Math.max(0, (this.arrival.get(c.placeId) ?? 0) - performance.now()));
    }
    const words = new Set(changes.flatMap((c) => (c.kind === "grow" ? [c.placeId] : [])));
    for (const key of this.parts.keys()) {
      if (before.has(key) || (typeof key === "string" && (own.has(key) || key.startsWith("g:") || key.startsWith("mg:")))) continue;
      const el = this.drawn.get(key) as HTMLElement | undefined;
      if (!el || words.has(el.dataset?.place ?? "")) continue;
      const fold = el.dataset?.fold ?? (el.classList?.contains("map-fold") ? (el.nextElementSibling as HTMLElement | null)?.dataset.fold : undefined);
      const { rest } = restingOpacity(el);
      this.fadeElement(`in:${this.ghosts++}`, el, 0, rest, FADE_IN_MS, later.get(fold ?? "") ?? 0);
    }
    for (const [key, el] of drawn) {
      if (this.parts.has(key) || el.isConnected) continue;
      const ghost = el.cloneNode(true) as HTMLElement;
      for (const e of [ghost, ...ghost.querySelectorAll<HTMLElement>("*")]) {
        for (const a of ["data-agent", "data-place-of", "data-place", "data-fold", "data-key", "data-mg", "data-main", "data-testid", "data-link", "id"]) e.removeAttribute(a);
      }
      ghost.setAttribute("data-ghost", "");
      ghost.setAttribute("aria-hidden", "true");
      ghost.setAttribute("inert", "");
      ghost.style.pointerEvents = "none";
      // HTML goes back among the parts, a line back under them.
      const home = world.querySelector(el instanceof SVGElement ? ".map-svg-under" : ".map-items");
      if (!home) continue;
      home.append(ghost);
      const { was, rest } = restingOpacity(ghost);
      this.fadeElement(`out:${this.ghosts++}`, ghost, was ?? rest, 0, FADE_OUT_MS, 0, () => ghost.remove());
    }
  }

  private fadeElement(key: string, el: HTMLElement | SVGElement, from: number, to: number, ms: number, delay: number, done?: () => void): void {
    this.add(
      key,
      (u) => {
        el.style.transition = "none";
        el.style.opacity = String(from + (to - from) * clamp(u / ms));
        return u < ms;
      },
      () => {
        el.style.transition = "";
        el.style.opacity = "";
        done?.();
      },
      delay,
    );
  }

  private putTrack(world: HTMLElement, t: Track, c: Pose, done: boolean): void {
    const g = find(world, ".map-track[data-place-of]", "data-place-of", t.placeId);
    if (!g) return;
    // Arrived: exactly what React wrote, which it will not write again.
    const d = done ? { sol: t.d, ahead: t.aheadD } : trackD({ h: c.h!, tip: c.tip!, end: c.end! });
    attr(g, { transform: `translate(${c.x} ${c.y})` });
    const [halo, haloAhead] = g.querySelectorAll(".map-halo");
    attr(halo, { d: d.sol });
    attr(haloAhead, { d: d.ahead });
    attr(g.querySelector(".map-track__sol") ?? undefined, { d: d.sol });
    attr(g.querySelector(".map-track__ahead") ?? undefined, { d: d.ahead });
    g.querySelectorAll("circle").forEach((q) => attr(q, { cy: c.h! }));
    attr(g.parentElement?.querySelector(":scope > .map-fork") ?? undefined, { cx: c.x!, cy: c.y! });
  }

  /** Steps and writes every part that is under way. `all`: write them all, where they stand. */
  private paintParts(world: HTMLElement, dt: number, all: boolean): void {
    const { layout, links } = this.input;
    const moved = new Set<string | Element>();
    const now = performance.now();
    for (const [key, p] of this.parts) {
      if (!p.v && !all) continue;
      if (p.v && dt && !(p.wait && p.wait > now) && !spring(p.cur, p.v, p.to, PART_SPEED, dt)) p.v = null;
      moved.add(key);
    }
    if (!moved.size) return;
    const offset = (key: string | Element): Point => {
      const p = this.parts.get(key);
      return p ? [p.cur.x! - p.to.x!, p.cur.y! - p.to.y!] : [0, 0];
    };
    const translate = (el: HTMLElement | undefined, key: string | Element) => {
      if (!el) return;
      const [x, y] = offset(key);
      el.style.translate = this.parts.get(key)?.v ? `${x}px ${y}px` : "";
    };
    for (const key of moved) {
      if (typeof key !== "string") translate(key as HTMLElement, key);
      else if (key.startsWith("n:")) translate(find(world, ".map-stop[data-agent]", "data-agent", key.slice(2)), key);
    }
    for (const t of layout.tracks) {
      const key = `t:${t.placeId}`;
      if (moved.has(key)) this.putTrack(world, t, this.parts.get(key)!.cur, !this.parts.get(key)!.v);
    }
    for (const m of layout.mains) {
      const key = `main:${m.placeId}`;
      const p = this.parts.get(key);
      if (!p || !moved.has(key)) continue;
      const d = p.v ? mainD(p.cur as { a: number; b: number; x: number; y: number }, layout.vertical) : m.d;
      const line = find(world, ".map-main[data-main]", "data-main", m.placeId);
      attr(line, { d });
      attr(line?.parentElement?.querySelector(".map-halo--main") ?? undefined, { d });
    }
    for (const [prefix, keys] of [
      ["g", layout.gaps.map((g) => g.key)],
      ["o", layout.groups.map((g) => g.groupId)],
      ["mg", [...this.parts.keys()].flatMap((k) => (typeof k === "string" && k.startsWith("mg:") ? [k.slice(3)] : []))],
    ] as const) {
      for (const k of keys) {
        const key = `${prefix}:${k}`;
        const p = this.parts.get(key);
        if (p && moved.has(key)) attr(find(world, "g[data-key]", "data-key", key), { transform: `translate(${p.cur.x} ${p.cur.y})` });
      }
    }
    for (const l of links) this.glideArrow(world, l, moved, offset);
  }

  /** While tiles glide, both ends of a line stay on theirs and the rest follows. */
  private glideArrow(world: HTMLElement, l: ArrowLink, moved: Set<string | Element>, offset: (k: string) => Point): void {
    const ends = [`n:${l.lead.id}`, `n:${l.childId}`] as const;
    if (!ends.some((k) => moved.has(k))) return;
    const g = find(world, ".map-link", "data-link", l.childId);
    if (!g) return;
    const a = l.onMap ? offset(ends[0]) : [0, 0];
    const b = offset(ends[1]);
    const n = l.pts.length;
    const still = !ends.some((k) => this.parts.get(k)?.v);
    let total = 0;
    const s = l.pts.map((p, i) => (total += i ? Math.hypot(p[0] - l.pts[i - 1]![0], p[1] - l.pts[i - 1]![1]) : 0));
    const pts = still
      ? l.pts
      : l.pts.map((p, i): Point => {
          const k = i < 2 && n > 3 ? 0 : i >= n - 2 && n > 3 ? 1 : s[i]! / (total || 1);
          return [p[0] + a[0]! * (1 - k) + b[0] * k, p[1] + a[1]! * (1 - k) + b[1] * k];
        });
    // Far from its place, a line waits.
    const far = Math.hypot(a[0]! - b[0], a[1]! - b[1]);
    if (!this.fx.has(`l:${l.childId}`)) {
      // Written every frame: the line's own fade would lag behind.
      (g as HTMLElement).style.transition = still ? "" : "none";
      (g as HTMLElement).style.opacity = !still && far > 4 ? String(clamp(1 - (far - 4) / 36)) : "";
    }
    const d = lineD(pts);
    attr(g.querySelector(".map-link__casing") ?? undefined, { d: still ? casing(l) : d });
    attr(g.querySelector(".map-link__hit") ?? undefined, { d });
    attr(g.querySelector(".map-link__line") ?? undefined, { d });
    attr(g.querySelector(".map-link__head") ?? undefined, { transform: headTransform(pts) });
  }

  private paint(world: HTMLElement, dt: number, all = false): void {
    this.paintParts(world, dt, all);
    if (all) return;
    const now = performance.now();
    for (const [key, f] of this.fx) {
      // By the clock, also on a redraw: it must not show the first moment again.
      if (f.run(Math.max(0, now - f.t0))) continue;
      f.end();
      this.fx.delete(key);
    }
  }

  /* ---- effects ---- */

  /** A group of shapes in the effects layer. */
  private shapes(html: string): { els: Element[]; remove: () => void } {
    const g = document.createElementNS(NS, "g");
    g.innerHTML = html;
    this.layer()?.append(g);
    return { els: [...g.children], remove: () => g.remove() };
  }

  /** Until its `delay` is over an effect shows its first moment. */
  private add(key: string, run: (u: number) => boolean, end: () => void, delay = 0): void {
    this.fx.get(key)?.end();
    this.fx.set(key, { t0: performance.now() + delay, run, end });
  }

  private start(world: HTMLElement, c: Change): void {
    if (c.kind === "grow") this.growBranch(world, c.placeId);
    else if (c.kind === "appear") {
      // On a new branch it waits for the line to get there, also when it comes a moment after the worktree.
      const now = performance.now();
      const delay = Math.max(0, (this.arrival.get(c.placeId) ?? 0) - now);
      this.born.set(c.agentId, now + delay);
      const part = this.parts.get(`n:${c.agentId}`);
      if (part) part.wait = now + delay;
      this.popAgent(world, c.agentId, delay);
    } else if (c.kind === "lead") {
      const born = this.born.get(c.agentId);
      this.drawLink(world, c.agentId, born === undefined ? 0 : Math.max(0, born + LINE_AFTER_MS - performance.now()));
    } else if (c.kind === "behind") flashBehind(this.mergeHost, world, c.placeId);
    else if (c.kind === "commit") this.popCommit(world, c.placeId);
    else mergeBranch(this.mergeHost, world, c.placeId);
  }

  /** The way a request travels to the fork: from the new agent's lead, else from the newest end of main. */
  private route(placeId: string, t: Track): Point[] | null {
    const { layout, relations, scene } = this.input;
    const lead = relations.find((r) => scene.allAgents.some((a) => a.id === r.childId && a.placeId === placeId))?.lead.id;
    const from = lead ? layout.nodes[lead] : undefined;
    const main = layout.mains.find((m) => scene.lines.some((l) => l.mainPlaceId === m.placeId && l.places.some((p) => p.id === placeId)));
    if (!main) return null;
    const end: Point = layout.vertical ? [t.x, from ? from.y : main.a] : [from ? from.x : main.b, main.y];
    return [...(from ? [[from.x, from.y] as Point] : []), end, [t.x, t.y]];
  }

  private growBranch(world: HTMLElement, placeId: string): void {
    const track = () => this.input.layout.tracks.find((t) => t.placeId === placeId);
    const first = track();
    if (!first) return;
    const way = this.route(placeId, first);
    const pu = way ? clamp(routeLen(way) * 2.3, 380, 950) : 0;
    const gr = 880;
    this.arrival.set(placeId, performance.now() + pu + 90 + gr);
    const fx = this.shapes('<circle class="pt"/><circle class="ph"/><circle class="pc"/><circle class="rp"/><path class="br"/><circle class="hh"/><circle class="hc"/>');
    const [pt, ph, pc, rp, br, hh, hc] = fx.els;
    const g = () => find(world, ".map-track[data-place-of]", "data-place-of", placeId);
    const labels = () => {
      const folds = this.input.layout.folds.filter((f) => f.placeId === placeId).map((f) => find(world, "[data-fold]", "data-fold", f.key));
      return [find(world, ".map-label[data-place]", "data-place", placeId), ...folds].filter((e): e is HTMLElement => !!e);
    };
    const parts = () => [...(g()?.querySelectorAll<SVGElement>(".map-halo, .map-track__sol, .map-track__ahead, circle") ?? [])];
    const fork = () => g()?.parentElement?.querySelector<SVGElement>(":scope > .map-fork");

    this.add(
      `br:${placeId}`,
      (u) => {
        const t = track();
        const line = g();
        if (!t || !line) return u < 4000;
        const pose = this.parts.get(`t:${placeId}`)?.cur ?? { x: t.x, y: t.y, h: t.h, tip: t.tip, end: t.end };
        // 1. The request runs along main.
        const p = pu ? clamp(u / pu) : 1;
        if (way && p < 1) {
          const q = along(way, inOut(p));
          const b = along(way, inOut(clamp(p - 0.12)));
          const a = Math.min(1, p * 6, (1 - p) * 8 + 0.3);
          attr(ph, { cx: q[0], cy: q[1], r: 17, opacity: 0.26 * a });
          attr(pc, { cx: q[0], cy: q[1], r: 8.5, opacity: a });
          attr(pt, { cx: b[0], cy: b[1], r: 5.5, opacity: a });
        } else [pt, ph, pc].forEach((c) => attr(c, { opacity: 0 }));
        // 2. A node opens where the branch starts, 3. the line grows from it.
        const dot = fork();
        if (dot) {
          dot.style.scale = String(Math.max(0, over(clamp((u - pu) / 380))));
          dot.style.transformOrigin = `${pose.x}px ${pose.y}px`;
        }
        ripple(rp, pose.x!, pose.y!, (u - pu) / 720, 5, 30);
        const L = lens(pose);
        const v = clamp((u - pu - 90) / gr);
        const s = inOut(v) * L.all;
        const [x, y] = pointOnBranch(pose, s);
        const after = u - pu - 90 - gr;
        const sol = line.querySelector<SVGElement>(".map-track__sol");
        const ahead = line.querySelector<SVGElement>(".map-track__ahead");
        // The solid line has `pathLength={1}`.
        if (sol) {
          sol.style.strokeDasharray = `${clamp(L.sol ? s / L.sol : 1)} 9999`;
          sol.style.opacity = s > 0.5 ? "" : "0";
        }
        const tip = Math.max(L.r, pose.tip!);
        if (ahead) {
          ahead.style.opacity = s > L.sol + 4 ? "" : "0";
          attr(ahead, { d: `M${tip} ${pose.h}H${tip + Math.max(0, s - L.sol)}` });
        }
        line.querySelectorAll<SVGElement>(".map-halo").forEach((e) => (e.style.opacity = v < 1 ? "0" : ""));
        line.querySelectorAll<SVGElement>("circle").forEach((c) => (c.style.opacity = s > L.sol - (pose.tip! - Number(c.getAttribute("cx"))) - 1 ? "" : "0"));
        attr(br, {
          transform: `translate(${pose.x} ${pose.y})`,
          d: trackD({ h: pose.h!, tip: pose.end!, end: pose.end! }).sol,
          "stroke-dasharray": `${s} 9999`,
          opacity: v <= 0 ? 0 : v < 1 ? 1 : clamp(1 - after / 800),
        });
        const h = v > 0 ? (v < 1 ? Math.min(1, v * 8) : clamp(1 - after / 260)) : 0;
        attr(hh, { cx: x, cy: y, r: 17, opacity: 0.28 * h });
        attr(hc, { cx: x, cy: y, r: 7.5, opacity: h });
        const k = clamp((v - 0.5) / 0.4);
        for (const q of labels()) {
          q.style.opacity = k < 1 ? String(k) : "";
          q.style.transform = k < 1 ? `translateX(${(1 - out(k)) * -14}px)` : "";
        }
        return after < 800;
      },
      () => {
        fx.remove();
        for (const e of [...parts(), ...labels()]) Object.assign(e.style, { opacity: "", transform: "" });
        const sol = g()?.querySelector<SVGElement>(".map-track__sol");
        if (sol) sol.style.strokeDasharray = "";
        const t = track();
        if (t) attr(g()?.querySelector(".map-track__ahead") ?? undefined, { d: t.aheadD });
        const dot = fork();
        if (dot) Object.assign(dot.style, { scale: "", transformOrigin: "" });
      },
    );
  }

  /** An agent appears: on the tip of its branch, or out of its lead. */
  private popAgent(world: HTMLElement, agentId: string, delay: number): void {
    const fx = this.shapes('<circle class="rp"/>');
    const el = () => find(world, ".map-stop[data-agent]", "data-agent", agentId);
    const label = () => el()?.querySelector<HTMLElement>(".map-stop__lab");
    this.add(
      `ag:${agentId}`,
      (u) => {
        const e = el();
        const n = this.parts.get(`n:${agentId}`)?.cur;
        if (!e || !n) return u < 3000;
        const k = clamp(u / 520);
        ripple(fx.els[0], n.x!, n.y!, u / 800, 16, 46);
        e.style.opacity = String(clamp(k * 4));
        e.style.scale = k < 1 ? String(Math.max(0.01, 0.2 + 0.8 * over(k))) : "";
        const l = label();
        if (l) l.style.opacity = k < 1 ? String(clamp(k * 2.5 - 1.2)) : "";
        return u < 800;
      },
      () => {
        fx.remove();
        const e = el();
        if (e) Object.assign(e.style, { opacity: "", scale: "" });
        const l = label();
        if (l) l.style.opacity = "";
      },
      delay,
    );
  }

  /** A reporting line draws itself from the lead to its subagent; the head comes last. */
  private drawLink(world: HTMLElement, agentId: string, delay: number): void {
    const fx = this.shapes('<path class="ld"/><circle class="hc ld-hc"/>');
    const [path, dot] = fx.els;
    const el = () => find(world, ".map-link", "data-link", agentId) as HTMLElement | undefined;
    let drawn = "";
    let len = 0;
    this.add(
      `l:${agentId}`,
      (u) => {
        const g = el();
        const line = g?.querySelector<SVGPathElement>(".map-link__line");
        if (!g || !line) return u < 3000;
        const k = clamp(u / 620);
        const a = clamp((u - 600) / 350);
        const d = line.getAttribute("d") ?? "";
        if (d !== drawn) {
          drawn = d;
          len = line.getTotalLength?.() ?? 0;
          attr(path, { d });
        }
        // The line's own fade would show it whole before it has drawn itself.
        g.style.transition = "none";
        g.style.opacity = a < 1 ? String(a) : "";
        const s = inOut(k) * len;
        attr(path, { "stroke-dasharray": `${s} 9999`, opacity: u <= 0 ? 0 : 1 - a });
        const q = k > 0 && k < 1 ? line.getPointAtLength?.(s) : undefined;
        attr(dot, q ? { cx: q.x, cy: q.y, r: 4, opacity: 1 } : { opacity: 0 });
        return a < 1;
      },
      () => {
        fx.remove();
        const g = el();
        if (g) Object.assign(g.style, { opacity: "", transition: "" });
      },
      delay,
    );
  }

  /** A commit lands on the tip of its branch. */
  private popCommit(world: HTMLElement, placeId: string): void {
    const fx = this.shapes('<circle class="rp"/>');
    const dot = () => [...(find(world, ".map-track[data-place-of]", "data-place-of", placeId)?.querySelectorAll<SVGElement>("circle") ?? [])].at(-1);
    this.add(
      `tk:${placeId}`,
      (u) => {
        const c = dot();
        const t = this.parts.get(`t:${placeId}`)?.cur;
        if (!c || !t) return u < 1500;
        const k = clamp(u / 420);
        attr(c, { r: 3.6 * (k < 1 ? over(k) * (1 + 0.9 * (1 - k)) : 1) });
        ripple(fx.els[0], t.x! + Number(c.getAttribute("cx")), t.y! + t.h!, u / 750, 4, 22);
        return u < 750;
      },
      () => {
        fx.remove();
        attr(dot(), { r: 3.6 });
      },
    );
  }
}

/** Runs the map's motion for a canvas: looks at every new drawing, and cleans up with the canvas. */
export function useMapMotion(
  worldRef: RefObject<HTMLDivElement | null>,
  layerRef: MutableRefObject<SVGSVGElement | null>,
  input: MotionInput,
): void {
  const motion = useRef<MapMotion | null>(null);
  motion.current ??= new MapMotion(
    () => worldRef.current,
    () => layerRef.current,
  );
  const { layout, links, scene, relations, mapKey, live, merging, landed } = input;
  useLayoutEffect(() => {
    motion.current!.draw(input);
  }, [layout, links, scene, relations, mapKey, live, merging, landed]);
  useEffect(() => () => motion.current!.stop(), []);
}
