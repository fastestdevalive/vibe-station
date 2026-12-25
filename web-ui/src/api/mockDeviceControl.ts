/**
 * Mock of who controls a device: an agent that taps around until the user takes over, hand back, and the daemon's rule
 * that while an agent drives only a press or a nav key takes control, and that press is not carried out.
 */
import { mockTouch, type MockScreen } from "./mockDeviceScreen";
import { ApiError } from "./errors";
import type { AgentAction, Device, DeviceAction, DevicePoint, DeviceViewerMessage } from "./types";

const STEP_MS = 1500;
const STEPS: Array<{ action: AgentAction; pointer: DevicePoint; tap?: boolean }> = [
  { action: "looking", pointer: { x: 0.5, y: 0.45 } },
  { action: "tapping", pointer: { x: 0.6, y: 0.3 }, tap: true },
  { action: "looking", pointer: { x: 0.35, y: 0.55 } },
  // Back to the list.
  { action: "tapping", pointer: { x: 0.12, y: 0.08 }, tap: true },
];

interface Deps {
  find: (id: string) => Device;
  patch: (id: string, next: Partial<Device>) => Device;
  screenOf: (id: string) => MockScreen;
}

export function createMockDeviceControl({ find, patch, screenOf }: Deps) {
  const timers = new Map<string, ReturnType<typeof setInterval>>();

  const halt = (id: string) => {
    clearInterval(timers.get(id));
    timers.delete(id);
  };

  function drive(id: string, sessionId: string, first: AgentAction = "looking"): Device {
    halt(id);
    const live = find(id).status === "live" ? {} : ({ status: "live", rotation: 0, app: "Daytrips", screen: "Trips" } as const);
    const device = patch(id, { ...live, holder: { by: "agent", sessionId, action: first, pointer: STEPS[0]!.pointer } });
    let at = 0;
    timers.set(
      id,
      setInterval(() => {
        const holder = find(id).holder;
        if (holder?.by !== "agent" || find(id).status !== "live") return halt(id);
        const step = STEPS[(at += 1) % STEPS.length]!;
        if (step.tap) {
          mockTouch(screenOf(id), "down", step.pointer);
          mockTouch(screenOf(id), "up", step.pointer);
        }
        patch(id, { holder: { ...holder, action: step.action, pointer: step.pointer } });
      }, STEP_MS),
    );
    return device;
  }

  function take(id: string): Device {
    const holder = find(id).holder;
    halt(id);
    const pausedSessionId = holder?.by === "agent" ? holder.sessionId : holder?.pausedSessionId;
    return patch(id, { holder: { by: "user", ...(pausedSessionId ? { pausedSessionId } : {}) } });
  }

  /** One viewer connection: false = the daemon would not pass this input to the device. */
  function viewer(id: string) {
    let swallowing = false;
    return (message: DeviceViewerMessage): boolean => {
      if (message.type !== "touch" && message.type !== "input") return true;
      const holder = find(id).holder;
      if (message.type === "touch") {
        if (swallowing) {
          if (message.phase === "up" || message.phase === "cancel") swallowing = false;
          return false;
        }
        if (holder?.by === "agent") {
          if (message.phase !== "down") return false;
          swallowing = true;
          take(id);
          return false;
        }
        if (!holder) patch(id, { holder: { by: "user" } });
        return true;
      }
      return action(id, message.action, false);
    };
  }

  /** A whole action from the user, as the daemon treats it; false = not passed to the device. */
  function action(id: string, a: DeviceAction, mirrored: boolean): boolean {
    const holder = find(id).holder;
    // Menu actions change the device without taking control.
    const menu = a.type === "rotate" || a.type === "appearance" || a.type === "openLink";
    if (holder?.by === "agent") {
      if (mirrored || a.type === "openLink") throw new ApiError("An agent is using it", 409, "held");
      // A press only takes over: it is not carried out.
      if (a.type === "tap" || a.type === "tapElement" || a.type === "swipe" || a.type === "press") take(id);
      return menu;
    }
    if (!holder && !menu) patch(id, { holder: { by: "user" } });
    return true;
  }

  const routes = {
    async takeDevice(id: string): Promise<Device> {
      return take(id);
    },
    async releaseDevice(id: string): Promise<Device> {
      halt(id);
      return patch(id, { holder: undefined });
    },
    async handBackDevice(id: string): Promise<Device> {
      const holder = find(id).holder;
      if (holder?.by !== "user" || !holder.pausedSessionId) throw new ApiError("No paused agent", 409, "no_agent");
      return drive(id, holder.pausedSessionId, "resuming");
    },
    async setDeviceAgentsAllowed(id: string, allowed: boolean): Promise<Device> {
      return patch(id, { agentsAllowed: allowed });
    },
  };

  return { drive, viewer, action, routes };
}
