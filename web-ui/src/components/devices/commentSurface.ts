/**
 * The device `CommentSurface`, one per device cell: hit tests a cached element tree, maps targets to the screen and
 * holds the frozen frame (the picture and its tree, taken together). The device keeps running underneath. Element
 * trees and pictures are never logged.
 */
import type { CommentSurface, PlacedThread, StepDirection, SurfaceHit, SurfacePick } from "@/components/comments/surface";
import { makeRect } from "@/components/comments/surface";
import { ApiError } from "@/api/errors";
import type { CommentThread, Device, DeviceUiResponse, RegionTarget, UiElement } from "@/api/types";
import {
  contain,
  deviceTarget,
  elementName,
  findElement,
  fromUnit,
  targetArea,
  toUnit,
  turned,
  type Area,
  type Size,
} from "@/lib/devices/commentTarget";
import { clockTime } from "@/lib/devices/format";
import { elementAt } from "@/lib/devices/mirror";

export interface Snapshot {
  blob: Blob;
  size: Size;
}

interface Tree {
  elements: UiElement[];
  /** The device gives no element info. */
  noInfo: boolean;
  /** Source lines may not match the code as it is now. */
  outdated: boolean;
}

/** What a hit hands back: the element itself, so it can be found again in a newer tree. */
interface Hit {
  element: UiElement;
  name: string;
}

export interface Frame extends Tree {
  at: string;
  url?: string;
  blob: Blob | null;
  size?: Size;
  openedBy?: string;
  /** A saved comment's picture is shown, not a moment of this device. */
  saved?: { number: number; target: string };
}

export interface DeviceSurfaceEnv {
  deviceId: string;
  device(): Device | undefined;
  ui(opts?: { source?: boolean }): Promise<DeviceUiResponse>;
  /** The screen froze or went live again; input must stop at once. */
  onFrozen?(on: boolean): void;
  /** The element the picture is drawn in. */
  screen(): Element | null;
  snapshot(): Promise<Snapshot | null>;
}

export interface DeviceCommentSurface extends CommentSurface {
  /** Sync: the box asks for the neighbours as it renders. */
  step(from: SurfaceHit, dir: StepDirection): SurfaceHit | null;
  frame(): Frame | null;
  noInfo(): boolean;
  outdated(): boolean;
  /** Reads the tree again (not while frozen). */
  refresh(): Promise<void>;
  /** The screen was resized. */
  changed(): void;
  /** Shows a thread's saved picture, unless what it marks is on the live screen. */
  show(thread: CommentThread, pictureUrl: (id: string) => string): Promise<void>;
  /** What the next freeze brings back (a resumed comment): its frame, or "none" to stay live. */
  keep(frame: Frame | "none"): void;
  /** The last moment frozen here, also after going live. */
  last(): Frame | null;
}

/** A hover older than this reads the tree again. */
const STALE_MS = 1500;
/** Source lines not there by now are left out of the comment. */
const SOURCE_MS = 10_000;
const NO_TREE: Tree = { elements: [], noInfo: false, outdated: false };

const driver = (d: Device | undefined) =>
  d?.holder?.by === "agent" ? d.holder.sessionId : d?.holder?.pausedSessionId;

