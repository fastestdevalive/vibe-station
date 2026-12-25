import type { CommentThread } from "@/api/types";
import { threadStatus } from "@/components/comments/surface";

/** Most urgent first. */
const URGENCY = ["replied", "draft", "sent", "resolved"] as const;
export type MarkState = (typeof URGENCY)[number];

/** Comments at one time (to 0.1 s), in number order. */
export interface MarkTime {
  time: number;
  threads: CommentThread[];
}

/** One mark on the timeline: the times whose marks would touch. */
export interface TimelineMark {
  /** Seconds: the middle of the merged times. */
  time: number;
  times: MarkTime[];
  state: MarkState;
  /** The thread whose number the mark shows: the most urgent one. */
  lead: CommentThread;
  count: number;
}

export function threadState(thread: CommentThread): MarkState {
  const { pin, unsent } = threadStatus(thread);
  if (pin === "replied") return "replied";
  if (unsent) return "draft";
  return pin === "resolved" ? "resolved" : "sent";
}

export function threadSeconds(thread: CommentThread): number | null {
  const ms = thread.target.kind === "video" ? thread.target.timeMs : undefined;
  return ms == null ? null : ms / 1000;
}

function byTime(threads: CommentThread[]): MarkTime[] {
  const groups = new Map<number, CommentThread[]>();
  for (const thread of threads) {
    const seconds = threadSeconds(thread);
    if (seconds == null) continue;
    const key = Math.round(seconds * 10);
    groups.set(key, [...(groups.get(key) ?? []), thread]);
  }
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([key, list]) => ({ time: key / 10, threads: list.sort((a, b) => a.number - b.number) }));
}

/** `threads` are the visible ones (already filtered). Times closer than `minGap` pixels share a mark. */
export function timelineMarks(threads: CommentThread[], duration: number, width: number, minGap: number): TimelineMark[] {
  if (!(duration > 0)) return [];
  const clusters: MarkTime[][] = [];
  for (const entry of byTime(threads)) {
    const last = clusters[clusters.length - 1];
    const previous = last?.[last.length - 1];
    if (last && previous && ((entry.time - previous.time) / duration) * width < minGap) last.push(entry);
    else clusters.push([entry]);
  }
  return clusters.map((times) => {
    const all = times.flatMap((t) => t.threads);
    const ranked = [...all].sort((a, b) => URGENCY.indexOf(threadState(a)) - URGENCY.indexOf(threadState(b)));
    const lead = ranked[0]!;
    return { time: (times[0]!.time + times[times.length - 1]!.time) / 2, times, state: threadState(lead), lead, count: all.length };
  });
}

/** Clicking a mark again steps through its merged times; returns the thread to select. */
export function nextThreadAtMark(mark: TimelineMark, selectedId: string | null, currentTime: number): CommentThread {
  const at = mark.times.findIndex((t) => t.threads.some((th) => th.id === selectedId));
  let next = 0;
  if (at >= 0) next = Math.abs(currentTime - mark.times[at]!.time) < 0.05 ? (at + 1) % mark.times.length : at;
  const entry = mark.times[next]!;
  return entry.threads.find((th) => th.id === selectedId) ?? entry.threads[0]!;
}

/** `[` / `]`: the comment before or after the selected one, else the nearest in that direction. */
export function stepThread(threads: CommentThread[], selectedId: string | null, currentTime: number, direction: 1 | -1): CommentThread | null {
  const ordered = byTime(threads).flatMap((t) => t.threads);
  if (!ordered.length) return null;
  const selected = ordered.findIndex((t) => t.id === selectedId);
  if (selected >= 0) return ordered[(selected + direction + ordered.length) % ordered.length]!;
  if (direction > 0) return ordered.find((t) => threadSeconds(t)! >= currentTime - 0.05) ?? ordered[0]!;
  return [...ordered].reverse().find((t) => threadSeconds(t)! <= currentTime + 0.05) ?? ordered[ordered.length - 1]!;
}
