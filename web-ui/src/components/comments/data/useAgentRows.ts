import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { Session, TerminalReadiness } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";
import { isSessionModeMissing } from "@/lib/modeIcon";
import { ensureLoaded, retainSubscription, useModesStore } from "@/store/modesStore";
import { buildAgentRow, wantsReadiness, type AgentRow } from "./agentRows";
import type { CommentScope } from "./threadActions";

/** Agents of a comment scope: a worktree's sessions, or a project's direct sessions. Live agents only. */
export function sessionsInScope(sessions: readonly Session[], scope: CommentScope): Session[] {
  return sessions
    .filter((s) => {
      if (s.type !== "agent" || s.archivedAt) return false;
      return scope.scopeKind === "worktree" ? s.worktreeId === scope.scopeId : !s.worktreeId && s.projectId === scope.scopeId;
    })
    .sort((a, b) => Number(b.isMain) - Number(a.isMain) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.createdAt.localeCompare(b.createdAt));
}

/** How often a Terminal agent that is not at its prompt is looked at again while the Send button is shown. */
const HELD_RECHECK_MS = 5000;

/**
 * The Send menu's rows: every agent of the scope with its LIVE state (`sessionStates[id] ?? session.state`, never
 * `.lifecycleState`), CLI capability and, when `probe`, the readiness of each Terminal row (a bounded pane probe; failure or `unknown` leaves the plain state text). The delivery-time probe is the real gate.
 */
export function useAgentRows(api: ApiInstance, scope: CommentScope, active: boolean, probe = active): AgentRow[] {
  const sessions = useServerStore((s) => s.sessions);
  const states = useWorkspaceStore((s) => s.sessionStates);
  const modes = useModesStore((s) => s.modes);
  const modesLoaded = useModesStore((s) => s.loaded);
  const [caps, setCaps] = useState<Map<string, boolean> | null>(null);
  const [readiness, setReadiness] = useState<Record<string, TerminalReadiness>>({});
  const probed = useRef(new Map<string, string>());
  // Probes that answered (or failed): until then a Terminal row is `pending` for the default selection.
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    void ensureLoaded(api);
    return retainSubscription(api);
  }, [api, active]);

  useEffect(() => {
    if (!active) return undefined;
    let live = true;
    api
      .getSupportedClis()
      .then((list) => {
        if (live) setCaps(new Map(list.map((c) => [c.id, c.supportsTerminalComments === true])));
      })
      .catch(() => {
        // Capability unknown: Terminal rows stay "checking support…" (disabled) rather than offering a doomed send.
      });
    return () => {
      live = false;
    };
  }, [api, active]);

  const scoped = useMemo(() => sessionsInScope(sessions, scope), [sessions, scope]);

  const rows = useMemo(
    () =>
      scoped.map((session) => {
        const state = states[session.id] ?? session.state;
        const mode = session.modeId ? modes.get(session.modeId) : undefined;
        // As the daemon resolves it: an agent started without a preset carries its own CLI.
        const cli = session.cli ?? mode?.cli;
        return buildAgentRow({
          session,
          state,
          supportsTerminalComments: cli && caps ? (caps.get(cli) ?? false) : undefined,
          modeMissing: !session.cli && modesLoaded && isSessionModeMissing(session, modes),
          readiness: readiness[session.id],
          readinessPending: !settled.has(session.id),
        });
      }),
    [scoped, states, modes, modesLoaded, caps, readiness, settled],
  );

  const read = useCallback(
    (id: string) =>
      void api
        .terminalReadiness(id)
        .then((r) => {
          if (mounted.current) setReadiness((cur) => (cur[id] === r ? cur : { ...cur, [id]: r }));
        })
        .catch(() => {
          // Unknown: plain state text, the delivery-time probe decides.
        })
        .finally(() => {
          if (mounted.current) setSettled((cur) => (cur.has(id) ? cur : new Set(cur).add(id)));
        }),
    [api],
  );

  // Read readiness on open and again whenever the agent's state changes: a reading taken while it worked says
  // nothing about the prompt it stops at.
  const probeKey = rows.filter(wantsReadiness).map((r) => `${r.id}:${r.state}`).join(",");
  useEffect(() => {
    if (!probe) {
      probed.current.clear();
      return;
    }
    if (!probeKey) return;
    for (const key of probeKey.split(",")) {
      const [id = "", state = ""] = key.split(":");
      if (probed.current.get(id) === state) continue;
      probed.current.set(id, state);
      read(id);
    }
  }, [probe, probeKey, read]);

  // An agent held back by its last reading (a dialog, a prompt not drawn yet) becomes ready without a state change.
  const heldKey = rows.filter((r) => r.probe && !r.pending).map((r) => r.id).join(",");
  useEffect(() => {
    if (!probe || !heldKey) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) heldKey.split(",").forEach(read);
    }, HELD_RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [probe, heldKey, read]);

  return rows;
}
