/* Critically damped springs: exact for any frame length, and they keep their speed when the goal changes. */

export type Pose = Record<string, number>;

/** How stiff the map's parts are: there within about 0.66 s, so they arrive with the camera (`PANE_MOVE`). */
export const PART_SPEED = 10;

/**
 * Moves `cur` towards `to` by `dt` seconds, `w` being the spring's stiffness. False once it has arrived.
 * `stepSpring` in `fly.ts` is the same step on a single share: change both together.
 */
export function spring(cur: Pose, v: Pose, to: Pose, w: number, dt: number): boolean {
  let live = false;
  const e = Math.exp(-w * dt);
  for (const f in to) {
    const d = cur[f]! - to[f]!;
    const c = (v[f] ?? 0) + w * d;
    cur[f] = to[f]! + (d + c * dt) * e;
    v[f] = ((v[f] ?? 0) - w * c * dt) * e;
    if (Math.abs(cur[f]! - to[f]!) > 0.12 || Math.abs(v[f]!) > 3) live = true;
  }
  if (!live) Object.assign(cur, to);
  return live;
}

export interface Part {
  cur: Pose;
  to: Pose;
  /** Null while the part stands still. */
  v: Pose | null;
  /** It does not set off before this time (ms, `performance.now`). */
  wait?: number;
}

/**
 * Gives a part its new goal. `part` is what it was (undefined: it is new, and starts at `from` if given,
 * else at its goal). With `snap` it is simply put there.
 */
export function settle(part: Part | undefined, to: Pose, snap: boolean, from?: Pose): Part {
  if (!part || snap) {
    const start = !snap && from ? from : to;
    return { to, cur: { ...start }, v: start === to ? null : {} };
  }
  if (Object.keys(to).some((f) => to[f] !== part.to[f])) part.v ??= {};
  part.to = to;
  return part;
}
