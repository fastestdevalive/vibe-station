import { useCallback, useRef, useState } from "react";
import type { NormalizedEvent } from "@/api/types";
import { apiErrorText } from "@/lib/apiErrorText";

const FAILED = "Couldn't retry the last message.";

/**
 * The error card's Retry: re-send the last user message. A cut window may not
 * hold its row, so `findLastUserMessage` pages back for it. The result is dropped
 * if a newer message arrived or was sent while it searched.
 */
export function useRetryLastMessage({
  sessionId,
  pending,
  getLiveEvents,
  findLastUserMessage,
  send,
  onError,
}: {
  sessionId: string | null;
  pending: ReadonlyArray<{ turnId: string; message: string }>;
  /** The live conversation's loaded rows, read at call time. */
  getLiveEvents: () => readonly NormalizedEvent[];
  findLastUserMessage: () => Promise<string | null>;
  send: (message: string, attachmentIds: string[]) => Promise<unknown>;
  onError: (message: string) => void;
}): { retry: () => Promise<void>; retrying: boolean } {
  const latest = { sessionId, pending, getLiveEvents, findLastUserMessage, send, onError };
  const latestRef = useRef(latest);
  latestRef.current = latest;
  /** Session whose retry is running; repeat clicks meanwhile are ignored. */
  const runningRef = useRef<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);

  const retry = useCallback(async () => {
    const id = latestRef.current.sessionId;
    if (!id || runningRef.current === id) return;
    runningRef.current = id;
    setRunning(id);
    const before = latestRef.current;
    const newestSeq = before.getLiveEvents().reduce((max, ev) => Math.max(max, ev.logSeq ?? 0), 0);
    const sent = new Set(before.pending.map((p) => p.turnId));
    try {
      const found = await before.findLastUserMessage();
      const now = latestRef.current;
      if (now.sessionId !== id) return;
      const superseded =
        now.pending.some((p) => !sent.has(p.turnId)) ||
        now
          .getLiveEvents()
          .some((ev) => ev.kind === "user" && !ev.silent && !ev.superseded && (ev.logSeq ?? 0) > newestSeq);
      if (superseded) return;
      const text = found ?? now.pending[now.pending.length - 1]?.message;
      if (!text) {
        now.onError(FAILED);
        return;
      }
      await now.send(text, []);
    } catch (e) {
      if (latestRef.current.sessionId === id) latestRef.current.onError(apiErrorText(e, FAILED));
    } finally {
      if (runningRef.current === id) {
        runningRef.current = null;
        setRunning(null);
      }
    }
  }, []);

  return { retry, retrying: running !== null && running === sessionId };
}
