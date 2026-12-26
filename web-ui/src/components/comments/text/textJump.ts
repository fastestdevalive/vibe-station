import type { CommentThread } from "@/api/types";
import { withoutStoreFileOpen } from "@/hooks/contentBridge";
import { useWorkspaceStore } from "@/hooks/useStore";
import { diffTab, fileTab } from "@/lib/baseLayout";
import { openContent } from "@/lib/openContent";
import { isSplitContent, showFilesTool } from "@/lib/toolsPaneView";
import { openReport } from "@/lib/openReport";
import { registerSurfaceKind } from "../data/surfaceKinds";

/**
 * Line a thread sits at now: the re-anchored span when the daemon found one, else the original one, clamped to
 * the file length when known. An outdated comment therefore opens "where it was".
 */
export function commentJumpLine(t: CommentThread, fileLength?: number): number {
  const raw = t.anchor?.lines?.start ?? (t.target.kind === "text" ? t.target.lines?.start : undefined) ?? 1;
  const clamped = fileLength != null && fileLength > 0 ? Math.min(raw, fileLength) : raw;
  return Math.max(1, clamped);
}

/** `CSS.escape` with a fallback for environments without it (jsdom). */
export const cssEscape = (s: string): string =>
  typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(s) : s.replace(/[^\w-]/g, "\\$&");

registerSurfaceKind("text", {
  open: (t) => {
    // Text picked on a rendered report has no place to show in the source.
    if (t.target.kind === "text" && t.target.surface === "html") {
      openReport(t.scopeId, t.key, t.scopeKind === "project" ? "project" : "worktree");
      return;
    }
    // A diff comment opens the diff in its own scope; every other one the plain file.
    const from = t.target.kind === "text" && t.target.surface === "diff" ? t.target.diff?.scope : undefined;
    const line = commentJumpLine(t);
    const ws = useWorkspaceStore.getState();
    if (isSplitContent()) {
      const checkout = { kind: t.scopeKind === "project" ? ("project" as const) : ("worktree" as const), id: t.scopeId };
      const tab = from ? diffTab(checkout, t.key, { from, preview: true }) : fileTab(checkout, t.key, { preview: true });
      withoutStoreFileOpen(() => {
        openContent(tab, { pin: false });
        ws.setActiveFilePathAtLine(t.scopeId, t.key, line);
      });
      return;
    }
    ws.setDiffScopeForWorktree(t.scopeId, from ?? "none");
    ws.setActiveFilePathAtLine(t.scopeId, t.key, line);
    showFilesTool();
  },
});
