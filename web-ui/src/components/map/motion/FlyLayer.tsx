/**
 * The way between Tabs and the map. Agents travel between their pane, tab or row and their tile as stand-ins (no pane
 * is cloned, moved or styled); the rest fades or draws where it is (`scene.ts`). Reduced motion: a cross-fade.
 * `useMapFlight` also keeps the map mounted while it is on its way out.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { StatusBadge } from "@/components/layout/StatusBadge";
import { useServerStore } from "@/hooks/useServerStore";
import { baseKey, type BaseRef } from "@/lib/baseLayout";
import { resolveSupersededChain } from "@/lib/sessionVisibility";
import { sessionLabel } from "@/lib/sessionLabel";
import { useSessionStatus } from "@/lib/statusBadge";
import { mapKeyForBase, useMapViewStore } from "@/store/mapViewStore";
import { aim, fadeStep, flightTiming, restingSpring, standInFrame, stepSpring, type Spring, type StandInDest } from "./fly";
import { clearScene, createScene, paintScene, stepScene, turnScene, type Scene } from "./scene";
import { ownOpacity } from "./opacity";
import { escapeId, findStop, readMapPane, readTabSources, readTile, type TabSource } from "./sources";
import { canAnimate } from "./tween";

interface Actor {
  source: TabSource;
  spring: Spring;
  order: number;
  /** The agent open beside the map goes to that pane, not to its tile. */
  beside: boolean;
  dest: StandInDest | null;
  stop?: HTMLElement | null;
  /** Its stand-in's three elements, looked up once. */
  els?: Partial<Record<"box" | "icon" | "name", HTMLElement | null>>;
  /** The guessed icon and name were measured again. */
  reread?: boolean;
}

interface Flight {
  id: number;
  /** The map it flies to or from (`mapKeyForBase`): Tabs may be on another place. */
  mapKey: string;
  /** At take-off: the agent open beside the map, and the panes in front in Tabs. */
  selected: string | null;
  front: string;
  /** Tabs had nothing to read yet on the way out: keep looking until this time (0 = not looking). */
  lookUntil: number;
  actors: Actor[];
  scene: Scene;
  /** Reduced motion: how far the cross-fade is. Null for a flight. */
  cross: { p: number; to: 0 | 1 } | null;
}

/** A view switch made this long ago still explains a change of what is on screen. */
const SWITCH_MS = 400;

/** How long the way out looks for the panes and tabs of a place that was not drawn yet. */
const LOOK_MS = 300;
/** Looking, clock not started: it starts at the first frame, which a new place can be slow to reach. */
const LOOK_FROM_FRAME = -1;

const frontOf = (sources: TabSource[]) =>
  sources.filter((s) => s.kind === "pane").map((s) => s.id).join();

/** One stand-in per source; an agent already flying keeps where it is, a new one starts at `k`. */
function actorsFor(root: Element, layer: Element, sources: TabSource[], selected: string | null, k: 0 | 1, old: Actor[] = []): Actor[] {
  // Without a pane beside the map (a phone) every agent goes to its tile.
  const paneThere = !!readMapPane(root, layer.getBoundingClientRect());
  return sources.map((source, order) => ({
    source,
    order,
    spring: old.find((a) => a.source.id === source.id)?.spring ?? restingSpring(k),
    beside: paneThere && source.id === selected,
    dest: null,
  }));
}


function launchActors(actors: Actor[], to: 0 | 1, now: number): void {
  for (const a of actors) {
    const t = flightTiming(a.source.kind, a.order, to);
    aim(a.spring, to, t.w, t.wait, now);
  }
}

function launch(flight: Flight, to: 0 | 1): void {
  const now = performance.now();
  launchActors(flight.actors, to, now);
  if (flight.cross) flight.cross.to = to;
  else turnScene(flight.scene, to, now);
}

