/**
 * "Do it on all" for one group tab: what a tap, scroll, typed text or nav key on one device does on the others, and
 * what each header says about it. Element trees and typed text are never logged.
 */
import { useEffect, useReducer, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { Device, DeviceAction, DevicePoint, UiElement } from "@/api/types";
import { findPressed, pressedElement, skipReason } from "@/lib/devices/mirror";
import { createMirrorQueue } from "@/lib/devices/mirrorQueue";
import { showToast } from "@/lib/toast";
import { useDevicesStore } from "@/store/devicesStore";
import { toggleMirror, useDeviceUiStore } from "@/store/deviceUiStore";
import { CONTROL_ENDED } from "./actions";

/** A source screen that can't be read in this time is pressed anyway, and the tap is not repeated. */
const READ_CAP_MS = 1000;

/** What a screen reports to be repeated, carried out in the order it was reported. */
export interface MirrorSource {
  /** `press` carries the tap out on that screen; false = it could not. */
  tap(at: DevicePoint, press: () => boolean): void;
  /** `send` carries the action out on that screen. */
  action(action: DeviceAction, send?: () => void): void;
  /** Something was done on that screen that is not repeated. */
  missed(why: string): void;
  /** A tap is still waiting to be pressed. */
  busy(): boolean;
}

const agentHolds = (id: string) =>
  useDevicesStore.getState().list?.devices.find((d) => d.id === id)?.holder?.by === "agent";

export function useMirror(api: ApiInstance, tabId: string | undefined, devices: Device[], ripple: (id: string, at: DevicePoint) => void) {
  const wanted = useDeviceUiStore((s) => !!tabId && !!s.mirror[tabId]);
  /** false = the device gives no element info; unknown until asked. */
  const [info, setInfo] = useState<Record<string, boolean>>({});
  /** Devices that missed a tap, and why: nothing is typed on them until a tap matches there again. */
  const missed = useRef(new Map<string, string>());
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const mark = (id: string, why: string) => {
    if (why) missed.current.set(id, why);
    else missed.current.delete(id);
    redraw();
  };
  const group = devices.length > 1;
  const disabled = !group || devices.filter((d) => info[d.id] !== false).length < 2;
  const on = wanted && !disabled;

  const elements = async (id: string): Promise<UiElement[] | null> => {
    try {
      const { elements } = await api.deviceUi(id);
      setInfo((i) => (i[id] === true ? i : { ...i, [id]: true }));
      return elements;
    } catch (e) {
      if (e instanceof ApiError && e.code === "no_element_info") setInfo((i) => ({ ...i, [id]: false }));
      return null;
    }
  };

  // Ask each live device of a group once whether it has element info.
  const unknown = group ? devices.filter((d) => d.status === "live" && info[d.id] === undefined).map((d) => d.id) : [];
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const id of unknown) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      void elements(id).then((found) => {
        // Ask again later when it could not be asked at all.
        if (!found) asked.current.delete(id);
      });
    }
  }, [unknown.join(" ")]);

  // A device that stopped may come back with element info.
  const down = devices.filter((d) => d.status !== "live").map((d) => d.id);
  useEffect(() => {
    for (const id of down) asked.current.delete(id);
    setInfo((i) => (down.some((id) => id in i) ? Object.fromEntries(Object.entries(i).filter(([id]) => !down.includes(id))) : i));
  }, [down.join(" ")]);

  useEffect(() => {
    if (on) return;
    missed.current.clear();
    redraw();
  }, [on]);

  /** As of now, for tasks that waited their turn. */
  const latest = useRef({ on, devices, info });
  latest.current = { on, devices, info };
  useEffect(
    () => () => {
      latest.current = { ...latest.current, on: false };
    },
    [],
  );
  const takes = (d: Device) => !skipReason(d, latest.current.info[d.id], useDeviceUiStore.getState().frozen[d.id]);
  const stillTakes = (id: string) => latest.current.on && latest.current.devices.some((d) => d.id === id && takes(d));

  const report = (e: unknown) => {
    // `held` shows in the header as soon as the device says so.
    if (e instanceof ApiError && e.code === "control_ended") showToast(CONTROL_ENDED);
  };
  const taps = useRef(0);
  const repeat = async (id: string, action: DeviceAction) => {
    if (!stillTakes(id)) return;
    // Its screen is not the source's: keys would land somewhere else.
    if ((action.type === "type" || action.type === "key") && missed.current.has(id)) return;
    await api.deviceInput(id, action, true);
  };
  const deliver = useRef(repeat);
  deliver.current = repeat;
  const [{ inTurn, enqueue, send }] = useState(() =>
    createMirrorQueue((id, a) => deliver.current(id, a), report),
  );

  const others = (sourceId: string) => latest.current.devices.filter((d) => d.id !== sourceId);
  const peers = (sourceId: string) => (latest.current.on ? others(sourceId).filter(takes) : []);

  const action = (sourceId: string, a: DeviceAction, own?: () => void) =>
    inTurn(() => {
      own?.();
      for (const d of peers(sourceId)) {
        // There is no Back on iOS.
        if (a.type === "press" && a.button === "back" && d.platform === "ios") continue;
        send(d.id, a);
      }
    });

  const tap = (source: Device, at: DevicePoint, press: () => boolean) => {
    taps.current += 1;
    inTurn(async () => {
      try {
        // Read before pressing: afterwards the screen has changed.
        const late = new Promise<null>((done) => setTimeout(done, READ_CAP_MS, null));
        const tree = await Promise.race([elements(source.id), late]);
        // An agent that claimed the device meanwhile is not taken over by an older press.
        if (agentHolds(source.id) || !press()) return;
        // The user has put this screen where they want it: it no longer counts as having missed a tap.
        if (missed.current.has(source.id)) mark(source.id, "");
        const pressed = tree ? pressedElement(tree, at) : null;
        const why = !tree ? `Couldn't read ${source.name}` : pressed ? `No ${pressed.label} here` : "Last tap not repeated";
        const taking = peers(source.id);
        if (latest.current.on) {
          for (const d of others(source.id)) if (!taking.includes(d)) mark(d.id, "Missed a tap");
        }
        for (const d of taking) {
          enqueue(d.id, async () => {
            let tapped = false;
            try {
              const found = pressed && stillTakes(d.id) ? await elements(d.id) : null;
              const point = found && findPressed(found, pressed!);
              if (!point || !stillTakes(d.id)) return;
              await api.deviceInput(d.id, { type: "tap", ...point }, true);
              tapped = true;
              ripple(d.id, point);
            } finally {
              mark(d.id, tapped ? "" : why);
            }
          });
        }
      } finally {
        taps.current -= 1;
      }
    });
  };

  /** For a screen whose actions are repeated now; undefined = it acts alone. */
  const source = (d: Device): MirrorSource | undefined => {
    if (!on || d.holder?.by === "agent" || info[d.id] === false || useDeviceUiStore.getState().frozen[d.id]) return undefined;
    return {
      tap: (at, press) => tap(d, at, press),
      action: (a, own) => action(d.id, a, own),
      missed: (why) => others(d.id).forEach((o) => mark(o.id, why)),
      busy: () => taps.current > 0,
    };
  };

  return {
    on,
    disabled,
    toggle: () => tabId && toggleMirror(tabId),
    source,
    /** The warning in a device's header while mirroring. */
    note(d: Device): { text: string; title: string } | null {
      if (!on) return null;
      const skip = skipReason(d, info[d.id], useDeviceUiStore.getState().frozen[d.id]);
      if (skip) return { text: `Skipped: ${skip}`, title: "Taps on the other devices are not repeated here" };
      const why = missed.current.get(d.id);
      return why ? { text: why, title: "Typing and keys are not repeated here until a tap matches" } : null;
    },
  };
}

export type Mirror = ReturnType<typeof useMirror>;
