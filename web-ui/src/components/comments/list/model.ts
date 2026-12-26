import type { CommentMessage, CommentThread } from "@/api/types";
import { surfaceName } from "../data/surfaceKinds";
import type { Unfinished } from "../data/unfinished";
import { threadStatus } from "../surface/status";

/** Pure model of the comment list: counts, groups, order and what each row's state line says. */

export type GroupIcon = "unfinished" | "file" | "artifact" | "page" | "video" | "device";

export const UNFINISHED_KEY = "unfinished";

export interface CommentGroup {
  key: string;
  icon: GroupIcon;
  name: string;
  /** Folder of a file in the repo, else empty. */
  folder: string;
  threads: CommentThread[];
  unfinished: Unfinished[];
}

export type RowState =
  | { kind: "sending"; sendId?: string; sentTo?: string }
  | { kind: "resolved"; by: "you" | "the agent" }
  /** `reply`: an unsent reply on a thread that was already sent. */
  | { kind: "draft"; reply?: string }
  | { kind: "replied"; author: string; text: string }
  | { kind: "sent"; sentTo?: string };

/** The one unsent draft of a comment of a kind this build knows: what can be ticked and sent. */
export const draftOf = (t: CommentThread): CommentMessage | undefined =>
  t.target.kind === "unknown" ? undefined : t.messages.find((m) => m.state === "draft");

export function listCounts(threads: readonly CommentThread[], unfinished: readonly unknown[]) {
  return {
    open: threads.filter((t) => !t.resolvedAt).length + unfinished.length,
    notSent: threads.filter((t) => draftOf(t)).length,
    resolved: threads.filter((t) => t.resolvedAt).length,
  };
}

export function rowState(t: CommentThread): RowState {
  const { unsent, sent } = threadStatus(t);
  if (unsent?.state === "sending") return { kind: "sending", sendId: unsent.sendId, sentTo: unsent.sentTo };
  if (t.resolvedAt) return { kind: "resolved", by: t.resolvedBy === "user" ? "you" : "the agent" };
  if (unsent) return { kind: "draft", ...(sent.length ? { reply: unsent.text } : {}) };
  const last = sent[sent.length - 1];
  if (last && last.author !== "user" && last.text) return { kind: "replied", author: last.author, text: last.text };
  const mine = [...sent].reverse().find((m) => m.sentTo);
  return { kind: "sent", sentTo: mine?.sentTo };
}

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirname = (p: string) => p.slice(0, Math.max(p.lastIndexOf("/"), 0));
const RANK: Record<GroupIcon, number> = { unfinished: -1, file: 0, artifact: 1, page: 2, video: 3, device: 4 };

type Named = Pick<CommentThread, "target" | "key">;

/** The group a comment is listed under. A file, its diff and its rendered page share one. */
export function groupKeyOf({ target, key }: Named): string {
  if (target.kind === "video") return `video:${key}`;
  if (target.kind === "device") return `device:${key}`;
  if (target.kind === "page" && !target.pathKind) return `page:${key}`;
  return `file:${key}`;
}

function groupFor(t: Named): CommentGroup {
  const { target, key } = t;
  const pathKind = target.kind === "unknown" ? undefined : target.pathKind;
  const icon: GroupIcon =
    target.kind === "video"
      ? "video"
      : target.kind === "device"
        ? "device"
        : target.kind === "page" && !pathKind
          ? "page"
          : pathKind === "artifact"
            ? "artifact"
            : "file";
  const named = surfaceName(t);
  const fallback = icon === "page" ? key.replace(/^[a-z]+:\/\//i, "") : icon === "device" ? key : basename(key) || key;
  return {
    key: groupKeyOf(t),
    icon,
    name: named ?? fallback,
    folder: pathKind === "repo" ? dirname(key) : "",
    threads: [],
    unfinished: [],
  };
}

function position(t: CommentThread): number {
  if (t.target.kind === "video") return t.target.timeMs ?? 0;
  if (t.target.kind === "text") return t.anchor?.lines?.start ?? t.target.lines?.start ?? t.number;
  return t.number;
}

/** "Not finished" first, then files and diffs, artifacts, pages, videos, devices; by name inside each kind. */
export function buildGroups(threads: readonly CommentThread[], unfinished: readonly Unfinished[]): CommentGroup[] {
  const groups = new Map<string, CommentGroup>();
  for (const t of threads) {
    const key = groupKeyOf(t);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = groupFor(t)));
    g.threads.push(t);
  }
  const out = [...groups.values()].sort((a, b) => RANK[a.icon] - RANK[b.icon] || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  for (const g of out) g.threads.sort((a, b) => position(a) - position(b) || a.number - b.number);
  if (unfinished.length) {
    out.unshift({ key: UNFINISHED_KEY, icon: "unfinished", name: "Not finished", folder: "", threads: [], unfinished: [...unfinished] });
  }
  return out;
}

export type ListItem =
  | { type: "heading"; id: string; group: CommentGroup; folded: boolean }
  | { type: "unfinished"; id: string; group: CommentGroup; item: Unfinished }
  | { type: "row"; id: string; group: CommentGroup; thread: CommentThread };

/** Headings and the rows of the groups that are not folded, in order. */
export function flatten(groups: readonly CommentGroup[], folds: ReadonlySet<string>): ListItem[] {
  const out: ListItem[] = [];
  for (const group of groups) {
    const folded = folds.has(group.key);
    out.push({ type: "heading", id: `h:${group.key}`, group, folded });
    if (folded) continue;
    for (const item of group.unfinished) out.push({ type: "unfinished", id: item.id, group, item });
    for (const thread of group.threads) out.push({ type: "row", id: thread.id, group, thread });
  }
  return out;
}
