const listeners = new Set<(msg: string) => void>();

export function emitLinkNotice(msg: string): void {
  for (const listener of listeners) {
    listener(msg);
  }
}

export function subscribeLinkNotice(cb: (msg: string) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
