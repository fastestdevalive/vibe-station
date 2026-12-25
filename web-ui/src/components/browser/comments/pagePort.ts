/**
 * The comment overlay's line to the framed page: requests with replies, and the page's pushes. `useBrowserHost`
 * owns the message listener and hands over only messages from its frame's exact origin and current document.
 */
import type { PageRequest } from "../injected/pageProtocol";
import { parseSelection, type PageSelection } from "./pageMessages";

export const PAGE_REQUEST_TIMEOUT_MS = 10_000;

export type PageEvent =
  /** Scrolled, resized, changed, or a new page is ready: marked things may have moved. */
  | { type: "changed" }
  /** The document was replaced: positions read from it are gone. */
  | { type: "document" }
  | { type: "selection"; selection: PageSelection | null }
  | { type: "comment-key" };

interface Waiting {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: number;
}

export function createPagePort(send: (message: Record<string, unknown>) => boolean) {
  const waiting = new Map<string, Waiting>();
  const listeners = new Set<(event: PageEvent) => void>();
  const emit = (event: PageEvent) => listeners.forEach((listener) => listener(event));
  let seq = 0;
  let changedQueued = false;
  /** The page can push these as fast as it likes: at most one per frame. */
  const changed = () => {
    if (changedQueued) return;
    changedQueued = true;
    window.requestAnimationFrame(() => {
      changedQueued = false;
      emit({ type: "changed" });
    });
  };

  const take = (requestId: string): Waiting | undefined => {
    const found = waiting.get(requestId);
    if (!found) return undefined;
    waiting.delete(requestId);
    window.clearTimeout(found.timer);
    return found;
  };

  return {
    request(request: PageRequest): Promise<unknown> {
      const requestId = `page-${++seq}`;
      return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => take(requestId)?.reject(new Error("The page did not answer")), PAGE_REQUEST_TIMEOUT_MS);
        waiting.set(requestId, { resolve, reject, timer });
        if (!send({ type: "vst:page", requestId, ...request })) take(requestId)?.reject(new Error("The page is not ready"));
      });
    },
    on(listener: (event: PageEvent) => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** A validated frame message; other types are ignored. */
    receive(m: Record<string, unknown>): void {
      if (m.type === "vst:page-result") {
        const found = typeof m.requestId === "string" ? take(m.requestId) : undefined;
        if (m.ok === true) found?.resolve(m.data);
        else found?.reject(new Error("The page could not do that"));
      } else if (m.type === "vst:changed") changed();
      else if (m.type === "vst:selection") emit({ type: "selection", selection: parseSelection(m) });
      else if (m.type === "vst:comment-key") emit({ type: "comment-key" });
    },
    ready(): void {
      emit({ type: "changed" });
    },
    newDocument(): void {
      for (const requestId of [...waiting.keys()]) take(requestId)?.reject(new Error("The page changed"));
      emit({ type: "selection", selection: null });
      emit({ type: "document" });
    },
  };
}

export type PagePort = ReturnType<typeof createPagePort>;
