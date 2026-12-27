import { createElement, useEffect, useMemo, useState } from "react";
import type { ApiInstance } from "@/api";
import type { CommentThread, TerminalDelivery } from "@/api/types";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { useArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { useServerStore } from "@/hooks/useServerStore";
import type { AgentRow } from "../data/agentRows";
import { useScopeThreads } from "../data/commentSelectors";
import { RICH_SEND_MAX_COMMENTS } from "../data/limits";
import {
  attachComments,
  attachSome,
  commentErrorText,
  commentsMovedOn,
  copyAsText,
  newAgentWithComments,
  RESTART_NOTE,
  retryDelivery,
  sendToRichChat,
  sendToTerminal,
  type CommentScope,
  SubsetUnsupportedError,
} from "../data/threadActions";
import { enqueueTick, ticksSettled } from "../data/tickQueue";
import { useAgentRows } from "../data/useAgentRows";
import { useApiOnline } from "../data/useApiOnline";
import { useCommentsListStore, useScopeList } from "../data/useCommentsListStore";
import { useCommentStore } from "../data/useCommentStore";
import { fetchCommentScope, useCommentScopeLoad } from "../data/useCommentsSync";
import { likelyRecipient } from "./recipient";
import type { CommentSendButtonProps } from "./CommentSendButton";

/** A Rich Chat or draft agent comments can be attached to. */
const attachable = (r: AgentRow) => r.chip === "Rich Chat" || r.chip === "Draft";

export const LIMIT_TEXT = `${RICH_SEND_MAX_COMMENTS} comments at most in one message. Untick some.`;

/** Each thread's unsent comment. The list and the ticks leave out `unknown` targets, which can't be shown. */
function unsentDrafts(threads: CommentThread[]): { id: string; attachedTo?: string | null }[] {
  return threads.flatMap((t) => {
    const draft = t.messages.find((m) => m.state === "draft");
    return draft ? [{ id: t.id, attachedTo: draft.attachedTo }] : [];
  });
}

const listable = (t: CommentThread) => t.target.kind !== "unknown";

/** The unsent drafts as an error saw them: any change to them makes it stale. */
function draftsSignature(scopeId: string): string {
  return (useCommentStore.getState().byScope[scopeId]?.threads ?? [])
    .flatMap((t) => t.messages.filter((m) => m.state === "draft").map((m) => `${t.id}:${m.updatedAt}:${m.attachedTo ?? ""}`))
    .join(",");
}

/** Which unsent comments are ticked, and what a tick means right now. */
export interface CommentTicks {
  /** `attach`: a tick attaches to the Rich Chat / draft agent. `terminal`: it goes with this send. */
  mode: "attach" | "terminal";
  target: AgentRow | null;
  canToggle: boolean;
  /** `false`: the daemon can't attach single comments (attach mode). */
  supported: boolean;
  isTicked(threadId: string): boolean;
  tickedIds: string[];
  untickedCount: number;
  toggle(threadId: string): void;
  attachRest(): void;
  /** The tick queue has drained; `false` = a write failed. */
  settled(): Promise<boolean>;
}

/**
 * Everything `CommentSendButton` needs for a scope, from the app's stores: the agents and their state, the
 * Terminal deliveries, the ticks and the actions. A list only calls this and spreads the result.
 */
export function useCommentSend(
  api: ApiInstance,
  scope: CommentScope,
  /** `probe: false` while the button isn't on screen: Terminal agents aren't looked at. */
  { probe = true }: { probe?: boolean } = {},
): CommentSendButtonProps & { ticks: CommentTicks; sendFailed: boolean } {
  const { scopeId, scopeKind } = scope;
  useCommentScopeLoad(api, scopeKind, scopeId);
  const threads = useScopeThreads(scopeId);
  const stable = useMemo(() => ({ scopeId, scopeKind }), [scopeId, scopeKind]);
  const sessions = useServerStore((s) => s.sessions);
  const online = useApiOnline(api);
  const deliveries = useCommentStore((s) => s.byScope[scopeId]?.deliveries);
  const loaded = useCommentStore((s) => s.byScope[scopeId]?.status === "ready");
  const attachByIds = useCommentStore((s) => s.byScope[scopeId]?.attachByIds === true);
  const hadAttachByIds = useCommentStore((s) => s.byScope[scopeId]?.hadAttachByIds === true);
  const list = useScopeList(scopeId);
  const { terminalPick, terminalUnticked, lastRichTarget, pendingTicks } = list;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ text: string; send: boolean; drafts: string } | null>(null);
  const fail = (text: string, send = false) => setFailure({ text, send, drafts: draftsSignature(scopeId) });
  const signature = draftsSignature(scopeId);
  useEffect(() => {
    if (failure && failure.drafts !== signature) setFailure(null);
  }, [failure, signature]);
  // Closing the list drops what went wrong in it, except a failed send: the bar still says so.
  useEffect(() => {
    if (!probe) return undefined;
    return () => {
      setFailure((f) => (f?.send ? f : null));
      useCommentsListStore.getState().patch(scopeId, { tickError: null });
    };
  }, [probe, scopeId]);

  const drafted = threads.filter((t) => listable(t) && t.messages.some((m) => m.state === "draft"));
  const unfinished = Object.values(deliveries ?? {}).filter((d) => d.state !== "sent" && d.state !== "cancelled");
  // Terminal panes are probed only when there is something to send or in flight.
  const rows = useAgentRows(api, stable, true, probe && (drafted.length > 0 || unfinished.length > 0));
  const drafts = unsentDrafts(drafted);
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
  // The agent picked for Terminal (never attached), else whoever the drafts are attached to, else the last Rich
  // agent they were attached to, else the likely one, else the first that takes attachments.
  const last = rows.find((r) => r.id === lastRichTarget && attachable(r));
  const likely =
    !attachedTo && !last && drafted.length ? likelyRecipient(drafted, artifactMaker, sessions, rows) : undefined;
  // A Terminal agent that can't take a paste right now stays the one aimed at: Send is off and says why.
  const target: AgentRow | null =
    rows.find((r) => r.id === terminalPick && r.chip === "Terminal") ??
    rows.find((r) => r.id === attachedTo) ??
    last ??
    (likely && (likely.target === "terminal" || likely.canAttach || likely.pending || likely.probe) ? likely : undefined) ??
    (drafted.length ? rows.find((r) => r.canAttach) : undefined) ??
    null;
  const mode = target?.chip === "Terminal" ? "terminal" : "attach";

  const isTicked = (id: string): boolean => {
    if (mode === "terminal") return !terminalUnticked.has(id);
    const pending = pendingTicks[id];
    const to = pending !== undefined ? pending : drafts.find((d) => d.id === id)?.attachedTo;
    return !!target && to === target.id;
  };
  const tickedIds = drafts.filter((d) => isTicked(d.id)).map((d) => d.id);
  const untickedIds = drafts.filter((d) => !isTicked(d.id)).map((d) => d.id);
  const supported = mode === "terminal" || hadAttachByIds;
  const canToggle = !!target && (mode === "terminal" || (attachByIds && attachable(target)));

  // Remember the Rich agent in use, so unticking every comment does not forget it.
  useEffect(() => {
    if (attachedTo && !terminalPick && attachedTo !== lastRichTarget) {
      useCommentsListStore.getState().patch(scopeId, { lastRichTarget: attachedTo });
    }
  }, [scopeId, attachedTo, terminalPick, lastRichTarget]);

  // Sent and deleted comments leave the set, so a later comment starts ticked.
  const draftKey = drafts.map((d) => d.id).join(",");
  useEffect(() => {
    if (!loaded || !terminalUnticked.size) return;
    const ids = new Set(draftKey.split(","));
    const kept = [...terminalUnticked].filter((id) => ids.has(id));
    if (kept.length !== terminalUnticked.size) {
      useCommentsListStore.getState().patch(scopeId, { terminalUnticked: new Set(kept) });
    }
  }, [scopeId, loaded, draftKey, terminalUnticked]);

  const patch = useCommentsListStore.getState().patch;
  const run = async (fn: () => Promise<unknown>, send = false) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    patch(scopeId, { tickError: null });
    try {
      // Ticks still on their way go first; a failed one stops the action (its error is shown).
      if (await ticksSettled(scopeId)) await fn();
    } catch (e) {
      // Read the list first: the message is about what is there now.
      if (commentsMovedOn(e)) await fetchCommentScope(api, scopeKind, scopeId);
      fail(commentErrorText(e, "Couldn't send the comments."), send);
    } finally {
      setBusy(false);
    }
  };
  const delivery = (id: string): TerminalDelivery | undefined => deliveries?.[id];

  const toggle = (id: string) => {
    if (!canToggle || !target) return;
    if (mode === "terminal") {
      const next = new Set(terminalUnticked);
      if (!next.delete(id)) next.add(id);
      patch(scopeId, { terminalUnticked: next });
      return;
    }
    enqueueTick(api, stable, id, isTicked(id) ? null : target.id);
  };
  const attachRest = () => {
    if (!target) return;
    if (mode === "terminal") return patch(scopeId, { terminalUnticked: new Set() });
    void run(() => attachComments(api, scope, target.id, attachByIds ? untickedIds : undefined));
  };

  // Hand the unsent comments to an agent. Nothing ticked, or nothing left out: "all". Otherwise exactly the ticked
  // ones: an unticked comment never goes along, whatever changed meanwhile.
  const handOver = async (give: (threadIds: "all" | string[]) => Promise<unknown>) => {
    if (!tickedIds.length) return give("all");
    const current = () => useCommentStore.getState().byScope[scopeId];
    // After a reconnect the daemon's support is unknown until the list is read again, which also brings the drafts
    // up to date.
    if (!current()?.attachByIds && current()?.hadAttachByIds) {
      await fetchCommentScope(api, scopeKind, scopeId);
      if (!current()?.attachByIds && current()?.hadAttachByIds) throw new Error("Couldn't reload the comments. Try again.");
    }
    const threadsNow = current()?.threads ?? [];
    const listed = unsentDrafts(threadsNow.filter(listable));
    const ticked = listed.filter((d) => tickedIds.includes(d.id)).map((d) => d.id);
    if (!ticked.length) throw new Error("Some comments changed, review and send again.");
    if (ticked.length === listed.length) return give("all");
    if (!current()?.attachByIds) throw new SubsetUnsupportedError();
    // The daemon moves every attached draft along with the picked ones: detach the unticked ones first.
    const stray = unsentDrafts(threadsNow)
      .filter((d) => d.attachedTo && !tickedIds.includes(d.id))
      .map((d) => d.id);
    if (stray.length) await attachSome(api, scope, null, stray);
    await give(ticked);
  };
  const only = (ids: "all" | string[]) => (ids === "all" ? undefined : ids);

  return {
    count: tickedIds.length,
    untickedCount: untickedIds.length,
    ...(tickedIds.length > RICH_SEND_MAX_COMMENTS ? { limitText: LIMIT_TEXT } : {}),
    // The failed write already says it: once is enough.
    ...(mode === "attach" && !supported && online && drafts.length && (failure?.text ?? list.tickError) !== RESTART_NOTE
      ? { note: RESTART_NOTE }
      : {}),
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
    error: failure?.text ?? list.tickError,
    sendFailed: !!failure?.send,
    busy,
    offline: !online,
    canCopy: drafts.length > 0,
    canDetach: !!attachedTo,
    onSend: () =>
      void run(async () => {
        if (!target?.canSend || !tickedIds.length) return;
        if (target.target === "terminal") await sendToTerminal(api, scope, target.id, tickedIds);
        else await sendToRichChat(api, target.id, tickedIds);
      }, true),
    onAttachRest: attachRest,
    onPick: (id) => {
      const r = rows.find((x) => x.id === id);
      if (!r) return;
      if (r.target === "terminal") {
        const unticked = tickedIds.length ? untickedIds : [];
        patch(scopeId, { terminalPick: id, lastRichTarget: null, terminalUnticked: new Set(unticked) });
        return;
      }
      patch(scopeId, { terminalPick: null });
      void run(() => handOver((ids) => attachComments(api, scope, id, only(ids))));
    },
    onNewAgent: () => {
      patch(scopeId, { terminalPick: null });
      void run(() => handOver((ids) => newAgentWithComments(api, scope, only(ids))));
    },
    onCopy: () =>
      void run(async () => {
        if (!(await copyAsText(api, scope, drafts.map((d) => d.id)))) fail("Couldn't copy to the clipboard.");
      }),
    onDetach: () => {
      patch(scopeId, { terminalPick: null });
      void run(() => attachComments(api, scope, null));
    },
    onCancelDelivery: (id) => void run(() => api.cancelTerminalDelivery(id)),
    onRetryDelivery: (id) => {
      const d = delivery(id);
      if (d) void run(() => retryDelivery(api, scope, d));
    },
    onDismissDelivery: (id) => useCommentStore.getState().dropDelivery(scopeId, id),
    ticks: {
      mode,
      target,
      canToggle,
      supported,
      isTicked,
      tickedIds,
      untickedCount: untickedIds.length,
      toggle,
      attachRest,
      settled: () => ticksSettled(scopeId),
    },
  };
}
