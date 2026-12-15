import type { CompareBase, FileScope } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { useWorkspaceStore } from "@/hooks/useStore";

const stripOrigin = (branch: string): string => branch.replace(/^origin\//, "");

/**
 * The default branch a worktree can additionally be compared against, or null when there is no such option:
 * project scope, unknown default branch, or a base branch that already is the default (ignoring `origin/`).
 */
export function useDefaultCompareBranch(worktreeId: string | null, scope: FileScope = "worktree"): string | null {
  const projectId = useServerStore((s) => s.worktrees.find((w) => w.id === worktreeId)?.projectId);
  const baseBranch = useServerStore((s) => s.worktrees.find((w) => w.id === worktreeId)?.baseBranch);
  const defaultBranch = useServerStore((s) => s.projects.find((p) => p.id === projectId)?.defaultBranch);
  if (scope !== "worktree" || !baseBranch || !defaultBranch) return null;
  return stripOrigin(defaultBranch) === stripOrigin(baseBranch) ? null : defaultBranch;
}

/**
 * The Files tool's compare base: a persisted `"default"` with no such option reads as `"base"`. Until the server
 * store has loaded, availability is unknown and the stored `"default"` is trusted.
 */
export function useFilesCompareBase(
  worktreeId: string | null,
  scope: FileScope = "worktree",
): { defaultBranch: string | null; compareBase: CompareBase } {
  const defaultBranch = useDefaultCompareBranch(worktreeId, scope);
  const stored = useWorkspaceStore((s) => (worktreeId ? s.compareBaseByWorktree[worktreeId] : undefined));
  const loaded = useServerStore((s) => s.loaded);
  const useDefault = scope === "worktree" && stored === "default" && (defaultBranch !== null || !loaded);
  return { defaultBranch, compareBase: useDefault ? "default" : "base" };
}
