import { createElement, useMemo, useState } from "react";
import type { ApiInstance } from "@/api";
import type { TerminalDelivery } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { useArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useServerStore } from "@/hooks/useServerStore";
import type { AgentRow } from "../data/agentRows";
import { useScopeThreads } from "../data/commentSelectors";
import {
  attachComments,
  commentErrorText,
  copyAsText,
  newAgentWithComments,
  retryDelivery,
  sendToRichChat,
  sendToTerminal,
  type CommentScope,
} from "../data/threadActions";
import { useAgentRows } from "../data/useAgentRows";
import { useApiOnline } from "../data/useApiOnline";
import { useCommentStore } from "../data/useCommentStore";
import { likelyRecipient } from "./recipient";
import { useCommentScopeLoad } from "../data/useCommentsSync";
import type { CommentSendButtonProps } from "./CommentSendButton";

/** A Rich Chat or draft agent comments can be attached to. */
const attachable = (r: AgentRow) => r.chip === "Rich Chat" || r.chip === "Draft";

/**
 * Everything `CommentSendButton` needs for a scope, from the app's stores: the agents and their state, the
 * Terminal deliveries and the actions. A tab only calls this and spreads the result.
 */
export function useCommentSend(api: ApiInstance, scope: CommentScope): CommentSendButtonProps {
  const { scopeId, scopeKind } = scope;
  useCommentScopeLoad(api, scopeKind, scopeId);
  const threads = useScopeThreads(scopeId);
  const stable = useMemo(() => ({ scopeId, scopeKind }), [scopeId, scopeKind]);
  const sessions = useServerStore((s) => s.sessions);
  const online = useApiOnline(api);
  const deliveries = useCommentStore((s) => s.byScope[scopeId]?.deliveries);
  const [terminalPick, setTerminalPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const drafted = threads.filter((t) => t.messages.some((m) => m.state === "draft"));
  const unfinished = Object.values(deliveries ?? {}).filter((d) => d.state !== "sent" && d.state !== "cancelled");
  // Terminal panes are probed only when there is something to send or in flight.
  const rows = useAgentRows(api, stable, true, drafted.length > 0 || unfinished.length > 0);
  const drafts = drafted.map((t) => ({ id: t.id, attachedTo: t.messages.find((m) => m.state === "draft")!.attachedTo }));
  const attachedTo = drafts.find((d) => d.attachedTo)?.attachedTo;
  // A file that is an artifact has a maker: the artifacts list says who. One inside the worktree is commented on by its repo path.
  const files = attachedTo ? [] : drafted.filter((t) => t.target.kind === "text");
  useArtifactScope(api, scopeKind, files.length ? scopeId : null);
  const artifactMaker = useArtifactsStore((s) => {
    const made = s.byScope[scopeId]?.rows ?? [];
    for (const t of files) {
      const inRepo = t.target.kind === "text" && t.target.pathKind === "repo";
      const by = made.find((r) => (inRepo ? r.inRepo && r.displayPath === t.key : r.path === t.key))?.createdBy;
      if (by) return by;
    }
    return undefined;
  });
  // A Terminal agent is picked here only (never attached); else whoever the drafts are attached to; else, with
  // nobody attached, the agent these would go to if it is a Terminal one, which the server leaves unattached.
  const likely = !attachedTo && drafted.length ? likelyRecipient(drafted, artifactMaker, sessions, rows) : undefined;
  const target =
    rows.find((r) => r.id === terminalPick && r.target === "terminal") ??
    rows.find((r) => r.id === attachedTo) ??
    (likely?.target === "terminal" ? likely : null);
  const toSend = target && target.chip !== "Terminal" ? drafts.filter((d) => d.attachedTo === target.id) : drafts;

  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(commentErrorText(e, "Couldn't send the comments."));
    } finally {
      setBusy(false);
    }
  };
  const delivery = (id: string): TerminalDelivery | undefined => deliveries?.[id];

  return {
    count: toSend.length,
    target: target ? { id: target.id, name: target.name, canSend: target.canSend, why: target.why } : null,
    agents: rows.map((r) => {
      const s = sessions.find((x) => x.id === r.id);
      return {
        id: r.id,
        name: r.name,
        icon: s ? createElement(SessionHarnessIcon, { session: s, size: 14 }) : undefined,
        note: r.chip === "Rich Chat" && !r.warn ? "" : r.why,
        disabled: !attachable(r) && r.target !== "terminal",
      };
    }),
    deliveries: unfinished
      .map((d) => ({ id: d.id, state: d.state, message: d.message, agentName: rows.find((r) => r.id === d.sessionId)?.name ?? "the agent" })),
    error,
    busy,
    offline: !online,
    canCopy: drafts.length > 0,
    canDetach: !!attachedTo,
    onSend: () =>
      void run(async () => {
        if (!target) return;
        const ids = toSend.map((d) => d.id);
        if (target.target === "terminal") await sendToTerminal(api, scope, target.id, ids);
        else await sendToRichChat(api, target.id, ids);
      }),
    onPick: (id) => {
      const r = rows.find((x) => x.id === id);
      if (!r) return;
      if (r.target === "terminal") return setTerminalPick(id);
      setTerminalPick(null);
      void run(() => attachComments(api, scope, id));
    },
    onNewAgent: () => {
      setTerminalPick(null);
      void run(() => newAgentWithComments(api, scope));
    },
    onCopy: () =>
      void run(async () => {
        if (!(await copyAsText(api, scope, drafts.map((d) => d.id)))) setError("Couldn't copy to the clipboard.");
      }),
    onDetach: () => {
      setTerminalPick(null);
      void run(() => attachComments(api, scope, null));
    },
    onCancelDelivery: (id) => void run(() => api.cancelTerminalDelivery(id)),
    onRetryDelivery: (id) => {
      const d = delivery(id);
      if (d) void run(() => retryDelivery(api, scope, d));
    },
    onDismissDelivery: (id) => useCommentStore.getState().dropDelivery(scopeId, id),
  };
}