/** Advance everything by `dt` seconds. False once it has all arrived. */
function advance(flight: Flight, now: number, dt: number): boolean {
  if (flight.cross) {
    flight.cross.p = fadeStep(flight.cross.p, flight.cross.to, dt);
    return flight.cross.p !== flight.cross.to;
  }
  let moving = stepScene(flight.scene, now, dt);
  for (const a of flight.actors) if (stepSpring(a.spring, now, dt)) moving = true;
  return moving;
}

function StandIn({ actor, session }: { actor: Actor; session: Session }) {
  const { status, pr } = useSessionStatus(session);
  const id = actor.source.id;
  return (
    <>
      <div className={`map-fly__box${actor.beside ? " is-frame" : ""}`} data-fly-box={id} />
      <div className="map-fly__icon" data-fly-icon={id}>
        <StatusBadge status={status} pr={pr} size={18} surface="card">
          <SessionHarnessIcon session={session} size={18} />
        </StatusBadge>
      </div>
      <div className="map-fly__name" data-fly-name={id} style={{ fontSize: actor.source.fontSize }}>
        {sessionLabel(session)}
      </div>
    </>
  );
}

function paint(layer: HTMLElement, root: Element, flight: Flight, now: number): void {
  if (flight.cross) {
    const map = root.querySelector<HTMLElement>(".map-layer");
    if (map) map.style.opacity = String(flight.cross.p);
    const rest = String(1 - flight.cross.p);
    root.querySelectorAll<HTMLElement>(".map-under").forEach((el) => (el.style.opacity = rest));
    return;
  }
  // Every box is read before anything is written: one layout a frame, however many fly.
  const origin = layer.getBoundingClientRect();
  for (const actor of flight.actors) {
    if (!actor.stop?.isConnected) actor.stop = findStop(root, actor.source.id);
    const stop = actor.beside ? null : actor.stop;
    // Read every frame: the camera may still be moving. Keep the last one if it is gone for a moment.
    actor.dest = (actor.beside ? readMapPane(root, origin) : stop ? readTile(stop, origin) : null) ?? actor.dest;
  }
  const flown = new Set(flight.actors.filter((a) => !a.beside).map((a) => a.source.id));
  paintScene(root, flight.scene, flown, now);
  for (const actor of flight.actors) {
    const f = standInFrame(actor.source, actor.dest, actor.spring.k);
    const stop = actor.beside ? null : actor.stop;
    if (stop) stop.style.opacity = f.tile >= 0.999 ? "" : String(f.tile * ownOpacity(stop));
    const els = (actor.els ??= {});
    for (const part of ["box", "icon", "name"] as const) {
      if (!els[part]?.isConnected) els[part] = layer.querySelector<HTMLElement>(`[data-fly-${part}="${escapeId(actor.source.id)}"]`);
    }
    const { box, icon, name } = els;
    if (box) {
      box.style.width = `${f.box.w}px`;
      box.style.height = `${f.box.h}px`;
      box.style.transform = `translate(${f.box.x}px, ${f.box.y}px)`;
      box.style.borderRadius = `${f.box.radius}px`;
      box.style.borderColor = f.box.need ? "var(--status-waiting)" : "";
      box.style.opacity = String(f.box.opacity);
    }
    if (icon) {
      icon.style.transform = `translate(${f.icon.x}px, ${f.icon.y}px) translate(-50%, -50%) scale(${f.icon.scale})`;
      icon.style.opacity = String(f.icon.opacity);
    }
    if (name) {
      name.style.maxWidth = `${f.name.maxWidth + 1}px`;
      name.style.transform = `translate(${f.name.x}px, ${f.name.y}px) translate(-50%, -50%) scale(${f.name.scale})`;
      name.style.opacity = String(f.name.opacity);
    }
  }
}

