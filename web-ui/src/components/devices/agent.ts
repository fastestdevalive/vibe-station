/** Who is using a device, in the words the list, the tab and the screen show. */
import { createElement } from "react";
import type { AgentAction, Device, DevicePoint, Session } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import type { AgentOf } from "@/components/comments/surface";
import type { MenuItem } from "@/components/layout/GroupTabsStrip";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";

export interface DeviceAgent {
  /** Undefined while the session list doesn't know it. */
  session: Session | undefined;
  name: string;
  action: AgentAction | undefined;
  pointer: DevicePoint | undefined;
}

/** The agent holding the device, or null. */
export function useDeviceAgent(device: Device | undefined): DeviceAgent | null {
  const holder = device?.holder?.by === "agent" ? device.holder : null;
  const session = useServerStore((s) => (holder ? s.sessions.find((x) => x.id === holder.sessionId) : undefined));
  if (!holder) return null;
  return { session, name: session ? sessionLabel(session) : "An agent", action: holder.action, pointer: holder.pointer };
}

/** The name of a paused agent; null without one. */
export function useSessionName(sessionId: string | undefined): string | null {
  const session = useServerStore((s) => (sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined));
  if (!sessionId) return null;
  return session ? sessionLabel(session) : "The agent";
}

/** A session as the comment parts show it. */
export function useAgentOf(): AgentOf {
  const sessions = useServerStore((s) => s.sessions);
  return (id) => {
    const s = sessions.find((x) => x.id === id);
    return s ? { name: sessionLabel(s), icon: createElement(SessionHarnessIcon, { session: s, size: 12 }) } : undefined;
  };
}

/** Phones are off limits to agents until the user turns this on. */
export const agentsAllowedItem = (device: Device, onSelect: () => void): MenuItem => ({
  label: "Let agents use this phone",
  hint: device.agentsAllowed ? "On" : "Off",
  onSelect,
});
