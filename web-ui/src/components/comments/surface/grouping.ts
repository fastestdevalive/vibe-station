import type { CommentThread } from "@/api/types";
import { surfaceName } from "../data/surfaceKinds";
import { describeTarget, formatTime } from "./describe";

/** The list's default heading: time in a video, else the file, page or device. */
export function defaultGroupOf(thread: CommentThread): string {
  const t = thread.target;
  if (t.kind === "video" && t.timeMs != null) return formatTime(t.timeMs);
  if (t.kind === "text" || t.kind === "unknown") return surfaceName(thread) ?? thread.key;
  return surfaceName(thread) ?? describeTarget({ kind: t.kind, key: thread.key }).place ?? thread.key;
}

export interface ThreadGroup {
  label: string;
  threads: CommentThread[];
}

/** By place: video time, then number. Groups in the order of their first thread. */
export function groupThreads(
  threads: readonly CommentThread[],
  groupOf: (t: CommentThread) => string = defaultGroupOf,
): ThreadGroup[] {
  const time = (t: CommentThread) => (t.target.kind === "video" ? (t.target.timeMs ?? 0) : 0);
  const groups = new Map<string, CommentThread[]>();
  for (const t of [...threads].sort((a, b) => time(a) - time(b) || a.number - b.number)) {
    const label = groupOf(t);
    const list = groups.get(label);
    if (list) list.push(t);
    else groups.set(label, [t]);
  }
  return [...groups].map(([label, list]) => ({ label, threads: list }));
}