/** Before a frame: look for sources that were not there at take-off, and measure guessed spots again. */
function catchUp(layer: HTMLElement, root: Element, flight: Flight, now: number): boolean {
  if (flight.lookUntil) {
    if (flight.lookUntil === LOOK_FROM_FRAME) flight.lookUntil = now + LOOK_MS;
    const sources = readTabSources(root, layer.getBoundingClientRect());
    if (sources.length > 0) {
      flight.actors = actorsFor(root, layer, sources, flight.selected, 1, flight.actors);
      flight.front = frontOf(sources);
      // Main draws back to the place the agents found now.
      flight.scene.origins.clear();
      launchActors(flight.actors, flight.scene.to, now);
      flight.lookUntil = 0;
      return true;
    }
    if (now > flight.lookUntil) flight.lookUntil = 0;
    return false;
  }
  const guessed = flight.actors.filter((a) => a.source.guessed && !a.reread);
  if (guessed.length > 0) {
    const sources = readTabSources(root, layer.getBoundingClientRect());
    for (const a of guessed) {
      a.reread = true;
      const again = sources.find((s) => s.id === a.source.id);
      // Only the icon and the name: where it took off from stays.
      if (again && !again.guessed) a.source = { ...a.source, icon: again.icon, name: again.name, full: again.full, guessed: false };
    }
  }
  return false;
}

function FlyLayer({ flight, layerRef, onDone }: { flight: Flight | null; layerRef: (el: HTMLDivElement | null) => void; onDone: () => void }) {
  const sessions = useServerStore((s) => s.sessions);
  // Stand-ins found a few frames late are drawn by rendering again.
  const [, redraw] = useState(0);
  const elRef = useRef<HTMLDivElement | null>(null);
  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      elRef.current = el;
      layerRef(el);
    },
    [layerRef],
  );

  useLayoutEffect(() => {
    const layer = elRef.current;
    const root = layer?.parentElement;
    if (!flight || !layer || !root) return undefined;
    let frame = 0;
    let last = performance.now();
    paint(layer, root, flight, last);
    const tick = (t: number) => {
      const dt = Math.min(0.05, Math.max(0, (t - last) / 1000));
      last = Math.max(last, t);
      if (catchUp(layer, root, flight, performance.now())) redraw((n) => n + 1);
      const moving = advance(flight, t, dt) || flight.lookUntil !== 0;
      paint(layer, root, flight, t);
      if (moving) frame = requestAnimationFrame(tick);
      else onDone();
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      for (const a of flight.actors) {
        const stop = findStop(root, a.source.id);
        if (stop) stop.style.opacity = "";
      }
      clearScene(root, flight.scene);
      if (flight.cross) {
        root.querySelectorAll<HTMLElement>(".map-layer, .map-under").forEach((el) => (el.style.opacity = ""));
      }
    };
  }, [flight, onDone]);

  return (
    <div className="map-fly" ref={setRef} aria-hidden="true" data-testid={flight ? "map-fly" : undefined}>
      {flight?.actors.map((actor) => {
        const session = sessions.find((s) => s.id === actor.source.id);
        return session ? <StandIn key={`${flight.id}:${actor.source.id}`} actor={actor} session={session} /> : null;
      })}
    </div>
  );
}

export interface MapFlight {
  /** The place whose map to mount: the open one, or the one still being left. */
  mapBase: BaseRef | null;
  leaving: boolean;
  flyLayer: ReactNode;
}

/**
 * Flies only for a view switch (`switchSeq`), never for plain navigation. The starting boxes are read
 * when the store changes, before React redraws.
 */
