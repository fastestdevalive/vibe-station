/**
 * While something drags or slides an edge of the map, the map does not re-measure (no React state per frame, no
 * re-layout, no camera move). It measures once when the last hold is let go.
 */
const holds = new Set<string>();
const released = new Set<() => void>();

export function holdViewport(reason: string, on: boolean): void {
  if (on) {
    holds.add(reason);
    return;
  }
  if (holds.delete(reason) && holds.size === 0) released.forEach((cb) => cb());
}

export const viewportHeld = (): boolean => holds.size > 0;

export function onViewportRelease(cb: () => void): () => void {
  released.add(cb);
  return () => void released.delete(cb);
}
