import { createElement, useCallback } from "react";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";
import type { AgentOf } from "../surface";

/** How a thread card shows a session: its name and harness glyph. */
export function useAgentOf(): AgentOf {
  const sessions = useServerStore((s) => s.sessions);
  return useCallback<AgentOf>(
    (id) => {
      const s = sessions.find((x) => x.id === id);
      return s ? { name: sessionLabel(s), icon: createElement(SessionHarnessIcon, { session: s, size: 12 }) } : undefined;
    },
    [sessions],
  );
}