export function useMapFlight(base: BaseRef | null, mapOpen: boolean): MapFlight {
  const placeKey = base ? baseKey(base) : "";
  const layerElRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useCallback((el: HTMLDivElement | null) => {
    layerElRef.current = el;
  }, []);
  const switchRef = useRef<{ at: number; sources: TabSource[] } | null>(null);
  const [flight, setFlight] = useState<Flight | null>(null);
  const flightRef = useRef(flight);
  flightRef.current = flight;
  const nextId = useRef(0);
  const openRef = useRef(mapOpen);

  useEffect(
    () =>
      useMapViewStore.subscribe((s, prev) => {
        if (s.switchSeq === prev.switchSeq) return;
        const layer = layerElRef.current;
        const root = layer?.parentElement;
        if (!layer || !root) return;
        const sources = openRef.current || flightRef.current ? [] : readTabSources(root, layer.getBoundingClientRect());
        switchRef.current = { at: performance.now(), sources };
      }),
    [],
  );

  const switched = () => !!switchRef.current && performance.now() - switchRef.current.at < SWITCH_MS;

  // Adjusted while rendering, so the map is never unmounted for a frame before it starts to leave.
  const [shown, setShown] = useState({ open: mapOpen, base, leaving: null as BaseRef | null });
  if (shown.open !== mapOpen || (shown.base ? baseKey(shown.base) : "") !== placeKey) {
    const left = shown.open && !mapOpen && (switched() || !!flight) ? shown.base : null;
    setShown({ open: mapOpen, base, leaving: left });
  }

  const finish = useCallback(() => {
    setFlight(null);
    setShown((s) => (s.leaving ? { ...s, leaving: null } : s));
  }, []);

  const lastPlaceRef = useRef(placeKey);
  /** The base of the map last on screen: the one being left, once Tabs are on another place. */
  const mapBaseRef = useRef(mapOpen ? base : null);
  useLayoutEffect(() => {
    const was = openRef.current;
    const moved = lastPlaceRef.current !== placeKey;
    openRef.current = mapOpen;
    lastPlaceRef.current = placeKey;
    if (mapOpen) mapBaseRef.current = base;
    const now = flightRef.current;
    if (was === mapOpen) {
      // Gone somewhere else mid-way: what is flying belongs to the place left behind.
      if (moved && now) finish();
      return;
    }
    const to = mapOpen ? 1 : 0;
    const mapBase = mapBaseRef.current;
    const layer = layerElRef.current;
    const root = layer?.parentElement;
    const { sessions, worktrees } = useServerStore.getState();
    const mapKey = mapBase ? mapKeyForBase(mapBase, worktrees) : "";
    const picked = useMapViewStore.getState().selectedByMap[mapKey];
    const selected = picked ? resolveSupersededChain(picked, sessions) : null;

    if (now) {
      if (!mapBase || mapKey !== now.mapKey) return finish();
      if (to === 1) now.lookUntil = 0;
      if (to === 0 && !now.cross && layer && root) {
        // Tabs may have changed since take-off (another agent picked on the map): fly what is there now.
        const sources = readTabSources(root, layer.getBoundingClientRect());
        if (sources.length === 0) now.lookUntil = LOOK_FROM_FRAME;
        else if (selected !== now.selected || frontOf(sources) !== now.front) {
          // What is dropped gets its own tile back.
          for (const a of now.actors) {
            const stop = findStop(root, a.source.id);
            if (stop) stop.style.opacity = "";
          }
          const actors = actorsFor(root, layer, sources, selected, 1, now.actors);
          const next: Flight = { ...now, actors, selected, front: frontOf(sources) };
          launch(next, to);
          return setFlight(next);
        }
      }
      launch(now, to);
      return;
    }
    // Nothing is drawn (no size): there is nothing to animate.
    if (!layer || !root || !switched() || !mapBase || layer.getBoundingClientRect().width === 0) return finish();
    const cross = !canAnimate() ? { p: mapOpen ? 0 : 1, to: to as 0 | 1 } : null;
    // Into the map: read before the switch. Back to Tabs: read now, with the panes back in their places.
    const sources = cross ? [] : mapOpen ? switchRef.current!.sources : readTabSources(root, layer.getBoundingClientRect());
    switchRef.current = null;

    const next: Flight = {
      id: ++nextId.current,
      mapKey,
      selected,
      front: frontOf(sources),
      lookUntil: !cross && !mapOpen && sources.length === 0 ? LOOK_FROM_FRAME : 0,
      actors: actorsFor(root, layer, sources, selected, mapOpen ? 0 : 1),
      scene: createScene(to),
      cross,
    };
    launch(next, to);
    setFlight(next);
  }, [mapOpen, placeKey, base, finish]);

  const leaving = !mapOpen && !!shown.leaving;
  return {
    mapBase: mapOpen ? base : shown.leaving,
    leaving,
    flyLayer: <FlyLayer flight={flight} layerRef={layerRef} onDone={finish} />,
  };
}
