import type { CommentThread, TextTarget } from "@/api/types";
import { useMemo } from "react";
import { useCommentStore, type CommentScopeState } from "./useCommentStore";
import { useUnfinishedStore } from "./unfinished";

const NONE: CommentThread[] = [];

export type TextThread = CommentThread & { target: TextTarget };

export const isTextThread = (t: CommentThread): t is TextThread => t.target.kind === "text";

/** `useCommentStore` slice for one scope (undefined until requested). */
export function useCommentScope(scopeId: string | null | undefined): CommentScopeState | undefined {
  return useCommentStore((s) => (scopeId ? s.byScope[scopeId] : undefined));
}

/** Stable thread list for a scope (same array until it changes). */
export function useScopeThreads(scopeId: string | null | undefined): CommentThread[] {
  return useCommentStore((s) => (scopeId ? s.byScope[scopeId]?.threads : undefined)) ?? NONE;
}

/** Badges and file chips count open threads plus not finished ones. */
export function countsByPath(threads: readonly CommentThread[], unfinished: readonly { key: string }[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (path: string) => out.set(path, (out.get(path) ?? 0) + 1);
  // `pathKind` is set whenever the key is a file: text, and a file-backed video or page.
  for (const t of threads) if (!t.resolvedAt && "pathKind" in t.target && t.target.pathKind) add(t.key);
  for (const u of unfinished) add(u.key);
  return out;
}

export function useCountsByPath(scopeId: string | null | undefined): Map<string, number> {
  const threads = useScopeThreads(scopeId);
  const all = useUnfinishedStore((s) => s.items);
  return useMemo(() => countsByPath(threads, all.filter((u) => u.scopeId === scopeId)), [threads, all, scopeId]);
}

/** Open + not finished in a scope (the tools badge). */
export function useCommentCount(scopeId: string | null | undefined): number {
  const open = useScopeThreads(scopeId).filter((t) => !t.resolvedAt).length;
  const pending = useUnfinishedStore((s) => s.items.filter((u) => u.scopeId === scopeId).length);
  return open + pending;
}