export function createDeviceSurface(env: DeviceSurfaceEnv): DeviceCommentSurface {
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((f) => f());
  let live: Tree = NO_TREE;
  let readAt = 0;
  let reading: Promise<void> | null = null;
  let frame: Frame | null = null;
  let kept: Frame | "none" | null = null;
  let last: Frame | null = null;
  /** Freezes and unfreezes; an answer for an older one is dropped. */
  let turn = 0;

  const setFrame = (next: Frame | null) => {
    frame = next;
    if (next && !next.saved) last = next;
    env.onFrozen?.(!!next);
    changed();
  };

  const read = () =>
    (reading ??= (async () => {
      let next = live;
      try {
        const res = await env.ui();
        next = { elements: res.elements, noInfo: false, outdated: !!res.sourceOutdated };
      } catch (e) {
        // Without a tree, points and boxes still work. A passing failure keeps the last one.
        if (e instanceof ApiError && e.code === "no_element_info") next = { ...NO_TREE, noInfo: true };
      } finally {
        readAt = Date.now();
        reading = null;
      }
      if (JSON.stringify(next) === JSON.stringify(live)) return;
      live = next;
      changed();
    })());

  const screen = (): Area | null => {
    const r = env.screen()?.getBoundingClientRect();
    return r?.width && r.height ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
  };
  /** Where the shown picture is (a frozen one can be turned the other way from the screen now). */
  const shown = () => {
    const s = screen();
    return s && frame ? contain(s, frame.size) : s;
  };
  const rect = (a: Area, on: Area) => {
    const r = fromUnit(a, on);
    return makeRect(r.x, r.y, r.w, r.h);
  };
  const elements = () => (frame ?? live).elements;
  const hitOf = (i: number, on: Area): SurfaceHit => {
    const element = elements()[i]!;
    const name = elementName(elements(), i);
    const data: Hit = { element, name };
    return { rect: rect(element.rect, on), name: name === element.role ? name : `${element.role} · ${name}`, data };
  };
  /** Where a hit's element is in the tree now shown; -1 = it is not there. */
  const indexOf = (data: unknown): number => {
    const hit = data as Hit | undefined;
    if (!hit?.element) return -1;
    const same = elements().indexOf(hit.element);
    if (same >= 0) return same;
    const { id, role, rect: r } = hit.element;
    const element = { name: hit.name, role, ...(id ? { id } : {}) };
    return findElement(elements(), { kind: "device", key: env.deviceId, element, region: r });
  };
  /** The target's source file and line, from a slower read that has them. */
  const withSource = async (target: RegionTarget): Promise<RegionTarget> => {
    const at = frame;
    const timeout = new Promise<null>((done) => setTimeout(done, SOURCE_MS, null));
    const res = await Promise.race([env.ui({ source: true }).catch(() => null), timeout]);
    if (!res) return target;
    const i = findElement(res.elements, target);
    const found = res.elements[i];
    if (!found?.file) return target;
    if (at && frame === at && res.sourceOutdated) setFrame({ ...at, outdated: true });
    const line = found.line != null ? { line: found.line } : {};
    return { ...target, element: { ...target.element!, file: found.file, ...line } };
  };

  const surface: DeviceCommentSurface = {
    kind: "device",
    key: env.deviceId,
    get openedBy() {
      return frame ? frame.openedBy : driver(env.device());
    },
    async hitTest(x, y) {
      if (!frame) {
        if (!readAt) await read();
        else if (Date.now() - readAt > STALE_MS) void read();
      }
      // A saved picture is an earlier screen: nothing on it can be picked.
      if (frame?.saved) throw new Error("saved frame");
      const on = shown();
      // Beside the screen there is nothing to comment on: the kit drops a pick that fails.
      if (!on || x < on.x || y < on.y || x > on.x + on.w || y > on.y + on.h) throw new Error("off screen");
      const i = elementAt(elements(), { x: (x - on.x) / on.w, y: (y - on.y) / on.h });
      return i < 0 ? null : hitOf(i, on);
    },
    rectOf(thread: PlacedThread) {
      const t = thread.target;
      const on = shown();
      if (!on || t.kind !== "device" || t.key !== env.deviceId) return null;
      if (frame?.saved) {
        if (frame.saved.target !== JSON.stringify(t)) return null;
        const r = t.region;
        return rect(r ? { x: r.x, y: r.y, w: r.w ?? 0, h: r.h ?? 0 } : { x: 0, y: 0, w: 1, h: 1 }, on);
      }
      if (!t.element && turned(t.size, on)) return null;
      const area = targetArea(t, elements());
      return area && rect(area, on);
    },
    targetFor({ rect: r, point, hit }: SurfacePick) {
      const on = shown();
      if (!on || frame?.saved) throw new Error("no screen");
      const area = toUnit({ x: r.x, y: r.y, w: r.width, h: r.height }, on);
      const i = indexOf(hit?.data);
      const index = i < 0 ? null : i;
      const target = deviceTarget(env.deviceId, { area, ...(point ? { point } : {}), index }, elements(), frame?.size);
      return target.element ? withSource(target) : target;
    },
    step(from, dir) {
      const on = shown();
      const all = elements();
      if (!on) return null;
      const size = (i: number) => all[i]!.rect.w * all[i]!.rect.h;
      const usable = all.flatMap((_, i) => (size(i) > 0 && size(i) <= 0.5 ? [i] : []));
      const at = indexOf(from.data);
      // Nothing outlined: there is no parent, and the first element is the way in.
      if (at < 0 && (dir === "parent" || dir === "child")) {
        return dir === "child" && usable.length ? hitOf(usable[0]!, on) : null;
      }
      let next: number | undefined;
      if (dir === "parent") {
        next = usable.filter((i) => i < at && all[i]!.depth < all[at]!.depth).pop();
      } else if (dir === "child") {
        const child = all[at + 1];
        next = child && child.depth > all[at]!.depth ? at + 1 : undefined;
      } else {
        const here = usable.indexOf(at);
        next = here < 0 ? usable[dir === "next" ? 0 : usable.length - 1] : usable[here + (dir === "next" ? 1 : -1)];
      }
      return next === undefined ? null : hitOf(next, on);
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => void listeners.delete(onChange);
    },
    // The tab calls `show`, which needs the thread's picture.
    reveal() {},
    async capture() {
      return frame?.blob ?? null;
    },
    async freeze() {
      const mine = ++turn;
      if (kept) {
        const next = kept;
        kept = null;
        if (next !== "none") setFrame(next);
        return;
      }
      const at = clockTime(new Date());
      const openedBy = driver(env.device());
      // The picture is copied as this is called; input stops before anything is waited for.
      const taking = env.snapshot().catch(() => null);
      const first: Frame = { ...NO_TREE, at, blob: null, ...(openedBy ? { openedBy } : {}) };
      setFrame(first);
      const shot = await taking;
      const url = shot ? await dataUrl(shot.blob) : undefined;
      if (mine !== turn) return;
      const pictured: Frame = shot ? { ...first, blob: shot.blob, size: shot.size, url: url! } : first;
      setFrame(pictured);
      // A read that began earlier could be of an earlier screen.
      await reading;
      await read();
      if (mine !== turn) return;
      setFrame({ ...pictured, ...live });
    },
    unfreeze() {
      turn += 1;
      kept = null;
      if (frame) setFrame(null);
    },
    frame: () => frame,
    noInfo: () => (frame ?? live).noInfo,
    outdated: () => (frame ?? live).outdated,
    refresh: async () => {
      if (!frame) await read();
    },
    changed,
    async show(thread, pictureUrl) {
      const t = thread.target;
      if (t.kind !== "device") return;
      const mine = ++turn;
      if (frame) setFrame(null);
      if (env.device()?.status === "live") {
        await read();
        if (mine !== turn || isThere(live.elements, t)) return;
      }
      if (!thread.pictureId) return;
      setFrame({
        ...NO_TREE,
        at: clockTime(new Date(thread.createdAt)),
        blob: null,
        url: pictureUrl(thread.pictureId),
        ...(t.size ? { size: t.size } : {}),
        saved: { number: thread.number, target: JSON.stringify(t) },
      });
    },
    keep: (next) => {
      kept = next;
      if (next === "none") last = null;
    },
    last: () => last,
  };
  return surface;
}

const dataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** The marked element is where it was. A region or point says nothing about the screen it was on. */
function isThere(elements: UiElement[], t: RegionTarget): boolean {
  const i = findElement(elements, t);
  if (i < 0 || !t.region) return false;
  const r = elements[i]!.rect;
  return Math.hypot(r.x - t.region.x, r.y - t.region.y) < 0.02;
}
