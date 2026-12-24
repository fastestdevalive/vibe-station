import { useSyncExternalStore } from "react";

/**
 * The unsent reply field's text, once per thread: the list, the box and the chat card show the same words, and
 * closing any of them loses nothing.
 */
const texts = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};

function write(threadId: string, text: string) {
  if (text) texts.set(threadId, text);
  else texts.delete(threadId);
  listeners.forEach((f) => f());
}

export function useReplyText(threadId: string): [string, (text: string) => void] {
  const text = useSyncExternalStore(subscribe, () => texts.get(threadId) ?? "");
  return [text, (t) => write(threadId, t)];
}

/** Saves the reply; the field is cleared only if that worked and nothing more was typed. */
export async function submitReply(threadId: string, save: (text: string) => Promise<unknown>): Promise<boolean> {
  const sent = texts.get(threadId) ?? "";
  if (!sent.trim()) return false;
  try {
    await save(sent.trim());
  } catch {
    return false;
  }
  if (texts.get(threadId) === sent) write(threadId, "");
  return true;
}
