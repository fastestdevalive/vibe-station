/** The order in which "Do it on all" carries things out. */
import type { DeviceAction } from "@/api/types";

type Scroll = Extract<DeviceAction, { type: "scroll" }>;

export function createMirrorQueue(
  deliver: (deviceId: string, action: DeviceAction) => Promise<unknown>,
  onError: (error: unknown) => void,
) {
  // What the source screens do goes through one queue, so nothing overtakes a tap that is still reading the screen.
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = (task: () => unknown) => {
    turn = turn.then(task).catch(onError);
  };
  // One queue per device keeps repeated actions in order; scrolls that are still waiting are added together.
  const queues = new Map<string, Promise<unknown>>();
  const scrolls = new Map<string, Scroll>();
  const enqueue = (id: string, task: () => Promise<unknown>) => {
    queues.set(id, (queues.get(id) ?? Promise.resolve()).then(task).catch(onError));
  };
  const send = (id: string, action: DeviceAction) => {
    if (action.type !== "scroll") {
      scrolls.delete(id);
      return enqueue(id, () => deliver(id, action));
    }
    const waiting = scrolls.get(id);
    if (waiting) {
      waiting.dx += action.dx;
      waiting.dy += action.dy;
      return;
    }
    const scroll = { ...action };
    scrolls.set(id, scroll);
    enqueue(id, () => {
      if (scrolls.get(id) === scroll) scrolls.delete(id);
      return deliver(id, scroll);
    });
  };
  return { inTurn, enqueue, send };
}
